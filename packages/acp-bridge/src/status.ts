/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { VideoTaskSnapshot } from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import type { AvailableCommand } from '@agentclientprotocol/sdk';
import type { HookEventName } from '@qwen-code/qwen-code-core';
import { SkillError } from '@qwen-code/qwen-code-core/skills/types.js';

export const STATUS_SCHEMA_VERSION = 1 as const;

export interface ServeWorkspaceRuntimeCapabilityStatus {
  state: 'not_started' | 'starting' | 'ready' | 'stale' | 'error';
  revision: number;
  runtimeEpoch?: number;
  error?: { code: string; message: string };
}

export interface ServeWorkspaceRuntimeStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  state: 'cold' | 'starting' | 'active' | 'idle' | 'stopping';
  runtimeLive: boolean;
  runtimeEpoch: number;
  capabilities?: {
    mcp?: ServeWorkspaceRuntimeCapabilityStatus;
    skills?: ServeWorkspaceRuntimeCapabilityStatus;
  };
}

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

/**
 * Typed timeout raised by `withTimeout` in the bridge. Lets the diagnostic
 * mapping helper recognize init/heartbeat/extMethod timeouts via `instanceof`
 * instead of regex-matching message strings.
 */
export class BridgeTimeoutError extends Error {
  readonly label: string;
  readonly timeoutMs: number;
  constructor(label: string, timeoutMs: number) {
    super(`AcpSessionBridge ${label} timed out after ${timeoutMs}ms`);
    this.name = 'BridgeTimeoutError';
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

export class SessionRestoreTimeoutError extends BridgeTimeoutError {
  readonly sessionId: string;
  readonly action: 'load' | 'resume';

  constructor(sessionId: string, action: 'load' | 'resume', timeoutMs: number) {
    super(`session/${action}`, timeoutMs);
    this.name = 'SessionRestoreTimeoutError';
    this.sessionId = sessionId;
    this.action = action;
  }
}

/**
 * Raised when the bridge observes its ACP child's transport closing while
 * a request is in flight (workspace status, session/* restore, or
 * mid-prompt). Replaces three `new Error('agent channel closed …')` sites
 * so `mapDomainErrorToErrorKind` can recognize the failure via
 * `instanceof` rather than regex-matching `.message`. The `context` suffix
 * preserves the legacy message wording so log greps and existing
 * diagnostic surfaces keep working.
 */
export class BridgeChannelClosedError extends Error {
  readonly context: string;
  constructor(context: string) {
    super(`agent channel closed ${context}`);
    this.name = 'BridgeChannelClosedError';
    this.context = context;
  }
}

/**
 * Raised by `defaultSpawnChannelFactory` when neither `QWEN_CLI_ENTRY` nor
 * `process.argv[1]` resolves to a path that can be re-spawned for the ACP
 * child. Replaces a generic `new Error(...)` so `mapDomainErrorToErrorKind`
 * can return `'missing_binary'` via `instanceof` rather than regex-matching
 * `.message`. The constructor message is preserved verbatim so existing
 * operator-facing diagnostics stay byte-for-byte compatible.
 */
export class MissingCliEntryError extends Error {
  constructor() {
    super(
      'Cannot determine CLI entry path for spawning the ACP child: ' +
        'process.argv[1] is empty and QWEN_CLI_ENTRY is unset. ' +
        'Set QWEN_CLI_ENTRY to the absolute path of the qwen entry ' +
        'script (e.g. `export QWEN_CLI_ENTRY=$(which qwen)`) to override.',
    );
    this.name = 'MissingCliEntryError';
  }
}

export const SERVE_STATUS_EXT_METHODS = {
  channelPing: 'qwen/status/channel/ping',
  workspaceMcp: 'qwen/status/workspace/mcp',
  workspaceMcpTools: 'qwen/status/workspace/mcp/tools',
  workspaceMcpResources: 'qwen/status/workspace/mcp/resources',
  workspaceSkills: 'qwen/status/workspace/skills',
  workspaceTools: 'qwen/status/workspace/tools',
  workspaceProviders: 'qwen/status/workspace/providers',
  workspaceMemory: 'qwen/status/workspace/memory',
  workspaceAgents: 'qwen/status/workspace/agents',
  workspacePreflight: 'qwen/status/workspace/preflight',
  sessionContext: 'qwen/status/session/context',
  sessionContextUsage: 'qwen/status/session/context_usage',
  sessionSupportedCommands: 'qwen/status/session/supported_commands',
  sessionTasks: 'qwen/status/session/tasks',
  sessionTaskRuntime: 'qwen/status/session/task_runtime',
  sessionAgents: 'qwen/status/session/agents',
  sessionAgentTrace: 'qwen/status/session/agent_trace',
  sessionStats: 'qwen/status/session/stats',
  sessionLspStatus: 'qwen/status/session/lsp',
  sessionResources: 'qwen/status/session/resources',
  /**
   * Read one saved workflow definition (script + parsed `meta`). Params:
   * `{ sessionId, name }`; result: `ServeSessionSavedWorkflowStatus`, whose
   * `workflow` is null when the name is unknown or Workflow controls are
   * unavailable.
   */
  sessionSavedWorkflow: 'qwen/status/session/saved_workflow',
  sessionTranscript: 'qwen/status/session/transcript',
  sessionTurnIndex: 'qwen/status/session/turn_index',
  sessionMessageGroups: 'qwen/status/session/message_groups',
  sessionRewindSnapshots: 'qwen/status/session/rewind_snapshots',
  workspaceHooks: 'qwen/status/workspace/hooks',
  sessionHooks: 'qwen/status/session/hooks',
  workspaceExtensions: 'qwen/status/workspace/extensions',
  // Process-wide rss/cpu of this ACP child, self-reported to the daemon for
  // the Daemon Status resource charts (workspace-scoped; no sessionId).
  workspaceResource: 'qwen/status/workspace/resource',
} as const;

export {
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  parseModelRouteHealthNotification,
} from './session/model-route-health-notification.js';

/**
 * The client capability (`clientCapabilities._meta`) naming the Mod row
 * sites a client draws. The child then runs each session's Mods on the
 * `desktop` surface and answers `sessionModRow` for those sites.
 */
export const MOD_ROWS_CLIENT_CAPABILITY = 'qwen.modRows';

/** The Mod row sites the Web Shell draws, which the bridge declares. */
export const WEB_SHELL_MOD_ROW_SITES: readonly string[] = [
  'AssistantMessage',
  'Thinking',
];

/**
 * A session's answer for one row: no hook hears its site, so the client asks
 * no more of the session; its hooks did not answer in time or the session
 * moved on, so it may ask again; or their answer, with `props` to draw only
 * where they rewrote the row.
 */
export type BridgeModRowAnswer =
  | { status: 'unhooked' }
  | { status: 'unanswered' }
  | { status: 'answered'; props?: Record<string, unknown> };

/** Wake an active model-retry backoff wait in the child session runtime. */
export const SKIP_RETRY_DELAY_EXT_METHOD = '_qwencode/skip_retry_delay';

/**
 * Control-plane (mutation) ACP extMethods introduced in Mutation control.
 * Distinct from `SERVE_STATUS_EXT_METHODS` so reviewers can grep mutation
 * surface independently from read-only diagnostics. Each route in
 * `server.ts` forwards through the matching extMethod into `acpAgent.ts`
 * which then mutates Config / ToolRegistry / McpClientManager state.
 */
export const SERVE_CONTROL_EXT_METHODS = {
  sessionClose: 'qwen/control/session/close',
  sessionApprovalMode: 'qwen/control/session/approval_mode',
  sessionBranch: 'qwen/control/session/branch',
  sessionSideTask: 'qwen/control/session/side_task',
  sessionForkAgent: 'qwen/control/session/fork_agent',
  sessionRecap: 'qwen/control/session/recap',
  sessionChapterTitle: 'qwen/control/session/chapter_title',
  /**
   * Ask a session's Mods for a transcript row the client draws. Params:
   * `{ sessionId, component, props }`; result: `BridgeModRowAnswer`.
   */
  sessionModRow: 'qwen/control/session/mod_row',
  sessionGenerationStart: 'qwen/control/session/generation/start',
  sessionGenerationCancel: 'qwen/control/session/generation/cancel',
  sessionBtw: 'qwen/control/session/btw',
  sessionShellHistory: 'qwen/control/session/shell_history',
  sessionLanguage: 'qwen/control/session/language',
  sessionMessagesDelete: 'qwen/control/session/messages_delete',
  sessionRewind: 'qwen/control/session/rewind',
  sessionContinue: 'qwen/control/session/continue',
  sessionTitle: 'qwen/control/session/title',
  sessionTitleSuggest: 'qwen/control/session/title/suggest',
  sessionTitleSuggestCancel: 'qwen/control/session/title/suggest/cancel',
  sessionParent: 'qwen/control/session/parent',
  sessionSource: 'qwen/control/session/source',
  sessionLiveConversation: 'qwen/control/session/live-conversation',
  sessionLiveTranscript: 'qwen/control/session/live-transcript',
  /** Record a daemon-side model call (Live, voice) as session API usage. */
  sessionModelUsage: 'qwen/control/session/model-usage',
  sessionBackgroundNotification: 'qwen/control/session/background_notification',
  /**
   * Session multi-agent: write an `agent_mention` / `agent_message` record
   * into the chat session (durable record + main-model history, no turn).
   * Params/result: `SessionExternalRecordRequest` / `SessionExternalRecordResponse`
   * (core `agents/session-agents/contract.ts`).
   */
  sessionExternalRecord: 'qwen/control/session/external_record',
  sessionArtifactsPersist: 'qwen/control/session/artifacts/persist',
  workspaceMcpRestart: 'qwen/control/workspace/mcp/restart',
  workspaceMcpManage: 'qwen/control/workspace/mcp/manage',
  workspaceMcpInitialize: 'qwen/control/workspace/mcp/initialize',
  workspaceMcpReload: 'qwen/control/workspace/mcp/reload',
  /**
   * Record the user's decision on the workspace's pending project hooks.
   * A dedicated control route, not session/request_permission: permission
   * prompts are auto-answered by automation clients, while this decision
   * persists a hash-bound approval and must be an explicit user act.
   * Params: `{ decision: 'approve' | 'reject' }`; result:
   * `{ decision, reloaded }`.
   */
  projectHooksApprove: 'qwen/control/workspace/hooks/approve',
  /**
   * Re-read settings and reload the hook registry of every live config bound
   * to the workspace root, after the daemon persisted a hooks management
   * write (disable/enable/delete/disableAllHooks). Params: `{ cwd }`; result:
   * `{ reloaded }`. Best-effort: a cold daemon simply skips the call.
   */
  workspaceHooksReload: 'qwen/control/workspace/hooks/reload',
  workspaceAgentGenerate: 'qwen/control/workspace/agents/generate',
  workspaceGenerationStart: 'qwen/control/workspace/generation/start',
  workspaceGenerationCancel: 'qwen/control/workspace/generation/cancel',
  workspaceSessionWorkflow: 'qwen/control/workspace/session-workflow',
  /**
   * Add or remove one extra directory in the workspace context. Applies to
   * every live session of the runtime and persists the resulting list to the
   * workspace setting `context.includeDirectories`. Params:
   * `{ action: 'add' | 'remove', path }`; result:
   * `{ primaryDirectory, directories, changed, warnings }`.
   */
  workspaceDirectories: 'qwen/control/workspace/directories',
  workspaceMemoryRememberAvailability:
    'qwen/control/workspace/memory/remember/availability',
  workspaceMemoryRemember: 'qwen/control/workspace/memory/remember',
  workspaceMemoryImportPlan: 'qwen/control/workspace/memory/import/plan',
  workspaceMemoryForget: 'qwen/control/workspace/memory/forget',
  workspaceMemoryDream: 'qwen/control/workspace/memory/dream',
  /**
   * Sessionless user-level language sync: the runtime switches its process
   * UI language, reloads the user-scope settings the daemon already
   * persisted, and, when `syncOutputLanguage` is true, refreshes every local
   * session's system instruction.
   * Params: `{ language, syncOutputLanguage }`; result:
   * `{ language, sessions, failed }`.
   */
  userLanguage: 'qwen/control/user/language',
  // Runtime MCP server mutation ext-methods
  retryVideoDownload: 'qwen/control/session/task/retry-download',
  sessionTaskCancel: 'qwen/control/session/task/cancel',
  /**
   * Control a workflow run, delete its history, or start a new run from a
   * saved definition or a caller-supplied script. Params:
   * `{ sessionId, taskId, action }` plus the optional start input
   * ({@link ServeWorkflowActionInput}) the two start actions read.
   */
  sessionWorkflowTaskAction: 'qwen/control/session/task/workflow-action',
  sessionGoalControl: 'qwen/control/session/goal/control',
  sessionGoalClear: 'qwen/control/session/goal/clear',
  /**
   * Read a live session's `/goal` state from the child's Goal runtime. Params:
   * `{ sessionId }`; result: `BridgeSessionGoal` — the runtime's
   * `GoalSnapshotV2` plus `active`, a projection of it for clients that still
   * read the older shape.
   */
  sessionGoalGet: 'qwen/control/session/goal/get',
  sessionMcpRuntimeAdd: 'qwen/control/session/mcp/runtime-add',
  sessionMcpRuntimeRemove: 'qwen/control/session/mcp/runtime-remove',
  /** Read a bounded settled `turn_result` from the active transcript. */
  sessionTurnStatus: 'qwen/control/session/turn_status',
  /**
   * Record a per-turn satisfied/not-satisfied mark into the session's
   * telemetry pipeline. Params: `{ sessionId, promptId, rating: 'up' |
   * 'down' }`; result: `{ recorded }` — false when the session workspace's
   * `ui.enableUserFeedback` setting suppresses collection. The child maps
   * the rating onto `UserFeedbackRating` and calls `logUserFeedback` with
   * its own session Config.
   */
  sessionFeedback: 'qwen/control/session/feedback',
  workspaceMcpRuntimeAdd: 'qwen/control/workspace/mcp/runtime-add',
  workspaceMcpRuntimeRemove: 'qwen/control/workspace/mcp/runtime-remove',
  workspaceModelProvidersReload:
    'qwen/control/workspace/model-providers/reload',
  workspaceReload: 'qwen/control/workspace/reload',
  workspaceSkillsRefresh: 'qwen/control/workspace/skills/refresh',
  workspaceExtensionsRefresh: 'qwen/control/workspace/extensions/refresh',
  /**
   * A paired Bridge sends a session-affecting workspace change, already
   * persisted by the workspace-control engine or the daemon, to every other
   * live engine. Params: `{ v: 1, revision, kind, tightening, cwd }` plus
   * `enabled` for `sessionWorkflow` and `reason` for `skills`. The engine
   * re-reads that setting, applies it to every live session before the
   * session's next prompt, model request or tool dispatch, cancels a turn it
   * cannot revalidate, and only then answers `{ v: 1, revision,
   * acknowledged: true }`. Any other answer is not an acknowledgement.
   */
  workspaceChange: 'qwen/control/workspace/change',
  /**
   * Reverse tool channel (issue #5626, Phase 2). Unlike every other entry
   * here — which the PARENT serve process calls DOWN into the `qwen --acp`
   * child — this one is called by the CHILD UP into the parent: a
   * client-hosted (extension) MCP server's `sendSdkMcpMessage` round-trips a
   * JSON-RPC `mcp_message` from the child's `McpClientManager` back to the
   * parent's `ClientMcpRegistrar`, which pushes it down the daemon WS to the
   * client and returns the correlated response. Params: `{ server, payload }`;
   * result: `{ payload }`.
   */
  clientMcpMessage: 'qwen/control/client_mcp/message',
  /**
   * Called by a private ACP CHILD immediately before a tool executor. The
   * parent validates the runtime-owned session/prompt identity, invokes its
   * configured external provider once, and returns allow/deny. Unavailable
   * unless the daemon explicitly enabled required external guarding.
   */
  externalToolGuardPrepare: 'qwen/control/external_tool_guard/prepare',
  sessionCd: 'qwen/control/session/cd',
  sessionManagedConversationBindingCommit:
    'qwen/control/session/managed-conversation-binding/commit',
  sessionManagedConversationBindingRelease:
    'qwen/control/session/managed-conversation-binding/release',
  resolveSubSessionWorkspace: 'qwen/control/resolve-sub-session-workspace',
  /**
   * Also called by the CHILD UP into the parent (like `clientMcpMessage`): the
   * `create_sub_session` tool, running inside a child's agent turn, asks the
   * daemon to spawn a fresh top-level sub-session and run a prompt in it. Params:
   * `{ prompt, completion:'sent'|'first-turn', model?, name?, callerSessionId? }`;
   * result: `{ sessionId, result?, stopReason? }` (result present only for the
   * `first-turn` mode, which waits for the sub-session's first turn to finish).
   */
  createSubSession: 'qwen/control/create-sub-session',
  querySubSessions: 'qwen/control/query-sub-sessions',
  cancelSubSessionQuery: 'qwen/control/cancel-sub-session-query',
  sessionReference: 'qwen/control/session-reference',
  updateAutofixWatch: 'qwen/control/autofix-watch/update',
  createCurrentSessionScheduledTask:
    'qwen/control/scheduled-task/create-current',
  liveCaptureScreenContext: 'qwen/control/live/capture-screen-context',
  liveTaskTool: 'qwen/control/live/task-tool',
  liveSpeakToUser: 'qwen/control/live/speak-to-user',
  channelDelivery: 'qwen/control/channel-delivery',
} as const;

/**
 * Which of a scheduled run's two messages a delivery is. A run whose work
 * settles within its first turn sends one message and names no stage.
 */
export type ScheduledDeliveryStage = 'interim' | 'final';

export function scheduledDeliveryId(
  taskId: string,
  firedAt: number,
  stage?: ScheduledDeliveryStage,
): string {
  const fireId = `${taskId}:${firedAt}`;
  return stage === 'final' ? `${fireId}:final` : fireId;
}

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

export type ServeMcpDiscoveryState =
  | 'not_started'
  | 'in_progress'
  | 'completed';

export type ServeMcpServerRuntimeStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected';

export type ServeMcpTransport =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'websocket'
  | 'sdk'
  | 'unknown';

export type ServeMcpTransportState = 'live' | 'standby';

export interface ServeWorkspaceMcpServerStatus extends ServeStatusCell {
  kind: 'mcp_server';
  name: string;
  mcpStatus?: ServeMcpServerRuntimeStatus;
  /**
   * Whether a connected server currently holds a live backing transport
   * (`'live'`) or is a lazily registered bundled declaration with no running
   * subprocess (`'standby'`). Present on new daemons whenever `mcpStatus` is
   * `'connected'`; absent on older daemons or when not connected.
   */
  transportState?: ServeMcpTransportState;
  transport: ServeMcpTransport;
  disabled: boolean;
  hasOAuthTokens?: boolean;
  requiresAuth?: boolean;
  approvalState?: 'pending' | 'rejected';
  authenticationState?: 'pending' | 'succeeded' | 'failed';
  authenticationError?: string;
  source?: 'user' | 'project' | 'extension';
  configOrigin?:
    | 'user_settings'
    | 'workspace_settings'
    | 'project_mcp_json'
    | 'system_settings'
    | 'extension'
    | 'runtime'
    | 'bundled';
  removable?: boolean;
  config?: {
    command?: string;
    args?: string[];
    httpUrl?: string;
    url?: string;
    cwd?: string;
  };
  description?: string;
  extensionName?: string;
  /**
   * Count of MCP resources (`resources/list`) this server advertises,
   * from the workspace `ResourceRegistry`. Rides the existing status
   * payload so dashboards can show a "Resources: N" line and gate a
   * resource-browser affordance without a separate fetch. Absent on
   * older daemons; present (including `0`) on newer daemons for
   * non-disabled servers. The full list is fetched lazily via
   * `qwen/status/workspace/mcp/resources`.
   */
  resourceCount?: number;
  /**
   * Count of MCP prompts (`prompts/list`) this server advertises, from
   * the workspace `PromptRegistry`. Inline-only (there is no prompt
   * drill-down endpoint — prompts surface as slash commands), so this
   * count is the sole signal a dashboard has. Absent on older daemons;
   * present (including `0`) on newer daemons for non-disabled servers.
   */
  promptCount?: number;
  /**
   * Why this server is not live, when known. Distinguishes
   * operator-disabled (`disabled: true` from `disabledMcpServers`
   * config) from The budget feature budget-refused (`status: 'error', errorKind:
   * 'budget_exhausted'`). Operators dashboarding the workspace
   * shouldn't have to cross-reference the `errors[]` or `budgets[]`
   * arrays to render a per-server row correctly.
   */
  disabledReason?: 'config' | 'budget';
  /**
   * Pool-mode workspaces can hold multiple
   * `PoolEntry` instances under the same `name` when sessions inject
   * different fingerprints (e.g. per-session OAuth headers). Absent on
   * older daemons and on daemons with `QWEN_SERVE_NO_MCP_POOL=1`;
   * present (≥1) when the pool advertises `mcp_workspace_pool`.
   * Operators use this to render an "N entries" badge or drill into
   * `entrySummary` for the per-entry breakdown.
   */
  entryCount?: number;
  /**
   * Per-entry breakdown for multi-entry server
   * names. `entryIndex` is a stable opaque integer assigned at entry
   * creation (V21-7) — NOT the raw fingerprint, which would leak
   * OAuth/env rotation timing through snapshot diffs. `refs` is the
   * count of sessions currently attached. `status` is the per-entry
   * runtime status (`connected` / `connecting` / `disconnected`) so
   * dashboards can show per-entry health when the aggregated
   * `mcpStatus` rolls up to `connected` while one entry is still
   * reconnecting.
   *
   * Old SDK clients ignore the field per the additive-only protocol
   * contract; new clients gate UI on `entryCount > 1`. The pair
   * (`entryCount`, `entrySummary`) is always present together when
   * advertised — `mcp_workspace_pool` capability tag implies both.
   */
  entrySummary?: ReadonlyArray<{
    entryIndex: number;
    refs: number;
    status: ServeMcpServerRuntimeStatus;
  }>;
}

/** Budget mode for the MCP client guardrails. */
export type ServeMcpBudgetMode = 'enforce' | 'warn' | 'off';

/**
 * MCP budget status cell. Surfaced as one entry in
 * `ServeWorkspaceMcpStatus.budgets[]`. Daemons advertising
 * `mcp_workspace_pool` emit workspace-scoped accounting; the legacy no-pool
 * fallback emits session-scoped accounting.
 *
 * Consumers MUST tolerate additional entries with unrecognized
 * `scope` values — drop them rather than failing.
 */
export interface ServeMcpBudgetStatusCell extends ServeStatusCell {
  kind: 'mcp_budget';
  /**
   * Identifies which accounting scope this cell describes.
   *
   * `'workspace'` means sessions inside the selected runtime share an MCP pool
   * and budget. `'session'` is the legacy per-session manager used when
   * `mcp_workspace_pool` is absent.
   *
   * The `string & {}` widening keeps IDE autocomplete + literal narrowing for
   * known scopes while allowing unknown scopes through without a compile-time
   * break. Consumers drop unrecognized scopes rather than failing.
   */
  scope: 'session' | 'workspace' | (string & {});
  /** Live (CONNECTED) MCP client count at snapshot time. */
  liveCount: number;
  /** Configured cap (positive integer). Absent only when mode is `off`. */
  budget?: number;
  /** Active enforcement mode. `off` mode produces no cell — `budgets: []`. */
  mode: ServeMcpBudgetMode;
  /** Servers refused during the most recent discovery pass. */
  refusedCount: number;
}

export interface ServeWorkspaceMcpStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  runtimeEpoch?: number;
  source?: 'live' | 'cache';
  discoveryState?: ServeMcpDiscoveryState;
  servers: ServeWorkspaceMcpServerStatus[];
  errors?: ServeStatusCell[];
  /** The budget feature: live MCP client count (sum across all transports). */
  clientCount?: number;
  /** The budget feature: configured budget. Absent when no cap was set. */
  clientBudget?: number;
  /** The budget feature: active enforcement mode. Absent on older daemons. */
  budgetMode?: ServeMcpBudgetMode;
  /**
   * The budget feature: workspace-level status cells for budget enforcement. Always
   * an array (possibly empty) on newer daemons; absent on older
   * daemons. A future version may add a `scope: 'pool'` cell alongside.
   */
  budgets?: ServeMcpBudgetStatusCell[];
}

export interface ServeWorkspaceMcpToolStatus {
  name: string;
  serverToolName?: string;
  description?: string;
  schema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  isValid: boolean;
  invalidReason?: string;
}

export interface ServeWorkspaceMcpToolsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  runtimeEpoch?: number;
  acpChannelLive: boolean;
  tools: ServeWorkspaceMcpToolStatus[];
  errors?: ServeStatusCell[];
}

