/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeSessionTaskRuntimeStatus } from '@qwen-code/acp-bridge/status';

export function parsePositiveTailBytesQuery(
  raw: unknown,
): number | undefined | 'invalid' {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return 'invalid';
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : 'invalid';
}

export async function forwardSessionTaskRuntimeRead(
  bridge: {
    getSessionTaskRuntime(
      sessionId: string,
      taskId: string,
      options?: { tailBytes?: number },
    ): Promise<ServeSessionTaskRuntimeStatus>;
  },
  sessionId: string,
  taskId: string,
  rawTailBytes: unknown,
): Promise<
  | { ok: true; data: ServeSessionTaskRuntimeStatus }
  | { ok: false; error: string }
> {
  const tailBytes = parsePositiveTailBytesQuery(rawTailBytes);
  if (tailBytes === 'invalid') {
    return { ok: false, error: '`tailBytes` must be a positive integer' };
  }
  const data =
    tailBytes !== undefined
      ? await bridge.getSessionTaskRuntime(sessionId, taskId, { tailBytes })
      : await bridge.getSessionTaskRuntime(sessionId, taskId);
  return { ok: true, data };
}
