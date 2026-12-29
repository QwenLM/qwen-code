/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon React bindings owned by `@qwen-code/web-shell`.
 *
 * React bindings for the Qwen Code daemon process.
 * Provides context Providers, hooks, types, and constants
 * for building UIs that connect to and interact with the daemon.
 *
 * @example
 * ```tsx
 * import {
 *   DaemonSessionProvider,
 *   DaemonWorkspaceProvider,
 *   useConnection,
 *   useStreamingState,
 * } from '@qwen-code/web-shell';
 * ```
 */

// ── Providers ─────────────────────────────────────────────────────

/**
 * Wraps children with session-level daemon context.
 * Manages a single conversation session: transcript, streaming state,
 * prompt submission, and permission handling.
 */
export { DaemonSessionProvider } from './daemon/index.js';

/**
 * Default transcript block-count window applied by `DaemonSessionProvider`
 * when no `maxBlocks` prop is given. Exported so UI surfaces can reference
 * the provider default instead of hard-coding a copy that can drift.
 */
export { DEFAULT_MAX_BLOCKS as DAEMON_SESSION_DEFAULT_MAX_BLOCKS } from './daemon/session/index.js';

/**
 * Wraps children with workspace-level daemon context.
 * Provides access to cross-session resources: tools, skills, MCP servers,
 * memory, agents, and file system operations.
 */
export { DaemonWorkspaceProvider } from './daemon/index.js';

// ── Core Hooks ────────────────────────────────────────────────────

/** Send prompts, cancel requests, and submit permission responses. */
export { useDaemonActions as useActions } from './daemon/index.js';

/** Connection status, capabilities, and model info. */
export { useDaemonConnection as useConnection } from './daemon/index.js';

/** Current session metadata (id, model, approval mode). */
export { useDaemonSession as useSession } from './daemon/index.js';

/** Classified session notices for host-owned UI such as toast or banners. */
export { useDaemonSessionNotices as useSessionNotices } from './daemon/index.js';

export { useDaemonSessionOwnerGuard } from './daemon/index.js';

/** Streaming state: `'idle' | 'thinking' | 'responding'`. */
export { useDaemonStreamingState as useStreamingState } from './daemon/index.js';

// ── Permission Hooks ──────────────────────────────────────────────

/** All unresolved permission requests in the current transcript. */
export { useDaemonPendingPermissions as usePendingPermissions } from './daemon/index.js';

// ── Todo Hooks ────────────────────────────────────────────────────

/** The currently active (most relevant) todo list. */
export { useDaemonActiveTodoList as useActiveTodoList } from './daemon/index.js';

// ── Resource Hooks ────────────────────────────────────────────────

/** List and inspect configured agents. */
export { useDaemonAgents as useAgents } from './daemon/index.js';

/** Authentication state for the daemon connection. */
export { useDaemonAuth as useAuth } from './daemon/index.js';

/** Channel catalog, configuration, lifecycle, and pairing management. */
export { useDaemonChannels as useChannels } from './daemon/index.js';

/** A workspace's Channel event journal, polled while enabled. */
export { useDaemonChannelEvents as useChannelEvents } from './daemon/index.js';

/** Language diagnostics (errors, warnings) from the workspace. */
export { useDaemonDiagnostics as useDiagnostics } from './daemon/index.js';

/** Workspace file operations: glob, read, write, edit, stat, listDirectory. */
export { useDaemonFiles as useFiles } from './daemon/index.js';

/** Run glob queries against the workspace file system. */
export { useDaemonGlob as useGlob } from './daemon/index.js';

/** MCP server status, tools, and management operations. */
export { useDaemonMcp as useMcp } from './daemon/index.js';

/** Memory files (CLAUDE.md etc.) stored in the workspace. */
export { useDaemonMemory as useMemory } from './daemon/index.js';

/** Managed auto-memory entries: browse, read, open folder. */
export { useDaemonAutoMemory as useAutoMemory } from './daemon/index.js';

/** Generic SWR-style resource fetcher for daemon REST endpoints. */
export { useDaemonResource as useResource } from './daemon/index.js';

/**
 * List daemon sessions (workspace-level). Switch/new/release actions require
 * a nested `DaemonSessionProvider` — they are `undefined` without one.
 */
export { useDaemonSessions as useSessions } from './daemon/index.js';

/** Available slash-command skills. */
export { useDaemonSkills as useSkills } from './daemon/index.js';

