/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AvailableCommand } from '@agentclientprotocol/sdk';
import type {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../methods.js';

/** What the daemon asks of the child. */
export interface ContextStatusRequests {
  [SERVE_STATUS_EXT_METHODS.sessionContext]: {
    params: { sessionId: string };
    result: SessionContextResult;
  };
  [SERVE_STATUS_EXT_METHODS.sessionContextUsage]: {
    params: {
      sessionId: string;
      /** Whether to list each tool, file and skill. */
      detail?: boolean;
    };
    result: ServeSessionContextUsageStatus;
  };
  [SERVE_STATUS_EXT_METHODS.sessionContextUsageItem]: {
    params: { sessionId: string } & ServeSessionContextUsageItemOptions;
    result: ServeSessionContextUsageItemStatus;
  };
  [SERVE_STATUS_EXT_METHODS.sessionContextUsageMessages]: {
    params: { sessionId: string } & ServeSessionContextUsageMessagesOptions;
    result: ServeSessionContextUsageMessagesStatus;
  };
  [SERVE_STATUS_EXT_METHODS.sessionSupportedCommands]: {
    params: { sessionId: string };
    result: SessionSupportedCommandsResult;
  };
  [SERVE_STATUS_EXT_METHODS.sessionLspStatus]: {
    params: { sessionId: string };
    result: ServeSessionLspStatus;
  };
  [SERVE_STATUS_EXT_METHODS.sessionStats]: {
    params: { sessionId: string };
    result: ServeSessionStatsStatus;
  };
  /** Adds a command that the user ran, and its output, to the model's history. */
  [SERVE_CONTROL_EXT_METHODS.sessionShellHistory]: {
    params: SessionShellHistoryParams;
    result: { sessionId: string; injected: true };
  };
  [SERVE_STATUS_EXT_METHODS.workspaceTools]: {
    params: { cwd: string };
    result: ServeWorkspaceToolsStatus;
  };
  [SERVE_STATUS_EXT_METHODS.workspacePreflight]: {
    params: { cwd: string };
    result: WorkspacePreflightResult;
  };
}

export const STATUS_SCHEMA_VERSION = 1 as const;

/**
 * Closed enumeration of structured error categories surfaced on diagnostic
 * status cells. Cells produced by `/workspace/preflight`, `/workspace/env`,
 * and (eventually) the MCP guardrails route share this taxonomy so SDK
 * consumers can branch on a known set rather than parsing free-form strings.
 */
export const SERVE_ERROR_KINDS = [
  'missing_binary',
  'blocked_egress',
  'auth_env_error',
  'init_timeout',
  'restore_timeout',
  'protocol_error',
  'missing_file',
  'parse_error',
  'stat_failed',
  // Budget refusal under `--mcp-budget-mode=enforce`.
  // Surfaced on per-server `mcp_server` cells (refused at discovery)
  // and on the workspace-level `mcp_budget` cell (any refusal this pass).
  'budget_exhausted',
  // Runtime MCP mutation routes
  'mcp_budget_would_exceed',
  'mcp_server_spawn_failed',
  'invalid_config',
  // Prompt deadline + writer idle timeout
  'prompt_deadline_exceeded',
  'writer_idle_timeout',
] as const;

export type ServeErrorKind = (typeof SERVE_ERROR_KINDS)[number];

export type ServeStatus =
  | 'ok'
  | 'warning'
  | 'error'
  | 'disabled'
  | 'not_started'
  | 'unknown';

export interface ServeStatusCell {
  kind: string;
  status: ServeStatus;
  error?: string;
  errorKind?: ServeErrorKind;
  hint?: string;
}

export interface SessionContextResult {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  /** Whether the session can durably accept a daemon completion notification. */
  canAcceptBackgroundNotifications?: boolean;
  recovery?: {
    kind:
      | 'clean'
      | 'interrupted_prompt'
      | 'interrupted_turn'
      | 'degraded_history';
    canContinue: boolean;
    cancellationConfirmationId?: string;
  };
  /** As in the answer to `session/new`. */
  state: {
    models?: unknown;
    modes?: unknown;
    configOptions?: unknown[] | null;
    [key: string]: unknown;
  };
}

/** Local category estimates are independent of the reported totalTokens. */
export interface ServeContextCategoryBreakdown {
  systemPrompt: number;
  builtinTools: number;
  mcpTools: number;
  /** Instructions are separate when present; older producers combine them with memory. */
  instructionFiles?: number;
  memoryFiles: number;
  skills: number;
  /** Startup prelude outside the skill listing. Absent from older servers. */
  startupContext?: number;
  /**
   * Independent conversation estimate after the startup prelude, never derived
   * from or capped by totalTokens. When `totalTokens` is 0
   * (no provider count yet: after a model switch, `/restore` or a resume) this
   * is a local estimate of the history rather than 0, so the rows include the
   * conversation. Older servers report 0 there.
   */
  messages: number;
  /** @deprecated Legacy residual; accepted from old servers but no longer emitted or displayed. */
  unattributed?: number;
  /** Cached prefix tokens; an annotation that overlaps categories. Absent from older servers. */
  cachedTokens?: number;
  freeSpace: number;
  autocompactBuffer: number;
}

export interface ServeContextToolDetail {
  name: string;
  tokens: number;
}

export interface ServeContextMemoryDetail {
  key?: string;
  path: string;
  tokens: number;
  /**
   * Absolute on-disk path when the row maps to a file the context preview
   * can open: inside the session workspace, or a global memory file. Absent
   * for synthetic aggregates and instruction files outside that readable
   * scope (parent-directory or extension files). Absent from older servers.
   */
  absolutePath?: string;
}

export interface ServeContextSkillDetail {
  name: string;
  tokens: number;
  loaded?: boolean;
  bodyTokens?: number;
}

export interface ServeContextStartupDetail {
  key: string;
  kind:
    | 'mcp_instructions'
    | 'agent_roster'
    | 'environment'
    | 'git_snapshot'
    | 'deferred_tools'
    | 'other';
  label: string;
  tokens: number;
}

export interface ServeSessionContextUsage {
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  breakdown: ServeContextCategoryBreakdown;
  builtinTools: ServeContextToolDetail[];
  mcpTools: ServeContextToolDetail[];
  instructionFiles?: ServeContextMemoryDetail[];
  memoryFiles: ServeContextMemoryDetail[];
  skills: ServeContextSkillDetail[];
  startupContextItems?: ServeContextStartupDetail[];
  skillToolDefinitionTokens?: number;
  isEstimated?: boolean;
  showDetails?: boolean;
}

export type ServeContextMessageSort = 'order' | 'tokens_desc';
export type ServeContextMessageFilter =
  | 'all'
  | 'compressed'
  | 'reminder'
  | 'tool'
  | 'user_model';

export interface ServeSessionContextUsageMessagesOptions {
  offset?: number;
  limit?: number;
  sort?: ServeContextMessageSort;
  filter?: ServeContextMessageFilter;
}

export type ServeContextMessageKind =
  | 'compressed_summary'
  | 'post_compact_attachment'
  | 'system_reminder'
  | 'task_notification'
  | 'tool_call'
  | 'tool_response'
  | 'user'
  | 'model'
  | 'unknown';

export interface ServeContextMessagePartSummary {
  partIndex: number;
  kind:
    | 'text'
    | 'system_reminder'
    | 'memory_recall'
    | 'task_notification'
    | 'function_call'
    | 'function_response'
    | 'media'
    | 'thought';
  label: string;
  estimatedTokens: number;
  /** Set when another category (e.g. `skills`) already bills this part. */
  billedCategory?: 'skills';
  previewText: string;
  mimeType?: string;
}

export interface ServeContextMessageIndexEntry {
  /** Zero-based index inside the current effective conversation window. */
  index: number;
  role: 'user' | 'model' | 'unknown';
  kind: ServeContextMessageKind;
  estimatedTokens: number;
  /** Tokens billed to `messages` (excludes parts already billed to `skills`). */
  messagesBilledTokens: number;
  previewText: string;
  partCount: number;
  parts: ServeContextMessagePartSummary[];
  promptId?: string;
  hasMedia: boolean;
  /** Present when the entry belongs to a compressed prefix block. */
  isCompressedPrefix?: boolean;
}

export interface ServeSessionContextUsageMessagesStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  workspaceRoot?: string;
  /** Fingerprint of the live window, used to detect staleness on refresh. */
  snapshotRevision: string;
  totalEntries: number;
  filteredEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  totalEstimatedTokens: number;
  compressedPrefixCount: number;
  entries: ServeContextMessageIndexEntry[];
}

