/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonBackgroundTurn } from '@qwen-code/sdk/daemon/types';

/**
 * Closed taxonomy of structured error categories surfaced on diagnostic
 * status cells (workspace preflight, env, MCP guardrails). SDK consumers
 * can switch on a known set rather than parsing free-form messages.
 */
export const DAEMON_ERROR_KINDS = [
  'missing_binary',
  'blocked_egress',
  'auth_env_error',
  'init_timeout',
  'restore_timeout',
  'protocol_error',
  'missing_file',
  'parse_error',
  // Budget refusal under `--mcp-budget-mode=enforce`.
  'budget_exhausted',
  // Runtime MCP mutation routes (POST/DELETE /workspace/mcp/servers).
  'mcp_budget_would_exceed',
  'mcp_server_spawn_failed',
  'invalid_config',
  // A prompt exceeded the daemon-configured wallclock cap (or the
  // request's own `deadlineMs`, capped at the server flag).
  'prompt_deadline_exceeded',
  // An SSE writer's write was stuck waiting for `drain` — the consumer
  // stopped reading — past the daemon's writer-stall budget.
  'writer_idle_timeout',
  // The model response stream ended before a complete turn could be read.
  'model_stream_interrupted',
  // Tool-call loop protection stopped the current turn.
  'loop_detected',
  // A workspace auto-memory root could not be listed or stat'ed, or a
  // project root was refused because it is (or resolves through) a
  // symlink (reported per root in the auto-memory status `errors` cells).
  'readdir_failed',
  'stat_failed',
  'symlinked_root',
] as const;

export function parseDaemonBackgroundTurn(
  value: unknown,
): DaemonBackgroundTurn | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record['turnId'] !== 'string' ||
    !record['turnId'] ||
    typeof record['taskId'] !== 'string' ||
    !record['taskId'] ||
    (record['kind'] !== 'agent' &&
      record['kind'] !== 'monitor' &&
      record['kind'] !== 'shell' &&
      record['kind'] !== 'workflow' &&
      record['kind'] !== 'peer') ||
    typeof record['startedAt'] !== 'number' ||
    !Number.isFinite(record['startedAt']) ||
    record['startedAt'] < 0 ||
    ['toolUseId', 'sourceTurnId', 'label'].some(
      (key) => record[key] !== undefined && typeof record[key] !== 'string',
    )
  )
    return undefined;
  return value as DaemonBackgroundTurn;
}