/**
 * One resource advertised by an MCP server (`resources/list`). Mirrors
 * the `MCPResourceDisplayInfo` the TUI `/mcp` dialog renders: metadata
 * only (no content). The content is read on demand in-chat via the
 * `@<serverName>:<uri>` reference, which the frontend reconstructs from
 * `serverName` (the parent `ServeWorkspaceMcpResourcesStatus`) + `uri`.
 */
export interface ServeWorkspaceMcpResourceStatus {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

/**
 * Drill-down payload for `GET /workspace/mcp/:server/resources`. Mirrors
 * `ServeWorkspaceMcpToolsStatus` — resources are a per-server drill-down
 * exactly like tools, kept off the base `/workspace/mcp` status so that
 * frequently-polled payload stays lean.
 */
export interface ServeWorkspaceMcpResourcesStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  runtimeEpoch?: number;
  acpChannelLive: boolean;
  resources: ServeWorkspaceMcpResourceStatus[];
  errors?: ServeStatusCell[];
}

export type ServeSkillLevel = 'project' | 'user' | 'extension' | 'bundled';

export interface ServeWorkspaceSkillStatus extends ServeStatusCell {
  kind: 'skill';
  name: string;
  description: string;
  level: ServeSkillLevel;
  modelInvocable: boolean;
  disabledReason?: 'hard' | 'default' | 'inactive_extension';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
  userInvocable?: false;
  installedPath?: string;
  argumentHint?: string;
  model?: string;
  /** Canonical name of the extension that provides this skill. */
  extensionName?: string;
  /** Localized presentation name; never use as an extension identity. */
  extensionDisplayName?: string;
}

