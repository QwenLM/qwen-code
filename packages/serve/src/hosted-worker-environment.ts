/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { waitForTurn } from './hosted-turn-wait.js';

export function workerLabels(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const { platform, arch, osVersion, shell, executionEnvironment } =
    value as Record<string, unknown>;
  const label = (item: unknown): item is string =>
    typeof item === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(item);
  if (!label(platform) || !label(arch)) return undefined;
  return {
    platform,
    arch,
    ...(typeof osVersion === 'string' &&
      /^[A-Za-z_]{1,32} [0-9][A-Za-z0-9._+-]{0,95}$/.test(osVersion) && {
        osVersion,
      }),
    ...(label(shell) && { shell }),
    ...(label(executionEnvironment) && { executionEnvironment }),
  };
}

export async function waitForWorkerFacts(
  warm: Promise<void>,
  signal: AbortSignal,
) {
  // A slow or unavailable Worker must not block a text-only turn.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await waitForTurn(
      Promise.race([
        warm.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5_000);
        }),
      ]),
      signal,
    );
  } finally {
    clearTimeout(timer);
  }
}
