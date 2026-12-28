/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const STOPPED_LIMIT_MS = 5_000;

const runStopped = new AbortController();
// Set in a CLI that a supervising CLI process started and waits for.
const hadSupervisor = Boolean(process.connected);

/**
 * The run was told to stop, so a reader that never reads must not hold it:
 * `flushStdout` gives up after five seconds, also if it is already waiting.
 */
export function limitStdoutFlush(): void {
  runStopped.abort();
}

/**
 * Waits until the reader of a piped stdout has taken everything written to
 * it. Call it right before `process.exit`, which drops what is still queued.
 *
 * A reader may be slow for good reasons (`qwen -p … | less`), so there is no
 * time limit unless the run was told to stop. SIGINT, SIGTERM and the end of
 * a supervising process end the wait.
 */
export async function flushStdout(): Promise<void> {
  const { stdout } = process;
  if (
    stdout.destroyed ||
    !stdout.writableLength ||
    (hadSupervisor && !process.connected)
  ) {
    return;
  }
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  // A reader that leaves is reported here and to the write callback.
  stdout.on('error', () => {});
  await new Promise<void>((resolve) => {
    const limit = () => setTimeout(resolve, STOPPED_LIMIT_MS);
    if (runStopped.signal.aborted) limit();
    else runStopped.signal.addEventListener('abort', limit, { once: true });
    if (hadSupervisor) process.once('disconnect', () => resolve());
    stdout.write('', () => resolve());
  });
}