export const DEFAULT_CONTEXT_MESSAGES_LIMIT = 50;
export const MAX_CONTEXT_MESSAGES_LIMIT = 100;

const ALLOWED_CONTEXT_USAGE_MESSAGES_KEYS = new Set([
  'sessionId',
  '_meta',
  'offset',
  'limit',
  'sort',
  'filter',
]);

export function parseContextUsageMessagesOptions(
  params: Record<string, unknown>,
): ServeSessionContextUsageMessagesOptions | undefined {
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && !ALLOWED_CONTEXT_USAGE_MESSAGES_KEYS.has(key)) {
      return undefined;
    }
  }
  const { offset, limit, sort, filter } = params;
  if (
    offset !== undefined &&
    (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
  ) {
    return undefined;
  }
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0)
  ) {
    return undefined;
  }
  if (sort !== undefined && sort !== 'order' && sort !== 'tokens_desc') {
    return undefined;
  }
  if (
    filter !== undefined &&
    filter !== 'all' &&
    filter !== 'compressed' &&
    filter !== 'reminder' &&
    filter !== 'tool' &&
    filter !== 'user_model'
  ) {
    return undefined;
  }
  return {
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined
      ? { limit: Math.min(limit, MAX_CONTEXT_MESSAGES_LIMIT) }
      : {}),
    ...(sort !== undefined ? { sort } : {}),
    ...(filter !== undefined ? { filter } : {}),
  };
}