export interface ServeWorkspaceSkillsRefreshResult {
  sessionsRefreshed: number;
  sessionsFailed: number;
  configsRefreshed?: number;
  configsFailed?: number;
  reason?: ServeWorkspaceSkillsRefreshReason;
}

export type ServeWorkspaceSkillsRefreshReason = 'settings' | 'content' | 'all';

export interface ServeWorkspaceSkillsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  runtimeEpoch?: number;
  skills: ServeWorkspaceSkillStatus[];
  errors?: ServeStatusCell[];
  /** Daemon observation metadata; omitted by direct runtime/config reads. */
  snapshot?: {
    observedAt: number;
    ageMs: number;
    stale: boolean;
    refreshing: boolean;
  };
}

/**
 * Sanitized Skill and MCP snapshots built from one live session's Config.
 * The nested workspace status envelopes are reused intentionally so their
 * loading, error, discovery, and compatibility fields remain identical.
 */
export interface ServeSessionResourcesStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  skills: ServeWorkspaceSkillsStatus;
  /**
   * Session-scoped MCP snapshot. Status, discovery, and accounting come from
   * the selected session's manager; workspace-owned pool, budget, and
   * discovery-error enrichments are absent. The name-keyed `hasOAuthTokens`,
   * `requiresAuth`, `authenticationState`, and `authenticationError` fields
   * are always absent; consumers must not treat their absence as a negative
   * authentication state.
   */
  mcp: ServeWorkspaceMcpStatus;
}