/** Consolidated daemon status report (`GET /daemon/status`). */
export { useDaemonStatusReport as useStatusReport } from './daemon/index.js';
/** Options for `useStatusReport` (detail level + resource load flags). */
export type { DaemonStatusReportOptions as StatusReportOptions } from './daemon/index.js';

/** Aggregate token-usage dashboard (`GET /usage/dashboard`). */
export { useDaemonUsageDashboard as useUsageDashboard } from './daemon/index.js';
/** Options for `useUsageDashboard` (heatmap window + resource load flags). */
export type { DaemonUsageDashboardOptions as UsageDashboardOptions } from './daemon/index.js';
export type {
  DaemonUsageDashboardProgress as UsageDashboardProgress,
  DaemonUsageDashboardProgressStage as UsageDashboardProgressStage,
} from './daemon/index.js';

/** Registered tools and their configuration. */
export { useDaemonTools as useTools } from './daemon/index.js';

/** Workspace settings (read/write). */
export { useDaemonSettings as useSettings } from './daemon/index.js';
export { useDaemonProviders as useProviders } from './daemon/index.js';

// ── Workspace Hooks ───────────────────────────────────────────────

/** Workspace context value (file ops, directory listing). */
export { useDaemonWorkspace as useWorkspace } from './daemon/index.js';

/** Workspace-level actions (create session, switch model, etc.). */
export { useDaemonWorkspaceActions as useWorkspaceActions } from './daemon/index.js';

/** Like `useWorkspace()` but returns null when outside a WorkspaceProvider. */
export { useOptionalDaemonWorkspace as useOptionalWorkspace } from './daemon/index.js';

/** Workspace-level event signals (memory/agents/tools/settings/mcp/extensions version counters). */
export { useDaemonWorkspaceEventSignals as useWorkspaceEventSignals } from './daemon/index.js';

// ── Transcript Hooks (low-level) ──────────────────────────────────

/** Raw transcript blocks from the SSE stream. For custom message conversion. */
export { useDaemonTranscriptBlocks as useTranscriptBlocks } from './daemon/session/index.js';

/** Load older persisted transcript pages for the active session. */
export { useDaemonTranscriptHistory as useTranscriptHistory } from './daemon/session/index.js';

/** Full transcript state including block index and progress tracking. */
export { useDaemonTranscriptState as useTranscriptState } from './daemon/session/index.js';

/** Direct access to the transcript store (subscribe, getSnapshot). */
export { useDaemonTranscriptStore as useTranscriptStore } from './daemon/session/index.js';

/** Headless session-wide turn metadata and historical-page state. */
export { useDaemonTurnNavigationState as useTurnNavigationState } from './daemon/session/index.js';

/** Direct access to the session-wide turn navigation external store. */
export { useDaemonTurnNavigationStore as useTurnNavigationStore } from './daemon/session/index.js';

/** Low-level prompt lifecycle status (queued, streaming, idle). */
export { useDaemonPromptStatus as usePromptStatus } from './daemon/session/index.js';

/** Server-pushed prompt follow-up suggestions for daemon-backed UIs. */
export { useDaemonFollowupSuggestion } from './daemon/index.js';

/** Notifies when the daemon drains browser-queued messages into the running turn. */
export { useDaemonMidTurnInjected } from './daemon/index.js';

/** Notifies when the daemon's pending prompt queue changes (added/started/completed). */
export {
  getPendingPromptVersion,
  getPendingPromptEvents,
  consumePendingPromptEvents,
  subscribePendingPromptEvents,
  subscribePendingPromptVersion,
} from './daemon/index.js';

// ── Constants ─────────────────────────────────────────────────────

/** Ordered list of approval modes for cycling: `['auto', 'suggest', 'ask']`. */
export { DAEMON_APPROVAL_MODES } from './daemon/index.js';

/** HTTP statuses that mean the requested daemon session no longer exists. */
export { isMissingSessionHttpStatus } from './daemon/index.js';

/** Merge a live SSE retry status with its `/status` snapshot fallback. */
export { resolveSessionRetryStatus } from './daemon/index.js';

/** Canonical Agent (sub-agent) tool name + predicate for permission UIs. */
export { AGENT_TOOL_NAME, isAgentTool } from './constants/toolNames.js';

// ── Types: Connection & Session ───────────────────────────────────

