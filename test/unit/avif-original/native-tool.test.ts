import { describe, expect, test } from 'vitest';

import { runNativeTool } from '../../../src/image/native-tool.js';

describe('runNativeTool', () => {
  // not `sh -c`: CodeQL would take every argument list given to runNativeTool for a shell command line
  const node = process.execPath;

  test('runs at most AVIF_TOOL_CONCURRENCY processes at the same time', async () => {
    const start = Date.now();
    await Promise.all([1, 2, 3, 4].map(async () => runNativeTool(node, ['-e', 'setTimeout(() => {}, 300)'])));
    // 4 processes of 0.3 s, 2 at a time
    expect(Date.now() - start).toBeGreaterThanOrEqual(580);
  });

  test('gives the slot back when a process fails', async () => {
    await expect(runNativeTool(node, ['-e', 'process.exit(3)'])).rejects.toThrow();
    await expect(runNativeTool(node, ['-e', 'console.log("ok")'])).resolves.toBe('ok\n');
  });

  test('a command that is not queued does not wait for the slots', async () => {
    const ended: string[] = [];
    const encoders = [1, 2].map(async () => {
      await runNativeTool(node, ['-e', 'setTimeout(() => {}, 500)']);
      ended.push('encoder');
    });
    const header = runNativeTool(node, ['-e', ''], { queued: false }).then(() => ended.push('header'));
    await Promise.all([...encoders, header]);
    expect(ended[0]).toBe('header');
  });

  // /proc is of Linux
  test.runIf(process.platform === 'linux')('the processes are killed first when out of memory', async () => {
    // the score is set right after the spawn: read a little later
    const read = 'setTimeout(() => console.log(require("fs").readFileSync("/proc/self/oom_score_adj", "utf8")), 300)';
    await expect(runNativeTool(node, ['-e', read])).resolves.toBe('1000\n\n');
    await expect(runNativeTool(node, ['-e', read], { queued: false })).resolves.toBe('1000\n\n');
  });

  test('a missing program fails as before', async () => {
    await expect(runNativeTool('/nonexistent/avifenc', [])).rejects.toThrow(/ENOENT/);
  });
});
