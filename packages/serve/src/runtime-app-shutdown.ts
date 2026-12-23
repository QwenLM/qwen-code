/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export async function stopSubSessionLaunchers(
  stoppers: Array<() => void | Promise<void>> | undefined,
  warn: (message: string) => void,
): Promise<void> {
  await Promise.all(
    (stoppers ?? []).map(async (stop) => {
      try {
        await stop();
      } catch (err) {
        warn(
          `sub-session launcher dispose error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }),
  );
}

export function createSingleFlightDisposer<T extends object>(
  dispose: (target: T) => Promise<void>,
): (target: T | undefined) => Promise<void> {
  const inFlight = new WeakMap<T, Promise<void>>();
  return (target) => {
    if (!target) return Promise.resolve();
    const existing = inFlight.get(target);
    if (existing) return existing;
    const pending = dispose(target);
    inFlight.set(target, pending);
    return pending;
  };
}
