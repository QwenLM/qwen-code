/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ShellRootSample } from '@qwen-code/acp-protocol/child/families/lifecycle.js';

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
}

export function parseShellRoots(value: unknown): ShellRootSample[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  const result: ShellRootSample[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined;
    const { pid, sessionId, agentId, callId, rssBytes } =
      item as Partial<ShellRootSample>;
    if (
      !pid ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !identifier(sessionId) ||
      (agentId !== null && !identifier(agentId))
    )
      return undefined;
    result.push({
      pid,
      sessionId,
      agentId,
      ...(identifier(callId) ? { callId } : {}),
      ...(typeof rssBytes === 'number' &&
      Number.isSafeInteger(rssBytes) &&
      rssBytes >= 0
        ? { rssBytes }
        : {}),
    });
  }
  return result;
}
