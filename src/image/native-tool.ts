import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

import { AVIF_TOOL_CONCURRENCY, AVIF_TOOL_TIMEOUT } from '../config.js';

const execFileAsync = promisify(execFile);

let running = 0;
const waiting: (() => void)[] = [];

// Out of memory, Linux kills the process with the highest score: the encoders before Node, whose uploads in progress
// and thumbnails to come would be lost. Raising the score of a child needs no privilege. Right after the spawn, without
// waiting: the child is not reaped yet, its pid is still its own.
const killFirstWhenOutOfMemory = (pid: number | undefined): void => {
  if (pid === undefined) {
    return;
  }
  try {
    fs.writeFileSync(`/proc/${pid}/oom_score_adj`, '1000');
  } catch {
    // best effort: not Linux, or the child has already ended
  }
};

const exec = async (command: string, args: string[]): Promise<string> => {
  const running = execFileAsync(command, args, {
    timeout: AVIF_TOOL_TIMEOUT * 1000,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024
  });
  killFirstWhenOutOfMemory(running.child.pid);
  const { stdout } = await running;
  return stdout;
};

/**
 * Runs a native program (avifenc, the helper of libavif): at most AVIF_TOOL_CONCURRENCY at the same time (each uses 2
 * threads and the memory of the image), killed after AVIF_TOOL_TIMEOUT seconds. No shell: the arguments are not
 * interpreted. `queued: false` for a command that only reads a header, which would otherwise wait behind the encoders.
 */
export const runNativeTool = async (command: string, args: string[], { queued = true } = {}): Promise<string> => {
  if (!queued) {
    return exec(command, args);
  }
  if (running >= AVIF_TOOL_CONCURRENCY) {
    // the slot of the process that ends is handed over, `running` does not change
    await new Promise<void>(resolve => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    return await exec(command, args);
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      running--;
    }
  }
};
