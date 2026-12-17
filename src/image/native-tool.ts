import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { AVIF_TOOL_CONCURRENCY, AVIF_TOOL_TIMEOUT } from '../config.js';

const execFileAsync = promisify(execFile);

let running = 0;
const waiting: (() => void)[] = [];

const exec = async (command: string, args: string[]): Promise<string> => {
  const { stdout } = await execFileAsync(command, args, {
    timeout: AVIF_TOOL_TIMEOUT * 1000,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024
  });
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