export type {
  /** Full connection state: status, session id, models, context, capabilities. */
  DaemonConnectionState,
  DaemonConnectionRetryStatus,
  DaemonSessionRetryStatus,
  /** Connection lifecycle: `'idle' | 'connecting' | 'connected' | 'disconnected' | 'error'`. */
  DaemonConnectionStatus,
  /** Latest main-conversation token usage reported by the daemon. */
  DaemonTokenUsage,
  /** Model descriptor: id, display label, context window size. */
  DaemonModelInfo,
  /** Explicit workspace, standalone, or Live product session context. */
  DaemonProductSessionContext,
  /** Standalone working-directory and create-recovery state. */
  DaemonStandaloneConnectionState,
  /** Classified notice category for host-owned UI routing. */
  DaemonNoticeCategory,
  /** Fine-grained operation associated with a session notice. */
  DaemonNoticeOperation,
  /** Notice severity. */
  DaemonNoticeSeverity,
  /** Slash-command descriptor with name, description, and argument hint. */
  DaemonCommandInfo,
  /** All session-level actions: prompt, cancel, permission, model, session management. */
  DaemonSessionActions,
  /** Internal session context value (store + connection + actions). */
  DaemonSessionContextValue,
  /** Structured session notice emitted outside the transcript. */
  DaemonSessionNotice,
  /** Props accepted by `<DaemonSessionProvider>`. */
  DaemonSessionProviderProps,
  DaemonTranscriptHistory,
  DaemonProvisionalTurn,
  DaemonSelectedTurnState,
  DaemonTurnIndexPage,
  DaemonTurnLocation,
  DaemonTurnNavigationError,
  DaemonTurnNavigationSnapshot,
  DaemonTurnNavigationStore,
  HistoricalTranscriptPage,
  HistoricalTranscriptRange,
  TranscriptBoundary,
  /** Streaming lifecycle: `'idle' | 'waiting' | 'responding' | 'thinking'`. */
  DaemonStreamingState,
  /** Prompt submission status: `'idle' | 'waiting' | 'streaming'`. */
  DaemonPromptStatus,
  DaemonReasoningControls,
  DaemonWorkflowMode,
  DaemonWorkflowModeStatus,
  /** Hook return value for daemon follow-up suggestions. */
  UseDaemonFollowupSuggestionReturn,
  /** Image attachment (base64 data + MIME type) for prompt submission. */
  DaemonPromptImage,
  /** Text file attachment (name + text content) for prompt submission. */
  DaemonPromptFile,
  /** Permission approval level: `'plan' | 'default' | 'auto-edit' | 'auto' | 'yolo'`. */
  DaemonApprovalMode,
  DaemonAuthProviderBaseUrlOption,
  DaemonAuthProviderCatalog,
  DaemonAuthProviderDescriptor,
  DaemonAuthProviderInstallRequest,
  DaemonAuthProviderInstallResult,
  DaemonModelProviderRuntimeSyncResult,
  DaemonAuthProviderModel,
  DaemonContextCategoryBreakdown,
  DaemonContextMemoryDetail,
  DaemonContextSkillDetail,
  DaemonContextToolDetail,
  DaemonSessionContextUsage,
  DaemonSessionContextUsageStatus,
  DaemonSessionOwnerGuard,
  DaemonSessionOwnerSnapshot,
  /** Per-model API and token metrics within a stats response. */
  DaemonSessionStatsModelMetrics,
  /** Per-subagent token metrics within a stats response. */
  DaemonSessionStatsSource,
  /** Structured session statistics from `GET /session/:id/stats`. */
  DaemonSessionStatsStatus,
  /** Per-tool call count, success/fail, and duration within a stats response. */
  DaemonSessionStatsToolByName,
  /** Options for pending prompt queue actions scoped to a session. */
  PendingPromptActionOptions,
  /** Options for `sendPrompt()`: optimistic message, image attachments. */
  SendPromptOptions,
  /** Options for non-blocking `submitPrompt()`. */
  SubmitPromptOptions,
  /** Result of non-blocking `submitPrompt()`: the daemon-assigned promptId. */
  SubmitPromptResult,
} from './daemon/index.js';

// ── Types: Todos ─────────────────────────────────────────────────

export type {
  /** Single item in a todo list: id, content, status, priority. */
  DaemonTodoItem,
  /** Complete todo list: title, items, associated tool call block. */
  DaemonTodoList,
  /** Todo priority level: `'low' | 'medium' | 'high'`. */
  DaemonTodoPriority,
  /** Todo item status: `'pending' | 'in_progress' | 'completed'`. */
  DaemonTodoStatus,
} from './daemon/index.js';

// ── Types: Workspace ─────────────────────────────────────────────