export interface ServeWorkspaceProviderCurrent {
  authType?: string;
  modelId?: string;
  baseUrl?: string;
  fastModelId?: string;
  visionModelId?: string;
}

export interface ServeWorkspaceProviderModel {
  channelKey?: string;
  configurationKey?: string;
  /** Registry-effective purpose of this route (first registration wins). */
  purpose?: 'chat' | 'fast' | 'vision' | 'image' | 'voice' | 'realtime';
  /** Key of this route in the workspace model-preferences catalog. */
  preferenceKey?: string;
  /** Model route identity using the registered endpoint. */
  registryRouteKey?: string;
  /** Effective endpoint host, including any inherited endpoint setting. */
  endpointHost?: string;
  modelId: string;
  baseModelId: string;
  name: string;
  description?: string | null;
  contextLimit?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isCurrent: boolean;
  isRuntime: boolean;
  configOptions?: unknown[];
}

export interface ServeWorkspaceProviderStatus extends ServeStatusCell {
  kind: 'model_provider';
  authType: string;
  current: boolean;
  models: ServeWorkspaceProviderModel[];
}

export type ServeWorkspaceNewSessionModelMode =
  | 'default'
  | 'pinned'
  | 'last-used'
  | 'inherit'
  | 'unavailable';

export type ServeWorkspaceNewSessionEffortMode =
  | 'default'
  | 'last-used'
  | 'inherit'
  | 'lowest'
  | 'balanced'
  | 'highest'
  | 'none'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type ServeWorkspaceNewSessionPolicyScope = 'user' | 'workspace';

export interface ServeWorkspaceNewSessionPolicyPreview {
  modelMode: ServeWorkspaceNewSessionModelMode;
  /** Resolved ACP modelId when modelMode === 'pinned' and channel is available. */
  modelId?: string;
  /** Scope supplying the non-default model policy (absent when 'default'). */
  modelScope?: ServeWorkspaceNewSessionPolicyScope;
  effortMode: ServeWorkspaceNewSessionEffortMode;
  /** Resolved reasoning selection for the preview target model when determinable server-side. */
  reasoningEffort?:
    | 'none'
    | 'default'
    | 'low'
    | 'medium'
    | 'high'
    | 'xhigh'
    | 'max';
  /** Scope supplying the non-default effort policy (absent when 'default'). */
  effortScope?: ServeWorkspaceNewSessionPolicyScope;
}

export interface ServeWorkspaceProvidersStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  acpChannelLive?: boolean;
  current?: ServeWorkspaceProviderCurrent;
  newSessionPolicy?: ServeWorkspaceNewSessionPolicyPreview;
  approvalMode?: string;
  providers: ServeWorkspaceProviderStatus[];
  errors?: ServeStatusCell[];
}

export interface ServeSessionContextStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  /** Bridge-owned live workspace and catalog snapshot, not the agent's target directory. */
  modelSwitchGuard?: { workspaceCwd: string; token: string };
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
  isEstimated?: boolean;
  showDetails?: boolean;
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

