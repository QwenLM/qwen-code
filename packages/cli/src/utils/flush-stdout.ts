/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import { SEATBELT_PARENT_PID_ENV_VAR } from '@qwen-code/serve/support/utils/process-env-vars.js';

export const STOPPED_FLUSH_LIMIT_MS = 5_000;

const supervisorDisconnected = new AbortController();
const runStopped = new AbortController();
const seatbeltParentPid = Number(process.env[SEATBELT_PARENT_PID_ENV_VAR]);
const hasSeatbeltParent =
  process.env['SANDBOX'] === 'sandbox-exec' &&
  Number.isSafeInteger(seatbeltParentPid) &&
  seatbeltParentPid > 0;
delete process.env[SEATBELT_PARENT_PID_ENV_VAR];

const seatbeltParentGone = () =>
  hasSeatbeltParent && process.ppid !== seatbeltParentPid;

export function notifySupervisorDisconnected(): void {
  supervisorDisconnected.abort();
}

export function notifyRunStopped(): void {
  runStopped.abort();
}

/**
 * Waits until the reader of a piped stdout has taken everything written to
 * it. Call it right before `process.exit`, which drops what is still queued.
 *
 * A reader may be slow for good reasons (`qwen -p … | less`), so there is no
 * time limit by default; SIGINT and SIGTERM end the wait. Pass `limitMs` when
 * the run was told to stop, so that a reader that never reads cannot hold it.
 * A stop during run cleanup also starts the limit. A supervisor disconnect
 * or a Seatbelt launcher exiting ends the wait.
 */
export async function flushStdout(limitMs?: number): Promise<void> {
  const { stdout } = process;
  const { signal } = supervisorDisconnected;
  if (
    stdout.destroyed ||
    !stdout.writableLength ||
    signal.aborted ||
    seatbeltParentGone()
  ) {
    return;
  }
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  // A reader that leaves is reported here and to the write callback.
  stdout.on('error', () => {});
  await new Promise<void>((resolve) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const startLimit = () => {
      timeout = setTimeout(finish, limitMs ?? STOPPED_FLUSH_LIMIT_MS);
    };
    const finish = () => {
      signal.removeEventListener('abort', finish);
      runStopped.signal.removeEventListener('abort', startLimit);
      clearTimeout(timeout);
      clearInterval(parentCheck);
      resolve();
    };
    const parentCheck = hasSeatbeltParent
      ? setInterval(() => {
          if (seatbeltParentGone()) finish();
        }, 100).unref()
      : undefined;
    if (limitMs !== undefined || runStopped.signal.aborted) {
      startLimit();
    } else {
      runStopped.signal.addEventListener('abort', startLimit, { once: true });
    }
    signal.addEventListener('abort', finish, { once: true });
    stdout.write('', finish);
  });
}
