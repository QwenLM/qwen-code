/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ShellRootSample } from '@qwen-code/acp-protocol/child/families/lifecycle.js';

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
}

// Mirrors the daemon's addressable session-id bounds and rejects Unicode
// control/format characters (including bidi overrides) before rendering.
function sessionIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    value.trim() === value &&
    [...value].every((char) => {
      const code = char.codePointAt(0);
      return (
        code !== undefined && code >= 32 && code !== 127 && !/\p{C}/u.test(char)
      );
    })
  );
}

function agentIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (/^[\p{L}\p{N}_.:/+-]{1,160}$/u.test(value)) return true;

  // Core's formatAgentId joins two sanitized names for in-process teammates.
  return (
    value.length <= 160 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*@[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
  );
}

export function parseShellRoots(value: unknown): ShellRootSample[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  const result: ShellRootSample[] = [];
  const unknownOwnerPids = new Set<number>();
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined;
    const { pid, sessionId, agentId, callId, rssBytes } =
      item as Partial<ShellRootSample>;
    if (
      !pid ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !sessionIdentifier(sessionId)
    )
      return undefined;
    if (agentId !== null && !agentIdentifier(agentId)) {
      unknownOwnerPids.add(pid);
      continue;
    }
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
  if (!unknownOwnerPids.size) return result;
  // A second record for the same PID cannot establish unambiguous ownership.
  const known = result.filter(({ pid }) => !unknownOwnerPids.has(pid));
  return known.length ? known : undefined;
}