export interface ServeSessionSupportedCommandsStatus {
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

/** Parsed `export const meta` contract of a saved workflow script. */
export interface ServeSavedWorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

/** One saved workflow definition, resolved and read for display. */
export interface ServeSessionSavedWorkflowDetail {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  name: string;
  source: 'project' | 'user' | 'extension';
  /** Absolute path of the `.js` file the definition was read from. */
  scriptPath: string;
  /** Full script source, `export const meta` included. */
  script: string;
  /** Parsed meta block, or null when the script declares none or it is malformed. */
  meta: ServeSavedWorkflowMeta | null;
  /** Why `meta` is null although a meta block is present. */
  metaError?: string;
}

/**
 * Envelope for one saved-workflow read. `workflow` is null when the name is
 * unknown, the file cannot be read, or Workflow controls are unavailable for
 * the session (untrusted workspace) — the same fail-closed shape on every
 * transport, so clients never need a 404 branch.
 */
export interface ServeSessionSavedWorkflowStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  name: string;
  workflow: ServeSessionSavedWorkflowDetail | null;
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

export type ServeSessionTaskLifecycleStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ServeSessionProcessTaskLifecycleStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ServeSessionAgentTaskStatus {
  kind: 'agent';
  id: string;
  label: string;
  description: string;
  status: ServeSessionTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  subagentType?: string;
  isBackgrounded: boolean;
  error?: string;
  resumeBlockedReason?: string;
  stats?: { totalTokens: number; toolUses: number; durationMs: number };
  recentActivities?: Array<{ name: string; description: string; at: number }>;
  prompt?: string;
  /** Tool call in the parent session that launched this agent. */
  toolUseId?: string;
  /**
   * `id` of the agent task that spawned this one; absent for agents
   * launched by the top-level session. Mirrors `AgentTask.parentAgentId`
   * (a `null` there serializes as absent here). Lets clients render the
   * roster as a tree.
   */
  parentAgentId?: string;
  /**
   * Display name (`subagentType`) of the spawning agent, captured at
   * registration time so it survives the parent's eviction. Display-only.
   */
  parentName?: string;
  /** Launch depth (0-based; 0 = spawned by the top-level session). */
  depth?: number;
}

export interface ServeSessionShellTaskStatus {
  kind: 'shell';
  id: string;
  label: string;
  description: string;
  status: ServeSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  command: string;
  cwd: string;
  pid?: number;
  exitCode?: number;
  error?: string;
  toolUseId?: string;
}

export interface ServeSessionMonitorRecentEvent {
  at: number;
  line: string;
}

export interface ServeSessionMonitorTaskStatus {
  kind: 'monitor';
  id: string;
  label: string;
  description: string;
  status: ServeSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  command: string;
  cwd?: string;
  pid?: number;
  eventCount: number;
  lastEventTime: number;
  maxEvents?: number;
  idleTimeoutMs?: number;
  droppedLines: number;
  recentEvents?: ServeSessionMonitorRecentEvent[];
  exitCode?: number;
  error?: string;
  ownerAgentId?: string;
  toolUseId?: string /** Set when the task is an MCP event subscription, not a shell command. */;
  source?: { type: 'mcp_events'; server: string; event: string };
}

export interface ServeWorkflowPhaseVisit {
  id: string;
  index: number;
  title: string;
  startedAt: number;
  endedAt?: number;
}

/** A phase the script declares in `meta.phases`, reached or not. */
export interface ServeWorkflowPlannedPhase {
  title: string;
  detail?: string;
}

export type ServeWorkflowDispatchStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'cached';

export interface ServeWorkflowDispatchStatusEntry {
  stepId?: string;
  workflowCallId?: string;
  id: string;
  phaseVisitId: string | null;
  label: string;
  prompt: string;
  subagentId?: string;
  status: ServeWorkflowDispatchStatus;
  dependsOn: string[];
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

export interface ServeWorkflowApprovalStatusEntry {
  approvalId: string;
  subagentId: string;
  name: string;
  description: string;
  at: number;
}

interface ServeWorkflowEventBase {
  id: string;
  at: number;
}

export type ServeWorkflowEvent =
  | (ServeWorkflowEventBase & {
      type: 'phase-started';
      phaseVisitId: string;
      title: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'phase-completed';
      phaseVisitId: string;
    })
  | (ServeWorkflowEventBase & {
      type:
        | 'dispatch-queued'
        | 'dispatch-started'
        | 'dispatch-completed'
        | 'dispatch-cancelled'
        | 'dispatch-cached';
      dispatchId: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'dispatch-failed';
      dispatchId: string;
      error: string;
    })
  | (ServeWorkflowEventBase & { type: 'log'; message: string })
  | (ServeWorkflowEventBase & {
      type: 'approval-requested' | 'approval-settled';
      name: string;
      dispatchId?: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'workflow-completed' | 'workflow-cancelled';
    })
  | (ServeWorkflowEventBase & {
      type: 'workflow-failed';
      error: string;
    });

/**
 * A workflow run's large-run flag: the first threshold it crossed. Mirrors
 * core's `WorkflowSizeWarning`.
 */
export interface ServeWorkflowSizeWarning {
  axis: 'agents' | 'tokens';
  /** Dispatches issued by the run, excluding journal replays. */
  scheduledAgents: number;
  totalTokens: number;
  projectedTokens: number;
  agentCap: number;
  tokenCap: number;
  /** Whether the agent threshold came from the size guideline setting. */
  capFromGuideline: boolean;
  at: number;
}

export interface ServeWorkflowCallTrace {
  id: string;
  stepId?: string;
  workflowName?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt?: number;
  error?: string;
}

/**
 * Start input for the `run-saved` and `run-script` workflow actions: what to
 * run beyond the definition itself. The control actions (`pause`, `resume`,
 * `retry`, `rerun`, `delete-history`) ignore it — a retry or rerun replays the
 * original run's own `args` and `sourceRef`, which is what makes it the same
 * run rather than a new one.
 */
export interface ServeWorkflowActionInput {
  /** Bound to the script's `args` global; any JSON value. */
  args?: unknown;
  /**
   * The caller's own definition id and revision, recorded on the run, its
   * journal and its snapshot so a host can tie a run back to what it built.
   */
  sourceRef?: { id: string; revision: string };
  /** `run-script` only: the script source to run. */
  script?: string;
}

/**
 * The start input a workflow-action request carries, or `undefined` when it
 * carries none — in which case the request reaching the session runtime is
 * byte-identical to one sent before start input existed.
 *
 * Values are forwarded verbatim rather than checked here: the session runtime
 * that starts the run validates them against the workflow tool's own rules, so
 * every entry point refuses a malformed `sourceRef` with the same text.
 */
export function readServeWorkflowActionInput(
  body: Record<string, unknown>,
): ServeWorkflowActionInput | undefined {
  const input: ServeWorkflowActionInput = {};
  // `args` is any JSON value, `null` included, so presence decides.
  if (Object.hasOwn(body, 'args')) input.args = body['args'];
  if (Object.hasOwn(body, 'sourceRef')) {
    input.sourceRef = body[
      'sourceRef'
    ] as ServeWorkflowActionInput['sourceRef'];
  }
  if (Object.hasOwn(body, 'script')) {
    input.script = body['script'] as ServeWorkflowActionInput['script'];
  }
  return Object.keys(input).length > 0 ? input : undefined;
}

export interface ServeSessionWorkflowTaskStatus {
  sourceRef?: { id: string; revision: string };
  workflowCalls?: ServeWorkflowCallTrace[];
  workflowCallsTruncated?: boolean;
  kind: 'workflow';
  id: string;
  /** Tool call in the parent session that launched this workflow. */
  toolUseId?: string;
  /** Chat that owns the workflow dispatch transcripts. */
  parentSessionId?: string;
  /** Saved workflow definition name, when this run came from one. */
  workflowName?: string;
  /**
   * Restored from the project snapshot store. `pause` and `resume` do not
   * apply; `delete-history` does, and so do `retry` and `rerun` when
   * `workflowToolFeatures.retryHistorical` is reported.
   */
  isHistorical?: boolean;
  /**
   * The run was launched with `args` too large for its snapshot to keep. It
   * is one reason for {@link argsUnavailable}, reported separately so a
   * client can say which.
   */
  argsOmitted?: true;
  /**
   * The run cannot be retried or rerun from history because its history does
   * not have the `args` to start it with: they were too large to keep
   * (`argsOmitted`), or the snapshot predates keeping them at all and so
   * cannot say whether the run had any. Offer neither action when this is
   * set -- the daemon answers both with `workflow_args_unavailable`.
   */
  argsUnavailable?: true;
  sourceRunId?: string;
  startMode?: 'retry' | 'rerun';
  label: string;
  description: string;
  status: ServeSessionTaskLifecycleStatus | 'pausing';
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  isBackgrounded: boolean;
  currentPhase: string | null;
  phaseVisits: ServeWorkflowPhaseVisit[];
  /**
   * The phases the script declares in `meta.phases`, in order. Present from
   * the start of the run, so a client can show phases the script has not
   * reached yet; absent when the script declares none, and on daemons that
   * predate the field.
   */
  plannedPhases?: ServeWorkflowPlannedPhase[];
  dispatches: ServeWorkflowDispatchStatusEntry[];
  agentsDispatched: number;
  agentsCompleted: number;
  /**
   * Journaled agent() calls a resume ran live again, because the previous run
   * failed them or was interrupted with them in flight. Absent on snapshots
   * created before respawns were counted; treat as 0.
   */
  agentsRespawned?: number;
  /**
   * Present once the run crossed a large-run threshold; absent while it stays
   * within bounds and on snapshots created before the flag existed.
   */
  sizeWarning?: ServeWorkflowSizeWarning;
  tokensSpent: number;
  tokenBudgetTotal: number | null;
  recentLogs: string[];
  /** Ordered runtime facts; absent for snapshots created before event tracing. */
  events?: ServeWorkflowEvent[];
  pendingApprovalCount: number;
  pendingApprovals?: ServeWorkflowApprovalStatusEntry[];
  error?: string;
}

export interface ServeSessionScheduledTaskStatus {
  id: string;
  /** 'cron' for session-scoped cron_create jobs, 'wakeup' for self-paced loop_wakeup. */
  source: 'cron' | 'wakeup';
  cronExpr: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  expiresAt: number | null;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  gate?: string;
  /** False when the owning session's scheduler has been disabled. */
  enabled?: boolean;
}

export type ServeSessionTaskStatus =
  | ServeSessionAgentTaskStatus
  | ServeSessionShellTaskStatus
  | ServeSessionMonitorTaskStatus
  | ServeSessionWorkflowTaskStatus;

export interface ServeSessionTasksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  now: number;
  videoTasks?: VideoTaskSnapshot[];
  tasks: ServeSessionTaskStatus[];
  /** Active in-memory session-scoped cron jobs and pending loop wakeups. */
  scheduledTasks?: ServeSessionScheduledTaskStatus[];
}

export interface ServeSessionShellChildProcess {
  pid: number;
  command: string;
  state?: string;
}

/**
 * Point-in-time detail for one running or retained shell task.
 *
 * The tasks list carries lifecycle facts only; this surface carries the
 * things that need a filesystem read or an OS probe and are therefore fetched
 * on demand by an open detail panel.
 */
export interface ServeSessionShellTaskRuntime {
  /**
   * Resident set size of the shell's process tree, in bytes. Absent when the
   * pid is unknown, the process already exited, or the platform probe failed.
   * Shared pages are counted once per process, so this is an upper bound for
   * "how much this task holds".
   */
  memoryBytes?: number;
  /** Normalized active state code (`R`, `S`, `D`, `T`, `Z`) for the process tree. */
  processState?: string;
  /** Cumulative process-tree CPU time in milliseconds. */
  cpuTimeMs?: number;
  /** Bounded summary of descendant processes under the shell pid. */
  childProcesses?: ServeSessionShellChildProcess[];
  /** Total descendant process count (may exceed `childProcesses.length`). */
  childProcessCount?: number;
  /**
   * Epoch ms when the process health sample was collected; reused on 2s cache
   * hits so clients can distinguish fresh CPU readings from cached ones.
   */
  processSampledAt?: number;
  /** Statically detected stdout redirection target hint from the command string. */
  outputRedirectedTarget?: string;
  /** Size of the captured stdout/stderr file, in bytes. */
  outputBytes?: number;
  /** Epoch ms of the output file's last write. */
  outputModifiedAt?: number;
  /** Age of the captured output at sample time, in milliseconds. */
  outputAgeMs?: number;
  /**
   * Tail of the captured stdout/stderr, sanitized for display. Absent when
   * the file is missing or empty.
   */
  outputTail?: string;
  /** True when `outputTail` starts mid-file (the head was dropped). */
  outputTailTruncated?: boolean;
  /**
   * Read failure message. Fields from a part that did succeed may still be
   * present (the stat and the tail read fail independently).
   */
  outputError?: string;
}

export interface ServeSessionTaskRuntimeStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  taskId: string;
  /** Null when the task is unknown/evicted or is not a shell task. */
  runtime: ServeSessionShellTaskRuntime | null;
  /**
   * Reconstructed shell task metadata when the task was evicted from the
   * in-memory registry but its terminal sidecar remains on disk.
   */
  task?: ServeSessionShellTaskStatus;
}