export type {
  /** All workspace-level actions: MCP, tools, memory, agents, files, auth. */
  DaemonWorkspaceActions,
  DaemonChannelPairingActions,
  DaemonChannelsResource,
  DaemonChannelObservedContacts,
  /** Internal workspace context value (client + actions + status + error). */
  DaemonWorkspaceContextValue,
  /** Synchronous, `baseUrl`-scoped bootstrap capabilities snapshot. */
  DaemonInitialCapabilities,
  /** Props accepted by `<DaemonWorkspaceProvider>`. */
  DaemonWorkspaceProviderProps,
  /** Workspace connection lifecycle: `'idle' | 'connecting' | 'connected' | 'error'`. */
  DaemonWorkspaceStatus,
  /** Options for resource hooks: `{ autoLoad?, enabled? }`. */
  DaemonResourceOptions,
  /** Resource fetch result: `{ data, loading, error, reload() }`. */
  ResourceResult,
  /** Resource state snapshot: `{ data, loading, error }`. */
  ResourceState,
} from './daemon/index.js';

// ── Types: Filesystem & Glob ─────────────────────────────────────

export type {
  /** Single entry in a directory listing: name, kind, ignored status. */
  DaemonDirectoryEntry,
  /** Full directory listing: path, entries array, truncation flag. */
  DaemonDirectoryListing,
  /** File metadata: path, type, size, modification time. */
  DaemonFileStat,
  /** Options for glob queries: maxResults, includeIgnored, cwd. */
  DaemonGlobOptions,
  /** Glob match result containing matched file paths. */
  DaemonGlobResult,
  /** One session's active `/goal`, as listed workspace-wide by the daemon. */
  DaemonGoal,
  /** The `GET /goals` payload: the goals plus a count of unreachable sessions. */
  DaemonGoalList,
  /** One `/autofix-pr` watch of a workspace's clone, as `status` lists it. */
  DaemonAutofixPrWatch,
  /** Per-workspace outcome returned by `listAutofixPrWatchesBatch`. */
  DaemonAutofixPrWatchBatchEntry,
  /** The `GET /autofix-pr/watches` payload. */
  DaemonAutofixPrWatchList,
  /** One PR's engine-level watch diagnostics. */
  DaemonPrWatchDiagnosticEntry,
  /** The `GET /autofix-pr/watch-diagnostics` payload. */
  DaemonPrWatchDiagnosticsSnapshot,
  /** A durable scheduled task (cron) as returned by the daemon. */
  DaemonScheduledTask,
  /** Summary of a gated task's recent gate runs. */
  DaemonScheduledTaskGateStatus,
  /** One recorded fire in a scheduled task's run history. */
  DaemonScheduledTaskRun,
  /** Request body for creating a scheduled task. */
  DaemonCreateScheduledTaskRequest,
  /** Partial-update body for a scheduled task. */
  DaemonUpdateScheduledTaskRequest,
  /** Memory file scope: `'workspace' | 'global'`. */
  DaemonContextFileScope,
} from './daemon/index.js';

// ── Types: Sessions, Agents, Tools, MCP, Memory ──────────────────

