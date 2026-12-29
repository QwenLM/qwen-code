/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ShellRootSample } from '@qwen-code/acp-protocol/child/families/lifecycle.js';

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
}

// Mirrors the daemon's addressable session-id bounds so valid Unicode or
// spaced session ids do not drop the worker's whole shell-root list.
function sessionIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    value.trim() === value &&
    [...value].every((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
  );
}

function agentIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[\p{L}\p{N}_.:/+-]{1,160}$/u.test(value)
  );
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
      !sessionIdentifier(sessionId) ||
      (agentId !== null && !agentIdentifier(agentId))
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