export interface ServeSessionAgentsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  now: number;
  tasks: ServeSessionAgentTaskStatus[];
}

export interface ServeAgentTraceNode {
  agentId: string;
  agentType: string;
  description: string;
  parentSessionId: string;
  parentAgentId: string | null;
  rootAgentId: string;
  toolUseId?: string;
  depth?: number;
  status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  createdAt: string;
  lastUpdatedAt?: string;
  lastError?: string;
  lineageState: 'complete' | 'orphaned' | 'cycle';
}

export interface ServeSessionAgentTrace {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  nodes: ServeAgentTraceNode[];
  rootAgentIds: string[];
  warnings: string[];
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

/**
 * One model call the daemon made on a session's behalf (Live realtime reply,
 * voice dictation), recorded in the session's usage like an agent API call.
 */
export interface SessionModelUsage {
  model: string;
  source: 'live' | 'voice';
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  durationMs: number;
}

export interface ServeSessionStatsStatus
  extends Partial<
    ReturnType<
      import('@qwen-code/qwen-code-core/telemetry/usage-history.js').UsageHistory['snapshot']
    >
  > {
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
}

/**
 * Workspace memory + agents read surfaces.
 *
 * Both shapes mirror the `kind / status / error? / errorKind? / hint?`
 * cell pattern that The mcp/skills/providers status structures use,
 * so the SDK reducer can render any of these with one pattern.
 */

export type ServeContextFileScope = 'workspace' | 'global';

export interface ServeWorkspaceMemoryFile {
  kind: 'memory_file';
  /** Absolute path to the discovered memory file. */
  path: string;
  /**
   * 'workspace' for files under the bound workspace tree, 'global' for
   * `~/.qwen/QWEN.md` style entries. Helps adapters render scope chips.
   */
  scope: ServeContextFileScope;
  /** Size in bytes of the file's serialized contents on disk. */
  bytes: number;
  /**
   * File text, present only when the caller asked for content
   * (`GET /workspace/memory?content=true`), the read succeeded, and the
   * on-disk bytes are valid BOM-free UTF-8. A `mode:'replace'` client may
   * treat it as the file's full text. Absent for non-UTF-8 or BOM'd
   * files (a lossy decode is never served as replaceable text) and for
   * reads that raced a concurrent write.
   */
  content?: string;
  /**
   * Present and true when `content` stops at the daemon's read cap, the
   * read raced a concurrent write, or the on-disk bytes are not BOM-free
   * UTF-8. `content` is omitted for the latter two cases; retrying
   * unchanged bytes cannot repair an encoding issue.
   */
  truncated?: boolean;
}

export interface ServeWorkspaceMemoryStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  files: ServeWorkspaceMemoryFile[];
  /** Total bytes across all hierarchical files (sum of `files[].bytes`). */
  totalBytes: number;
  /**
   * Number of merged QWEN.md / AGENTS.md files the loader pulled in.
   * Mirrors `LoadServerHierarchicalMemoryResponse.fileCount`.
   */
  fileCount: number;
  /** Baseline path-rule count from `.qwen/rules/`. */
  ruleCount: number;
  errors?: ServeStatusCell[];
}

/**
 * Storage level for a subagent definition surfaced through
 * `GET /workspace/agents` and the per-`agentType` detail route.
 *
 * `project` / `user` / `builtin` are the values the daemon actually
 * returns today. `extension` and `session` are forward-compat slots:
 * the daemon-scoped `SubagentManager` runs against a stub `Config`
 * whose `getActiveExtensions()` returns `[]`, and session-level
 * subagents live in a runtime-only cache no CRUD route reads.
 * Mirrors `DaemonAgentLevel` in `@qwen-code/sdk` so route + SDK
 * consumers see the same forward-compat union.
 */
export type ServeAgentLevel =
  | 'project'
  | 'user'
  | 'builtin'
  | 'extension'
  | 'session';

export interface ServeWorkspaceAgentSummary {
  kind: 'agent';
  name: string;
  description: string;
  level: ServeAgentLevel;
  isBuiltin: boolean;
  /** Whether this agent restricts the tool set via `tools:` frontmatter. */
  hasTools: boolean;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  color?: string;
  background?: boolean;
  approvalMode?: string;
  permissionMode?: string;
  maxTurns?: number;
  mcpServerNames?: string[];
  hookEvents?: string[];
  runConfig?: { max_time_minutes?: number; max_turns?: number };
  extensionName?: string;
  /** Absolute path to the file backing this agent (or sentinel for built-ins). */
  filePath?: string;
}

export interface ServeWorkspaceAgentDetail extends ServeWorkspaceAgentSummary {
  systemPrompt: string;
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
}

export interface ServeWorkspaceAgentsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  agents: ServeWorkspaceAgentSummary[];
  errors?: ServeStatusCell[];
}

// ---------------------------------------------------------------------------
// Issue #4514 T3.9: workspace + session hooks diagnostic surfaces.
// ---------------------------------------------------------------------------

export type ServeHookMatcherKind =
  | 'toolName'
  | 'agentType'
  | 'trigger'
  | 'sessionTrigger'
  | 'error'
  | 'notificationType'
  | 'commandName'
  | 'filePath';

export interface ServeHookEventMeta {
  description: string;
  matcherKind?: ServeHookMatcherKind;
}

