/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CreateSubSessionResult } from './families/sub-sessions.js';

/** Maximum length of a delegated prompt. */
export const MAX_SUB_SESSION_PROMPT_CHARS = 100_000;

/** Maximum length of a delegated workspace path or ID. */
export const MAX_SUB_SESSION_WORKSPACE_CHARS = 4_096;

/** Ceiling on the sub-session display name. It is a label — the launcher
 * truncates it to 60 chars for display anyway. */
export const MAX_SUB_SESSION_NAME_CHARS = 200;

/** Ceiling on the read-only dependency list a stacked sub-session declares. */
export const MAX_SUB_SESSION_DEPENDENCIES = 16;

/** Most task IDs one wait may name. */
export const MAX_SUB_SESSION_QUERY_TASK_IDS = 20;

/** Ceiling on a task ID, and on a query's cancellation request ID. */
export const MAX_SUB_SESSION_TASK_ID_CHARS = 256;

/** Longest a single wait may park before returning its snapshot. */
export const MAX_SUB_SESSION_QUERY_TIMEOUT_MS = 300_000;

export const MANAGED_SUB_SESSION_WORKSPACE_PREFIX = 'managed:';

const INVALID_MANAGED_WORKSPACE =
  'Invalid managed workspace target. Expected "managed:<workspaceId>" with 1-128 characters, starting with [A-Za-z0-9] followed by [A-Za-z0-9._:-].';

export function managedWorkspaceError(
  workspace: string,
  daemon: unknown,
): string | undefined {
  const id = parseManagedSubSessionWorkspace(workspace.trim());
  if (id === null) return INVALID_MANAGED_WORKSPACE;
  if (id !== undefined && daemon !== undefined)
    return 'Parameter "daemon" cannot be combined with a "managed:" workspace target.';
  return undefined;
}

export function formatManagedSessionTarget(
  result: CreateSubSessionResult,
): string | undefined {
  const {
    managedWorkspaceId: id,
    managedWorkspaceDisplayName: name,
    managedTurnId: turn,
    sessionId,
  } = result;
  if (!id) return undefined;
  const workspace = name
    ? `${JSON.stringify(name)} (${id})`
    : JSON.stringify(id);
  return `managed session \`${sessionId}\` in Managed workspace ${workspace}${turn ? ` (turn ${turn})` : ''}`;
}

export function pickSubSessionStrings<
  T extends object,
  K extends keyof T & string,
>(src: T, ks: K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const k of ks) {
    const v = src[k];
    if (typeof v === 'string' && v.length > 0) out[k] = v;
  }
  return out;
}

export function isManagedSubSessionKey(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]{1,256}$/.test(value);
}

const MANAGED_WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Returns workspaceId if valid, `null` if invalid `managed:` target, `undefined` otherwise. */
export function parseManagedSubSessionWorkspace(
  workspace: string,
): string | null | undefined {
  if (!workspace.startsWith(MANAGED_SUB_SESSION_WORKSPACE_PREFIX))
    return undefined;
  const id = workspace.slice(MANAGED_SUB_SESSION_WORKSPACE_PREFIX.length);
  return MANAGED_WORKSPACE_ID_RE.test(id) ? id : null;
}