export type {
  /** Session list entry: id, title, timestamps, client count, active prompt flag. */
  DaemonSessionSummary,
  /** Capabilities envelope returned by `GET /capabilities`. */
  DaemonCapabilities,
  /** Daemon status report envelope from `GET /daemon/status`. */
  DaemonStatusReport,
  /** Compact health envelope returned by `GET /daemon/status?detail=health`. */
  DaemonStatusHealthReport,
  /** Status report detail level: `'health' | 'summary' | 'full'`. */
  DaemonStatusReportDetail,
  /** Request options for `GET /daemon/status`. */
  DaemonStatusRequestOptions,
  /** One triage finding in the daemon status rollup. */
  DaemonStatusReportIssue,
  /** Overall daemon health rollup: `'ok' | 'warning' | 'error'`. */
  DaemonStatusReportLevel,
  /** Per-section workspace diagnostics in a `detail=full` report. */
  DaemonStatusReportSection,
  /** Per-session diagnostics row in a `detail=full` report. */
  DaemonStatusReportSession,
  /** One time-bucketed sample in the Daemon Status metrics series (charts). */
  DaemonMetricsSeriesBucket,
  /** One recent slow normalized HTTP route summary for overload diagnostics. */
  DaemonSlowRouteSummary,
  /** Compact worst-mount disk headroom summary on `runtime.diskSpace.headroom`. */
  DaemonDiskHeadroomSummary,
  /** Disk-space severity level reported by the daemon disk monitor. */
  DaemonDiskSpaceLevel,
  /** Per-filesystem disk-space reading reported on `runtime.diskSpace.mounts`. */
  DaemonDiskSpaceMountSnapshot,
  /** Cached daemon disk-space health snapshot on `runtime.diskSpace`. */
  DaemonDiskSpaceSnapshot,
  /** Cleanup category accepted by the daemon cleanup controller. */
  DaemonCleanupCategory,
  /** Per-category result within a cleanup report. */
  DaemonCleanupCategoryReport,
  /** Last automatic or manual cleanup result summary. */
  DaemonCleanupLastRunSummary,
  /** Trigger reason for a daemon cleanup pass. */
  DaemonCleanupReason,
  /** Full result of a daemon cleanup or dry-run pass. */
  DaemonCleanupReport,
  /** Request body for `POST /daemon/cleanup`. */
  DaemonCleanupRunRequest,
  /** Response body of `POST /daemon/cleanup`. */
  DaemonCleanupRunResponse,
  /** Cached daemon cleanup controller snapshot on `runtime.cleanup`. */
  DaemonCleanupSnapshot,
  /** Response body of `GET /daemon/cleanup`. */
  DaemonCleanupStatusResponse,
  /** Single parsed log entry returned by `GET /daemon/logs`. */
  DaemonLogEntry,
  /** Severity level of a parsed daemon log entry. */
  DaemonLogEntryLevel,
  /** Filterable daemon log level (`INFO` | `WARN` | `ERROR`). */
  DaemonLogLevelFilter,
  /** Query parameters for `GET /daemon/logs`. */
  DaemonLogsQuery,
  /** Bounded, redacted log tail response from `GET /daemon/logs`. */
  DaemonLogsResponse,
  /** Structured reason when the daemon log file cannot be served. */
  DaemonLogsUnavailableReason,
  /** Severity level reported by the daemon host/cgroup memory monitor. */
  DaemonHostMemoryLevel,
  /** Memory measurement scope (`cgroup`, `host`, or `daemon_tree`). */
  DaemonHostMemoryScope,
  /** Cached daemon host/cgroup memory snapshot on `runtime.hostMemory`. */
  DaemonHostMemorySnapshot,
  /** Underlying memory probe source (`cgroup_v2`, `cgroup_v1`, `meminfo`, `daemon_tree`). */
  DaemonHostMemorySource,
  /** Available-memory denominator source (`constrained` cgroup limit vs bare-metal `host`). */
  DaemonAvailableMemorySource,
  /** Daemon memory pressure severity (`normal`, `soft`, `hard`, `critical`). */
  DaemonMemoryPressureLevel,
  /** Which ratio side produced a pressure reading (`rss`, `heap`, or `unknown`). */
  DaemonMemoryPressureSource,
  /** Additive process-tree memory pressure snapshot on `runtime.memory.treePressure`. */
  DaemonTreeMemoryPressure,
  /** Usage-dashboard summary window: `today` | `week` (7D) | `month` (30D). */
  DaemonUsageRange,
  /** Aggregate token-usage dashboard payload (`GET /usage/dashboard`). */
  DaemonUsageDashboard,
  /** Flattened summary totals in the usage dashboard. */
  DaemonUsageDashboardTotals,
  /** One model's token share of the range. */
  DaemonUsageModelShare,
  /** One skill's invocation count over the range. */
  DaemonUsageSkillCall,
  /** One day's tokens + sessions for the daily charts. */
  DaemonUsageDailyPoint,
  /** One heatmap cell: tokens (intensity) + cache-read rate. */
  DaemonUsageHeatmapDay,
  /** Structured model failure category for usage error breakdown. */
  DaemonUsageFailureReason,
  /** One failure-reason bucket over the range. */
  DaemonUsageErrorReason,
  /** One day's failure count and failure rate. */
  DaemonUsageErrorDay,
  /** Per-model failure breakdown over the range. */
  DaemonUsageErrorModel,
  /** Aggregated model failure breakdown for the range. */
  DaemonUsageErrors,
  /** Severity status of a quota/rate-limit window. */
  DaemonUsageQuotaWindowStatus,
  /** Provenance of an observed quota/rate-limit window. */
  DaemonUsageQuotaWindowSource,
  /** Active observed rate-limit or quota window. */
  DaemonUsageQuotaWindow,
  /** Full agent detail including system prompt, tools, and run config. */
  DaemonWorkspaceAgentDetail,
  /** Agent list entry: name, description, level, model, builtin flag. */
  DaemonWorkspaceAgentSummary,
  DaemonWorkspaceGenerationEvent,
  /** MCP server status: name, transport, connection state, disabled reason. */
  DaemonWorkspaceMcpServerStatus,
  /** Single MCP tool: name, description, JSON schema, validity. */
  DaemonWorkspaceMcpToolStatus,
  /** All tools from a single MCP server. */
  DaemonWorkspaceMcpToolsStatus,
  /** Single MCP resource: uri, name, title, mime type, size, description. */
  DaemonWorkspaceMcpResourceStatus,
  /** All resources from a single MCP server. */
  DaemonWorkspaceMcpResourcesStatus,
  /** Memory file entry: path, scope, byte size. */
  DaemonWorkspaceMemoryFile,
  /** Managed auto-memory entry (one .md file in a memory directory). */
  DaemonAutoMemoryFile,
  /** Managed auto-memory listing: project + user roots, entries, totals. */
  DaemonWorkspaceAutoMemoryStatus,
  /** One auto-memory entry's read content (possibly truncated). */
  DaemonAutoMemoryFileContent,
  /** Skill status: name, description, level, model-invocable flag. */
  DaemonWorkspaceSkillStatus,
  /** Registered tool: name, displayName, description, enabled flag. */
  DaemonWorkspaceToolStatus,
  /** Individual setting descriptor returned by GET /workspace/settings. */
  DaemonSettingDescriptor,
  /** Full settings response including schema, values, and warnings. */
  DaemonWorkspaceSettingsStatus,
  /** Result of POST /workspace/settings. */
  DaemonSettingUpdateResult,
  /** Configured model providers returned by GET /workspace/providers. */
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceProviderStatus,
  DaemonWorkspaceProviderModel,
  DaemonChannelConfigFieldKind,
  DaemonChannelConfigFieldDescriptor,
  DaemonChannelConfigValueFieldDescriptor,
  DaemonChannelConfigPlainValueFieldDescriptor,
  DaemonChannelConfigEnumFieldDescriptor,
  DaemonChannelConfigNumberFieldDescriptor,
  DaemonChannelConfigObjectFieldDescriptor,
  DaemonChannelConfigNestedFieldDescriptor,
  DaemonChannelTypeDescriptor,
  DaemonChannelTypeCatalog,
  DaemonChannelRuntimeState,
  DaemonChannelSecretState,
  DaemonChannelInstanceSnapshot,
  DaemonChannelsSnapshot,
  DaemonChannelSecretUpdate,
  DaemonRevisionRequest,
  DaemonChannelUpsertRequest,
  DaemonChannelStartupRequest,
  DaemonChannelMutationResult,
  DaemonChannelPairingRequest,
  DaemonChannelPairingSubject,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelPairingApprovalRequest,
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  /** Request/result for DELETE /workspace/models. */
  DaemonModelDeleteRequest,
  DaemonModelDeleteResult,
} from './daemon/index.js';

