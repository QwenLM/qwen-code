/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Waits until the reader of a piped stdout has taken everything written to
 * it. Call it right before `process.exit`, which drops what is still queued.
 *
 * A reader may be slow for good reasons (`qwen -p … | less`), so there is no
 * time limit by default; SIGINT and SIGTERM end the wait. Pass `limitMs` when
 * the run was told to stop, so that a reader that never reads cannot hold it.
 */
export async function flushStdout(limitMs?: number): Promise<void> {
  const { stdout } = process;
  if (stdout.destroyed || !stdout.writableLength) return;
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  // A reader that leaves is reported here and to the write callback.
  stdout.on('error', () => {});
  await new Promise<void>((resolve) => {
    stdout.write('', () => resolve());
    if (limitMs !== undefined) setTimeout(resolve, limitMs);
  });
}
