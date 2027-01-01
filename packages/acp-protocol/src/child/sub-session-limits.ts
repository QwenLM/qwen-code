/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

/** Prefix naming a Managed Agent workspace on the same `qwen serve --managed` instance. */
export const MANAGED_SUB_SESSION_WORKSPACE_PREFIX = 'managed:';

const MANAGED_SUB_SESSION_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Parses a `managed:<workspaceId>` sub-session workspace selector.
 *
 * Returns the validated Managed Workspace ID string when valid, `null` when
 * the value starts with `managed:` but carries an invalid ID (fail closed),
 * or `undefined` when the value does not use the `managed:` prefix.
 */
export function parseManagedSubSessionWorkspace(
  workspace: string,
): string | null | undefined {
  if (!workspace.startsWith(MANAGED_SUB_SESSION_WORKSPACE_PREFIX)) {
    return undefined;
  }
  const workspaceId = workspace.slice(
    MANAGED_SUB_SESSION_WORKSPACE_PREFIX.length,
  );
  if (
    !MANAGED_SUB_SESSION_WORKSPACE_ID_PATTERN.test(workspaceId) ||
    workspaceId === '.' ||
    workspaceId === '..'
  ) {
    return null;
  }
  return workspaceId;
}