function isSafeIndexString(value: string): boolean {
  return /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
}

export interface ServeSessionContextUsageItemOptions {
  category:
    | 'systemPrompt'
    | 'builtinTools'
    | 'mcpTools'
    | 'instructionFiles'
    | 'memoryFiles'
    | 'skills'
    | 'startupContext'
    | 'messages';
  itemKey?: string;
  part?: string;
  maxBytes?: number;
  snapshotRevision?: string;
}

const ALLOWED_CONTEXT_USAGE_ITEM_KEYS = new Set([
  'sessionId',
  '_meta',
  'category',
  'itemKey',
  'part',
  'maxBytes',
  'snapshotRevision',
]);

export function parseContextUsageItemOptions(
  params: Record<string, unknown>,
): ServeSessionContextUsageItemOptions | undefined {
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && !ALLOWED_CONTEXT_USAGE_ITEM_KEYS.has(key)) {
      return undefined;
    }
  }
  const { category, itemKey, part, maxBytes, snapshotRevision } = params;
  if (
    category !== 'systemPrompt' &&
    category !== 'builtinTools' &&
    category !== 'mcpTools' &&
    category !== 'instructionFiles' &&
    category !== 'memoryFiles' &&
    category !== 'skills' &&
    category !== 'startupContext' &&
    category !== 'messages'
  ) {
    return undefined;
  }
  if (part !== undefined && typeof part !== 'string') {
    return undefined;
  }
  if (category === 'messages') {
    if (typeof itemKey !== 'string' || !isSafeIndexString(itemKey)) {
      return undefined;
    }
    if (part !== undefined && !isSafeIndexString(part)) {
      return undefined;
    }
  } else if (
    category === 'systemPrompt'
      ? itemKey !== undefined && itemKey !== 'base'
      : typeof itemKey !== 'string' || !itemKey.trim() || itemKey.includes('\0')
  ) {
    return undefined;
  }
  if (
    category !== 'messages' &&
    part !== undefined &&
    (category !== 'skills' ||
      (part !== 'all' && part !== 'listing' && part !== 'body'))
  ) {
    return undefined;
  }
  if (
    maxBytes !== undefined &&
    (typeof maxBytes !== 'number' ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0)
  ) {
    return undefined;
  }
  if (
    snapshotRevision !== undefined &&
    (category !== 'messages' ||
      typeof snapshotRevision !== 'string' ||
      !snapshotRevision.trim() ||
      snapshotRevision.length > 256 ||
      snapshotRevision.includes('\0'))
  ) {
    return undefined;
  }
  return {
    category,
    ...(typeof itemKey === 'string' && { itemKey }),
    ...(part !== undefined && { part }),
    ...(maxBytes !== undefined && { maxBytes }),
    ...(snapshotRevision !== undefined && { snapshotRevision }),
  };
}

export interface ServeSessionContextUsageItemStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  workspaceRoot?: string;
  item: {
    category: ServeSessionContextUsageItemOptions['category'];
    itemKey: string;
    part?: string;
    title: string;
    subtitle?: string;
    format: 'markdown' | 'json' | 'text';
    content: string;
    estimatedTokens: number;
    byteLength: number;
    totalBytes: number;
    truncated: boolean;
    note?: string;
    absolutePath?: string;
  };
}

export interface ServeSessionContextUsageStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  /**
   * Stable workspace root the session was admitted under. Unlike
   * `workspaceCwd` (the live target dir, which moves when a session enters a
   * worktree or `cd`s into a subdirectory), this stays at the registered
   * workspace root, so a client can resolve the owning workspace for file
   * reads. Absent from older servers.
   */
  workspaceRoot?: string;
  usage: ServeSessionContextUsage;
  formattedText: string;
}

export interface SessionSupportedCommandsResult {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  availableCommands: AvailableCommand[];
  availableSkills: string[];
  /** Whether Workflow is available for this session. */
  workflowsEnabled?: boolean;
  workflowToolFeatures?: {
    sourceRef: boolean;
    agentStepId: boolean;
    workflowStepId: boolean;
    /** Whether `run-saved` reads `args` and `sourceRef` from the request. */
    runSavedArgs?: boolean;
    /** Whether the `run-script` action exists. */
    runScript?: boolean;
    /**
     * Whether the session's model may run named workflows only. The host's
     * own `run-saved`, `run-script`, `retry` and `rerun` are not restricted.
     */
    nameOnly?: boolean;
    /**
     * Whether `retry` and `rerun` accept a run restored from history
     * (`isHistorical`), such as one a daemon restart interrupted.
     */
    retryHistorical?: boolean;
  };
  /** Reusable workflow definitions visible to this session. */
  savedWorkflows?: Array<{
    name: string;
    /** `extension` definitions are named `<extension>:<workflow>`. */
    source: 'project' | 'user' | 'extension';
  }>;
}

export interface ServeLspServerStatus {
  name: string;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'READY' | 'FAILED';
  languages: string[];
  transport?: string;
  command?: string;
  error?: string;
}

export interface ServeSessionLspStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  enabled: boolean;
  configuredServers: number;
  readyServers: number;
  failedServers: number;
  inProgressServers: number;
  notStartedServers: number;
  statusUnavailable?: true;
  initializationError?: string;
  servers: ServeLspServerStatus[];
}

