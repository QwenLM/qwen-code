/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface CloseGateSession {
  beginCloseIfAvailable(): (() => void) | null | undefined;
  waitForCloseGateToRelease(): Promise<void>;
}

export async function waitForSessionDrain(
  operation: Promise<void>,
  timeoutMs: number,
  kind: 'close' | 'restore',
  displayTimeoutMs?: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `Session ${kind} timed out after ${displayTimeoutMs ?? timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
    timer.unref();
  });
  try {
    await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function beginSessionCloseAfterCurrentGate(
  session: CloseGateSession,
  timeoutMs: number,
): Promise<() => void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const releaseGate = session.beginCloseIfAvailable();
    if (releaseGate) return releaseGate;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Session close timed out after ${timeoutMs}ms`);
    }
    await waitForSessionDrain(
      session.waitForCloseGateToRelease(),
      remainingMs,
      'close',
    );
  }
}