// ── Types: SDK Transcript Blocks (low-level) ─────────────────────

export type {
  /** Shell output block: stdout/stderr text stream. */
  DaemonShellTranscriptBlock,
  /** Status/error/debug informational block. */
  DaemonStatusTranscriptBlock,
  /** User, assistant, or thought text block (may be streaming). */
  DaemonTextTranscriptBlock,
  /** Tool invocation block with preview, content, locations. */
  DaemonToolTranscriptBlock,
  /** Discriminated union of all transcript block types. */
  DaemonTranscriptBlock,
  /** Block kind tag: `'user' | 'assistant' | 'thought' | 'tool' | 'shell' | 'permission' | 'status' | 'error' | 'debug'`. */
  DaemonTranscriptBlockKind,
  /** Interactive question block (ask_user_question tool preview). */
  DaemonTranscriptQuestion,
  /** Single option within a transcript question. */
  DaemonTranscriptQuestionOption,
  /** Configuration for the transcript reducer: maxBlocks, initial timestamp. */
  DaemonTranscriptReducerOptions,
  /** Non-chat side state: current tool call, approval mode, progress, resync. */
  DaemonTranscriptSidechannelState,
  /** Full transcript snapshot: blocks array, indexes, active IDs, sidechannel. */
  DaemonTranscriptState,
  /** External store interface: getSnapshot, subscribe, dispatch, reset. */
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