export interface ServeSessionStatsModelMetrics {
  api: {
    totalRequests: number;
    totalErrors: number;
    totalLatencyMs: number;
  };
  tokens: {
    prompt: number;
    /** Provider-reported candidate tokens; may already include reasoning. */
    candidates: number;
    /** Prompt plus all generated output, with reasoning counted once. */
    total: number;
    cached: number;
    /** Reasoning tokens, shown as a subset of generated output. */
    thoughts: number;
  };
  /** Streaming timing; absent until a streamed request records its TTFT. */
  generation?: {
    /** Streamed requests with a recorded time to first token. */
    timedRequests: number;
    totalTtftMs: number;
    /**
     * Time from the first to the last visible output, summed over requests
     * whose window is at least 100 ms. With `totalThroughputOutputTokens` it
     * gives the generation-window rate that clients before
     * `totalOutputSpeedDurationMs` show.
     */
    totalGenerationDurationMs: number;
    /** Output tokens of the requests in `totalGenerationDurationMs`. */
    totalThroughputOutputTokens: number;
    /**
     * Time from the first to the last visible output, summed over every timed
     * request like `totalTtftMs`. Absent from older daemons.
     */
    totalTimedGenerationDurationMs?: number;
    /**
     * Output tokens, reasoning counted once, of the timed requests that
     * reported any. Absent from older daemons.
     */
    totalOutputSpeedTokens?: number;
    /**
     * TTFT plus generation time of the requests in `totalOutputSpeedTokens`:
     * output speed divides the tokens by it. Absent from older daemons.
     */
    totalOutputSpeedDurationMs?: number;
  };
  /**
   * Most recent timed, non-internal responses (oldest first, at most 200).
   * Absent until a streamed response records its timing, and from older
   * daemons.
   */
  timingSamples?: Array<{
    /** Event time, epoch ms. */
    at: number;
    ttftMs: number;
    /**
     * From the first to the last visible output. Output speed divides
     * `outputTokens` by `ttftMs + generationMs`; for a daemon without
     * `generation.totalOutputSpeedDurationMs`, by `generationMs` when it is at
     * least 100 ms.
     */
    generationMs: number;
    /** Reasoning counted once; older daemons sent the provider's count. */
    outputTokens: number;
    /** Subagent that issued the request; absent for the main conversation. */
    source?: string;
  }>;
  /** Failed API calls; absent until the first failure, and from older daemons. */
  failures?: {
    /** Count per HTTP status code, else error type, else `unknown`. */
    byKind: Record<string, number>;
    /** Most recent failures, oldest first, at most 50. */
    recent: Array<{ at: number; kind: string; source?: string }>;
  };
}

export interface ServeSessionStatsToolByName {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  /** Measured parts of the raw duration, in milliseconds. */
  timing?: { attributedMs: number; overlapMs: number };
  decisions: {
    accept: number;
    reject: number;
    modify: number;
    auto_accept: number;
  };
}

export interface ServeSessionStatsSkillByName {
  count: number;
  success: number;
  fail: number;
}

/** One subagent invocation's token consumption, with readable labels. */
export interface ServeSessionStatsSource {
  /** Unique invocation id of the subagent. */
  id: string;
  /** Agent type name (e.g. "general-purpose"). */
  type: string;
  /** Business/task name for this invocation. */
  name: string;
  tokens: ServeSessionStatsModelMetrics['tokens'];
}

/** Times are the child's, in ms. */
export interface SessionUsageMinute {
  startMs: number;
  /** Model requests, like `errors`. */
  requests: number;
  errors: number;
  durationMs: number;
  /** Prompt tokens of the requests that say how many were cached. */
  cacheInput: number;
  cached: number;
  /** Prompt tokens of the last request. */
  contextTokens?: number;
  retry: number;
  compression: number;
  modelChange: number;
}

export interface SessionUsageTurn {
  turnId: string;
  /** The daemon's id of the prompt that the turn answered. */
  daemonPromptId?: string;
  startMs: number;
  requests: number;
  errors: number;
  tools: number;
  slowestMs: number;
}