export interface ServeCommandHookConfig {
  type: 'command';
  command: string;
  /** Display text for an exec-form hook, with settings placeholders intact. */
  commandText?: string;
  name?: string;
  description?: string;
  timeout?: number;
  hasCustomPath?: boolean;
  async?: boolean;
  shell?: 'bash' | 'powershell';
  statusMessage?: string;
}

export interface ServeHttpHookConfig {
  type: 'http';
  url: string;
  name?: string;
  description?: string;
  timeout?: number;
  allowedEnvVars?: string[];
  if?: string;
  statusMessage?: string;
  once?: boolean;
}

export interface ServeFunctionHookConfig {
  type: 'function';
  id?: string;
  name?: string;
  description?: string;
  timeout?: number;
  errorMessage?: string;
  statusMessage?: string;
}

export interface ServePromptHookConfig {
  type: 'prompt';
  prompt: string;
  name?: string;
  description?: string;
  timeout?: number;
  model?: string;
  statusMessage?: string;
}

export interface ServeUnknownHookConfig {
  type: string;
  name?: string;
  description?: string;
  timeout?: number;
  statusMessage?: string;
}

export type ServeHookConfig =
  | ServeCommandHookConfig
  | ServeHttpHookConfig
  | ServeFunctionHookConfig
  | ServePromptHookConfig
  | ServeUnknownHookConfig;

export type ServeHookSource =
  | 'project'
  | 'user'
  | 'system'
  | 'extensions'
  | 'session';

/**
 * Read-only static health of a hook config, computed by the serve layer
 * under the contract shared with the hooks-core PR (PR 1). Never executes
 * the hook.
 */
export interface ServeHookHealthStatus {
  status: 'ok' | 'warning' | 'broken';
  code?:
    | 'missing_executable'
    | 'missing_script'
    | 'platform_path_mismatch'
    | 'legacy_ms_timeout';
  message?: string;
}

export const HOOK_PUBLIC_PROJECTION = 'redacted-v1' as const;

export interface ServeHookEntry {
  kind: 'hook';
  eventName: string;
  config: ServeHookConfig;
  source: ServeHookSource;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /** Why a disabled hook is off; absent when enabled or the reason is entry-local. */
  disabledReason?: string;
  /** Child-to-daemon marker for already-redacted data; not a management field. */
  publicProjection?: typeof HOOK_PUBLIC_PROJECTION;
  /** Stable management key (v1 contract shared with hooks-core). */
  hookKey?: string;
  disabledScopes?: Array<'user' | 'workspace' | 'system' | 'systemDefaults'>;
  ambiguous?: boolean;
  /** Static health; absent when not requested or unavailable. */
  health?: ServeHookHealthStatus;
  muteMessage?: string;
  hookId?: string;
  skillRoot?: string;
}

export interface ServeWorkspaceHooksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  disabled: boolean;
  hooks: ServeHookEntry[];
  events: Record<string, ServeHookEventMeta>;
  /**
   * The workspace's project hooks await the user's approval decision. A
   * client renders its approval affordance from this flag and records the
   * decision via SERVE_CONTROL_EXT_METHODS.projectHooksApprove.
   */
  pendingApproval?: boolean;
  /** Sanitized display lines of the withheld hooks, for the approval prompt. */
  pendingApprovalHooks?: string[];
  /**
   * The canonical hash of the block this prompt renders. The client echoes
   * it back with the decision so the daemon binds that decision to the
   * exact block the user reviewed; a block that changed since the render
   * stays pending instead of being approved unseen.
   */
  pendingApprovalHash?: string;
  errors?: ServeStatusCell[];
  /** Effective top-level `disableAllHooks` across settings scopes. */
  allHooksDisabled?: boolean;
  /** Scope supplying the effective boolean, including an explicit false. */
  allHooksDisabledScope?: 'user' | 'workspace' | 'system' | 'systemDefaults';
  /**
   * Union of `hooks.disabled` keys across settings scopes (dedup, ordered).
   * Internal write/provenance state only: the raw keys may embed an expanded
   * matcher, so HTTP responses always withhold the list.
   */
  disabledHookKeys?: string[];
  /** Entries whose static health is `broken`. */
  brokenCount?: number;
  /** False when the daemon omitted the hooks write routes (e.g. paired engines). */
  writable?: boolean;
}

export interface ServeSessionHooksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  disabled: boolean;
  hooks: ServeHookEntry[];
  errors?: ServeStatusCell[];
}

export const IDLE_HOOK_EVENTS: Record<HookEventName, ServeHookEventMeta> = {
  PreToolUse: { description: 'Before tool execution', matcherKind: 'toolName' },
  PostToolUse: { description: 'After tool execution', matcherKind: 'toolName' },
  PostToolUseFailure: {
    description: 'After tool execution fails',
    matcherKind: 'toolName',
  },
  PostToolBatch: { description: 'After a batch of tool calls resolves' },
  Notification: {
    description: 'When notifications are sent',
    matcherKind: 'notificationType',
  },
  UserPromptSubmit: { description: 'When the user submits a prompt' },
  UserPromptExpansion: {
    description: 'When a slash command expands into a prompt',
    matcherKind: 'commandName',
  },
  SessionStart: {
    description: 'When a new session is started',
    matcherKind: 'sessionTrigger',
  },
  MessageDisplay: {
    description: 'Repeatedly, as the assistant reply streams',
  },
  Stop: { description: 'Right before Qwen Code concludes its response' },
  SubagentStart: {
    description: 'When a subagent is started',
    matcherKind: 'agentType',
  },
  SubagentStop: {
    description: 'Right before a subagent concludes its response',
    matcherKind: 'agentType',
  },
  PreCompact: {
    description: 'Before conversation compaction',
    matcherKind: 'trigger',
  },
  PostCompact: {
    description: 'After conversation compaction',
    matcherKind: 'trigger',
  },
  SessionEnd: {
    description: 'When a session is ending',
    matcherKind: 'sessionTrigger',
  },
  SessionDelete: {
    description: 'After an explicitly selected session is deleted',
  },
  PermissionRequest: {
    description: 'When a permission dialog is displayed',
    matcherKind: 'toolName',
  },
  PermissionDenied: {
    description: 'When a tool call is denied',
    matcherKind: 'toolName',
  },
  StopFailure: {
    description: 'When the turn ends due to an API error',
    matcherKind: 'error',
  },
  TodoCreated: { description: 'When a new todo item is created' },
  TodoCompleted: { description: 'When a todo item is marked as completed' },
  InstructionsLoaded: {
    description: 'When an instruction or context file is loaded',
    matcherKind: 'filePath',
  },
  FileChanged: {
    description: 'When a watched file is added, changed, or deleted',
    matcherKind: 'filePath',
  },
};

// ---------------------------------------------------------------------------
// Workspace extensions diagnostic surface.
// ---------------------------------------------------------------------------

export type ServeExtensionInstallType =
  | 'git'
  | 'local'
  | 'link'
  | 'github-release'
  | 'npm'
  | 'archive-url'
  | 'snapshot';

export type ServeExtensionOriginSource =
  | 'QwenCode'
  | 'Claude'
  | 'Gemini'
  | 'Qoder'
  | 'AgentPlugins';

export interface ServeExtensionCapabilities {
  mcpServerCount: number;
  skillCount: number;
  agentCount: number;
  hookCount: number;
  commandCount: number;
  contextFileCount: number;
  channelCount: number;
  hasSettings: boolean;
}

export type ServeExtensionUpdateState =
  | 'checking for updates'
  | 'updated, needs restart'
  | 'updated with warnings'
  | 'updating'
  | 'updated'
  | 'update available'
  | 'up to date'
  | 'error'
  | 'not updatable'
  | 'unknown';

export interface ServeExtensionDetails {
  mcpServers: string[];
  commands: string[];
  skills: string[];
  agents: string[];
  contextFiles: string[];
  settings: string[];
}

export interface ServeExtensionEntry {
  /** SHA-256 of the verified replacement ZIP. The original source identifies the installation. */
  archiveSha256?: string;
  kind: 'extension';
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  version: string;
  isActive: boolean;
  path: string;
  source?: string;
  installType?: ServeExtensionInstallType;
  originSource?: ServeExtensionOriginSource;
  ref?: string;
  autoUpdate?: boolean;
  credentialPersistence?: 'stored' | 'one_time';
  updateState?: ServeExtensionUpdateState;
  capabilities: ServeExtensionCapabilities;
  details?: ServeExtensionDetails;
}

export interface ServeWorkspaceExtensionsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  extensions: ServeExtensionEntry[];
  errors?: ServeStatusCell[];
}

export type ServeExtensionSummary = Omit<
  ServeExtensionEntry,
  'capabilities' | 'details'
>;

export type ServeWorkspaceExtensionSummaries = Omit<
  ServeWorkspaceExtensionsStatus,
  'extensions'
> & { extensions: ServeExtensionSummary[] };

export function createIdleWorkspaceExtensionsStatus(
  workspaceCwd: string,
): ServeWorkspaceExtensionsStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    extensions: [],
  };
}

export function createIdleWorkspaceHooksStatus(
  workspaceCwd: string,
): ServeWorkspaceHooksStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    disabled: false,
    hooks: [],
    events: IDLE_HOOK_EVENTS,
  };
}

export function createIdleWorkspaceMemoryStatus(
  workspaceCwd: string,
): ServeWorkspaceMemoryStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    files: [],
    totalBytes: 0,
    fileCount: 0,
    ruleCount: 0,
  };
}

export function createIdleWorkspaceAgentsStatus(
  workspaceCwd: string,
): ServeWorkspaceAgentsStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    agents: [],
  };
}

export function createIdleWorkspaceMcpStatus(
  workspaceCwd: string,
): ServeWorkspaceMcpStatus {
  // The budget feature: an idle workspace has zero live clients and no enforcement
  // pressure. `budgetMode` is `'off'` (regardless of how the operator
  // configured it) because no discovery has run, so no reservation
  // could have happened. `budgets` is an empty array, not absent —
  // the daemon DOES support the surface, the snapshot just has
  // nothing to report yet. Older daemons omitting the array entirely
  // are still spec-compliant; consumers default-coalesce to `[]`.
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    discoveryState: 'not_started',
    servers: [],
    clientCount: 0,
    budgetMode: 'off',
    budgets: [],
  };
}

export function createIdleWorkspaceSkillsStatus(
  workspaceCwd: string,
): ServeWorkspaceSkillsStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    skills: [],
  };
}

export function createIdleWorkspaceProvidersStatus(
  workspaceCwd: string,
): ServeWorkspaceProvidersStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    providers: [],
  };
}

/**
 * Idle envelope for `/workspace/env` when the bridge
 * has no `DaemonStatusProvider` injected (Mode A in-process consumers,
 * tests, embedded callers that don't need daemon-host cells). Single
 * construction site so future optional-field additions to
 * `ServeWorkspaceEnvStatus` only need updating in one place — the
 * production builder in `serve/src/env-snapshot.ts buildEnvStatusFromProcess`
 * and this helper would otherwise diverge silently (TS won't flag a
 * missing optional field).
 *
 * Note: `initialized: true` matches `buildEnvStatusFromProcess` —
 * the daemon answers env from `process.*` state without consulting
 * ACP, so even an "empty" envelope is initialized.
 */
export function createIdleEnvStatus(
  workspaceCwd: string,
  acpChannelLive: boolean,
): ServeWorkspaceEnvStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    acpChannelLive,
    cells: [],
  };
}

/**
 * Discriminant for diagnostic cells emitted by `/workspace/env`.
 * `env_var` cells are presence-only (the daemon never echoes secret values
 * even when redacted). The other kinds expose non-sensitive values like
 * runtime tag, platform, redacted proxy host, and sandbox profile name.
 */
export type ServeEnvKind =
  | 'runtime'
  | 'platform'
  | 'sandbox'
  | 'proxy'
  | 'env_var'
  | 'memory';

export interface ServeEnvCell extends ServeStatusCell {
  kind: ServeEnvKind;
  /** Stable identifier within the kind (e.g. env-var name, proxy var name). */
  name: string;
  present?: boolean;
  /** Non-sensitive value; ALWAYS omitted for kind='env_var'. */
  value?: string;
}

export interface ServeWorkspaceEnvStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  /** Always true — the daemon answers env without consulting ACP. */
  initialized: true;
  /** Whether an ACP channel is currently live; informational only. */
  acpChannelLive: boolean;
  cells: ServeEnvCell[];
  errors?: ServeStatusCell[];
}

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

export interface ServeWorkspacePreflightStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  /** Always true — daemon-level cells are populated regardless of ACP state. */
  initialized: true;
  acpChannelLive: boolean;
  cells: ServePreflightCell[];
  errors?: ServeStatusCell[];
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

/**
 * Idle ACP cells: emitted when the daemon has no live ACP child. The bridge
 * stitches these in alongside its daemon-level cells so `/workspace/preflight`
 * always returns a complete cell set without spawning a child.
 */
export function createIdleAcpPreflightCells(): ServePreflightCell[] {
  return ACP_PREFLIGHT_KINDS.map((kind) => ({
    kind,
    status: 'not_started' as const,
    locality: 'acp' as const,
    hint: 'spawn a session to populate',
  }));
}

const SKILL_PARSE_CODES: ReadonlySet<string> = new Set([
  'PARSE_ERROR',
  'INVALID_CONFIG',
  'INVALID_NAME',
]);

const SKILL_FILE_CODES: ReadonlySet<string> = new Set([
  'FILE_ERROR',
  'NOT_FOUND',
]);

const FS_MISSING_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
]);

// `ModelConfigError` subclasses live inside core's models module and are not
// re-exported on the public package surface. We classify them by the `name`
// field that each subclass sets via `this.name = new.target.name`.
const MODEL_CONFIG_ERROR_NAMES: ReadonlySet<string> = new Set([
  'StrictMissingCredentialsError',
  'StrictMissingModelIdError',
  'MissingApiKeyError',
  'MissingModelError',
  'MissingBaseUrlError',
  'MissingAnthropicBaseUrlEnvError',
]);

/**
 * Map a thrown domain error onto one of the closed `ServeErrorKind` literals
 * so diagnostic cells can render structured remediation. Recognition is
 * `instanceof`-based for bridge-owned errors; cross-package classes
 * (`SkillError`, `TrustGateError`, model-config) are matched by `.code` or
 * `.name` because bundle duplication can break `instanceof` symmetry.
 *
 * Returns `undefined` when no rule matches; callers should leave `errorKind`
 * unset rather than coercing an unrelated error into a misleading category.
 */
export function mapDomainErrorToErrorKind(
  err: unknown,
): ServeErrorKind | undefined {
  if (err instanceof SessionRestoreTimeoutError) return 'restore_timeout';
  if (err instanceof BridgeTimeoutError) return 'init_timeout';
  if (err instanceof BridgeChannelClosedError) return 'protocol_error';
  if (err instanceof MissingCliEntryError) return 'missing_binary';
  // `SkillError` is defined in `@qwen-code/qwen-code-core/skills`; same
  // cross-package bundling concern as `TrustGateError` below — when this
  // function is consumed from outside the monorepo (or under a bundler
  // that doesn't dedupe `file:` workspace deps), the `SkillError` class
  // identity at the throw site (cli's `SkillManager`) can diverge from
  // the one resolved here through acp-bridge's `@qwen-code/qwen-code-core`
  // dependency, silently making `instanceof` return `false` and
  // dropping the skill `errorKind` classification on diagnostic cells.
  // The `OR .name === 'SkillError'` branch keeps classification working
  // regardless of which copy of the class the value carries.

  if (
    err instanceof SkillError ||
    (err as Error | undefined)?.name === 'SkillError'
  ) {
    const code = (err as { code?: string }).code;
    if (code && SKILL_PARSE_CODES.has(code)) return 'parse_error';
    if (code && SKILL_FILE_CODES.has(code)) return 'missing_file';
    return undefined;
  }
  if (err instanceof SyntaxError) return 'parse_error';
  if (!(err instanceof Error)) return undefined;
  // `TrustGateError` is defined in `@qwen-code/qwen-code-core/config`; we
  // match by `.name` rather than `instanceof` because cross-package bundling
  // can produce duplicate class instances where `instanceof` returns false.
  if (err.name === 'TrustGateError') return 'auth_env_error';
  if (MODEL_CONFIG_ERROR_NAMES.has(err.name)) return 'auth_env_error';
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && FS_MISSING_CODES.has(code)) {
    return 'missing_file';
  }
  return undefined;
}
