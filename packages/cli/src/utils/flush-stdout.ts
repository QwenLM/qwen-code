/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const STOPPED_FLUSH_LIMIT_MS = 5_000;

const supervisorDisconnected = new AbortController();

export function notifySupervisorDisconnected(): void {
  supervisorDisconnected.abort();
}

/**
 * Waits until the reader of a piped stdout has taken everything written to
 * it. Call it right before `process.exit`, which drops what is still queued.
 *
 * A reader may be slow for good reasons (`qwen -p … | less`), so there is no
 * time limit by default; SIGINT and SIGTERM end the wait. Pass `limitMs` when
 * the run was told to stop, so that a reader that never reads cannot hold it.
 * A supervisor disconnect also ends the wait.
 */
export async function flushStdout(limitMs?: number): Promise<void> {
  const { stdout } = process;
  const { signal } = supervisorDisconnected;
  if (stdout.destroyed || !stdout.writableLength || signal.aborted) return;
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  // A reader that leaves is reported here and to the write callback.
  stdout.on('error', () => {});
  await new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', finish);
      clearTimeout(timeout);
      resolve();
    };
    const timeout =
      limitMs === undefined ? undefined : setTimeout(finish, limitMs);
    signal.addEventListener('abort', finish, { once: true });
    stdout.write('', finish);
  });
}
