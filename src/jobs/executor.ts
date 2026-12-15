import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Run } from '../core/types.js';
import type { JobInput } from './types.js';

export type Executor = (input: JobInput, signal: AbortSignal) => Promise<Run>;
/** Process isolation for trusted fixtures, not a security sandbox. */
export function executeFixture(input: JobInput, signal: AbortSignal, timeoutMs = 10_000): Promise<Run> {
  return new Promise((resolve, reject) => {
    // the child gets no database credentials or API keys, and a small heap. node kills it when the worker lets go or its time is up
    const child = fork(fileURLToPath(new URL('./child.ts', import.meta.url)), {
      env: {}, execArgv: [...process.execArgv, '--max-old-space-size=128'], signal, timeout: timeoutMs, killSignal: 'SIGKILL',
    });
    child.once('message', (message: { run?: Run; error?: string }) => message.run ? resolve(message.run) : reject(new Error(message.error)));
    // stays on: a second error with nothing listening would take the worker down
    child.on('error', reject);
    child.once('exit', (code, killedBy) => reject(new Error(child.killed
      ? `Execution exceeded ${timeoutMs}ms deadline` : `Fixture process exited without a result (${killedBy ?? code})`)));
    child.send(input);
  });
}