export interface SessionExecutionSpan {
  id: string;
  kind: 'model' | 'tool' | 'agent' | 'wait';
  startMs: number;
  endMs: number;
  agentId?: string;
  label?: string;
  turnId?: string;
}

export interface ServeSessionStatsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  sessionStartTimeMs: number;
  durationMs: number;
  promptCount: number;
  models: Record<string, ServeSessionStatsModelMetrics>;
  /**
   * Per-subagent-invocation token totals, sorted by total tokens desc.
   * `main` conversation calls are excluded — they are the aggregate remainder.
   */
  sources: ServeSessionStatsSource[];
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    totalDurationMs: number;
    byName: Record<string, ServeSessionStatsToolByName>;
  };
  files: {
    totalLinesAdded: number;
    totalLinesRemoved: number;
  };
  skills: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    byName: Record<string, ServeSessionStatsSkillByName>;
  };
  usageHistory?: {
    /** Sorted by time, one for each minute with activity. */
    minutes: SessionUsageMinute[];
    turns: SessionUsageTurn[];
    /** Older minutes or turns were dropped. */
    truncated: boolean;
  };
  executionSpans?: SessionExecutionSpan[];
  /** Older spans were dropped. */
  executionSpansTruncated?: boolean;
}

export type SessionShellHistoryParams = {
  sessionId: string;
  command: string;
  /** Already cut to the length that the model should see. */
  output: string;
  /** Null when a signal ended the command. */
  exitCode: number | null;
};

export interface ServeWorkspaceToolStatus {
  name: string;
  displayName?: string;
  description?: string;
  enabled: boolean;
}

export interface ServeWorkspaceToolsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: true;
  acpChannelLive: boolean;
  tools: ServeWorkspaceToolStatus[];
  errors?: ServeStatusCell[];
}

/**
 * Discriminant for diagnostic cells emitted by `/workspace/preflight`. Cells
 * with `locality: 'daemon'` are answered by the bridge process directly and
 * are always populated. Cells with `locality: 'acp'` require a live ACP child
 * — when the daemon is idle they are emitted with `status: 'not_started'`.
 */
export type ServePreflightKind =
  | 'node_version'
  | 'cli_entry'
  | 'workspace_dir'
  | 'ripgrep'
  | 'git'
  | 'npm'
  | 'auth'
  | 'mcp_discovery'
  | 'skills'
  | 'providers'
  | 'tool_registry'
  | 'egress';

export interface ServePreflightCell extends ServeStatusCell {
  kind: ServePreflightKind;
  locality: 'daemon' | 'acp';
  /** Free-form structured detail (versions, counts, etc.). Never carries secret values. */
  detail?: Record<string, unknown>;
}

/**
 * The six preflight kinds that require a live ACP child to populate. Shared
 * between `createIdleAcpPreflightCells` (idle placeholder) and the
 * ACP-side `buildAcpPreflightCells` builder so the two sides cannot drift
 * — a future contributor adding a new ACP kind in one place sees the
 * other surface immediately.
 */
export const ACP_PREFLIGHT_KINDS = [
  'auth',
  'mcp_discovery',
  'skills',
  'providers',
  'tool_registry',
  'egress',
] as const satisfies readonly ServePreflightKind[];

/**
 * The narrow union of ACP-locality preflight kinds. Useful for callers
 * that need to dispatch on every ACP kind exhaustively (e.g. the
 * `Record<AcpPreflightKind, …>` builder map in `acpAgent.ts`).
 */
export type AcpPreflightKind = (typeof ACP_PREFLIGHT_KINDS)[number];

export interface WorkspacePreflightResult {
  /** One for each of `ACP_PREFLIGHT_KINDS`; the daemon adds its own. */
  cells: ServePreflightCell[];
  errors?: ServeStatusCell[];
}
