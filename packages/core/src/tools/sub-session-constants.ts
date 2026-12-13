/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Ceiling on delegated prompts; core and ACP independently enforce this
 * shared value at their boundaries.
 */
export const MAX_SUB_SESSION_PROMPT_CHARS = 100_000;

/** Ceiling on a delegated workspace path or ID. */
export const MAX_SUB_SESSION_WORKSPACE_CHARS = 4096;

/** Most task IDs one wait may name. */
export const MAX_SUB_SESSION_QUERY_TASK_IDS = 20;

/** Ceiling on a task ID, and on a query's cancellation request ID. */
export const MAX_SUB_SESSION_TASK_ID_CHARS = 256;

/** Longest a single wait may park before returning its snapshot. */
export const MAX_SUB_SESSION_QUERY_TIMEOUT_MS = 300_000;

/** Default wait budget when the caller names no timeout. */
export const DEFAULT_SUB_SESSION_QUERY_TIMEOUT_MS = 30_000;

/** Blocking queries one bridge connection may hold at once. */
export const MAX_CONCURRENT_SUB_SESSION_QUERIES = 32;

/**
 * The query shape shared by the core tool, the bridge callback and the
 * launcher. Absent `taskIds` means a metadata-only list; the bridge stamps the
 * caller's own identity, never the model.
 */
export interface SubSessionQuery {
  taskIds?: string[];
  mode?: 'all' | 'any';
  timeoutMs?: number;
}
