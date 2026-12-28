/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const STOPPED_LIMIT_MS = 5_000;
const WALL_TIME_EXIT_CODE = 55;

const runStopped = new AbortController();
let wallTimeDeadline: number | undefined;
// Set in a CLI that a supervising CLI process started and waits for.
const hadSupervisor = Boolean(process.connected);

export function setStdoutWallTimeLimit(seconds: number): void {
  wallTimeDeadline =
    seconds > 0 ? performance.now() + seconds * 1_000 : undefined;
}

/**
 * The run was told to stop, so a reader that never reads must not hold it:
 * allow up to five more seconds of stdout waiting.
 */
export function limitStdoutFlush(): void {
  runStopped.abort();
}

/**
 * Finishes stdout before exiting. Bun may have pending writes even when
 * `writableLength` is zero. Node's empty write waits without closing a
 * socket the launcher may still be using.
 *
 * A reader may be slow for good reasons (`qwen -p … | less`), so there is no
 * time limit unless the run was told to stop or has a wall-clock budget.
 */
export async function exitAfterStdout(code: number): Promise<never> {
  const { stdout } = process;
  const useBunEnd = Boolean(process.versions['bun']) && !stdout.isTTY;
  if (
    stdout.destroyed ||
    (!useBunEnd && !stdout.writableLength) ||
    (hadSupervisor && !process.connected)
  ) {
    return process.exit(code);
  }
  // A reader that leaves is reported here and to the write or end callback.
  stdout.on('error', () => {});
  const exitCode = await new Promise<number>((resolve) => {
    process.once('SIGINT', () => resolve(130));
    process.once('SIGTERM', () => resolve(143));
    if (hadSupervisor) process.once('disconnect', () => resolve(code));
    const deadline = wallTimeDeadline;
    if (deadline !== undefined) {
      // The configured budget already fits in a Node timer. Adding the grace
      // to that timer can overflow it, so schedule the two intervals separately.
      const startGrace = () => {
        const remaining = deadline + STOPPED_LIMIT_MS - performance.now();
        setTimeout(
          resolve,
          Math.max(0, remaining),
          code || WALL_TIME_EXIT_CODE,
        );
      };
      const remaining = deadline - performance.now();
      if (remaining > 0) setTimeout(startGrace, remaining);
      else startGrace();
    }
    const limit = () => setTimeout(resolve, STOPPED_LIMIT_MS, code);
    if (runStopped.signal.aborted) limit();
    else runStopped.signal.addEventListener('abort', limit, { once: true });
    const onDrained = () => resolve(code);
    if (useBunEnd) stdout.end(onDrained);
    else stdout.write('', onDrained);
  });
  return process.exit(exitCode);
}
