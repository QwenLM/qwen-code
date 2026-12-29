/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookEventName } from '@qwen-code/qwen-code-core';
import { SkillError } from '@qwen-code/qwen-code-core/skills/types.js';
import {
  ACP_PREFLIGHT_KINDS,
  STATUS_SCHEMA_VERSION,
  type ServeErrorKind,
  type ServePreflightCell,
  type ServeStatusCell,
  type ServeWorkspaceToolsStatus,
  type SessionContextResult,
  type SessionSupportedCommandsResult,
} from '@qwen-code/acp-protocol/child/families/context-status.js';
import type {
  WorkspaceMcpResourcesResult,
  WorkspaceMcpResult,
  WorkspaceMcpToolsResult,
} from '@qwen-code/acp-protocol/child/families/mcp.js';
import type { WorkspaceProvidersResult } from '@qwen-code/acp-protocol/child/families/mode-model.js';
import type {
  ServeSessionAgentTaskStatus,
  ServeWorkflowActionInput,
} from '@qwen-code/acp-protocol/child/families/tasks.js';

export {
  ACP_PREFLIGHT_KINDS,
  SERVE_ERROR_KINDS,
  STATUS_SCHEMA_VERSION,
  type AcpPreflightKind,
  type ServeContextCategoryBreakdown,
  type ServeContextMemoryDetail,
  type ServeContextSkillDetail,
  type ServeContextToolDetail,
  type ServeErrorKind,
  type ServeLspServerStatus,
  type ServePreflightCell,
  type ServePreflightKind,
  type ServeSessionContextUsage,
  type ServeSessionContextUsageStatus,
  type ServeSessionLspStatus,
  type ServeSessionStatsModelMetrics,
  type ServeSessionStatsSkillByName,
  type ServeSessionStatsSource,
  type ServeSessionStatsStatus,
  type ServeSessionStatsToolByName,
  type ServeStatus,
  type ServeStatusCell,
  type ServeWorkspaceToolStatus,
  type ServeWorkspaceToolsStatus,
} from '@qwen-code/acp-protocol/child/families/context-status.js';
export type {
  ServeMcpBudgetMode,
  ServeMcpBudgetStatusCell,
  ServeMcpDiscoveryState,
  ServeMcpServerRuntimeStatus,
  ServeMcpTransport,
  ServeMcpTransportState,
  ServeWorkspaceMcpResourceStatus,
  ServeWorkspaceMcpServerStatus,
  ServeWorkspaceMcpToolStatus,
} from '@qwen-code/acp-protocol/child/families/mcp.js';
export type {
  ServeWorkspaceProviderCurrent,
  ServeWorkspaceProviderModel,
  ServeWorkspaceProviderStatus,
  SessionModelUsage,
} from '@qwen-code/acp-protocol/child/families/mode-model.js';
export type {
  ServeSavedWorkflowMeta,
  ServeSessionAgentTaskStatus,
  ServeSessionMonitorRecentEvent,
  ServeSessionMonitorTaskStatus,
  ServeSessionProcessTaskLifecycleStatus,
  ServeSessionSavedWorkflowDetail,
  ServeSessionSavedWorkflowStatus,
  ServeSessionScheduledTaskStatus,
  ServeSessionShellChildProcess,
  ServeSessionShellTaskRuntime,
  ServeSessionShellTaskStatus,
  ServeSessionTaskLifecycleStatus,
  ServeSessionTaskRuntimeStatus,
  ServeSessionTaskStatus,
  ServeSessionTasksStatus,
  ServeSessionWorkflowTaskStatus,
  ServeWorkflowActionInput,
  ServeWorkflowApprovalStatusEntry,
  ServeWorkflowCallTrace,
  ServeWorkflowDispatchStatus,
  ServeWorkflowDispatchStatusEntry,
  ServeWorkflowEvent,
  ServeWorkflowPhaseVisit,
  ServeWorkflowPlannedPhase,
  ServeWorkflowSizeWarning,
} from '@qwen-code/acp-protocol/child/families/tasks.js';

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

export {
  PREPARE_SHUTDOWN_EXT_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  SKIP_RETRY_DELAY_EXT_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
export { MOD_ROWS_CLIENT_CAPABILITY } from '@qwen-code/acp-protocol/child/meta-keys.js';

export {
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  parseModelRouteHealthNotification,
} from './session/model-route-health-notification.js';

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

export interface ServeWorkspaceMcpStatus extends WorkspaceMcpResult {
  runtimeEpoch?: number;
  source?: 'live' | 'cache';
}

export interface ServeWorkspaceMcpToolsStatus extends WorkspaceMcpToolsResult {
  runtimeEpoch?: number;
}

export interface ServeWorkspaceMcpResourcesStatus
  extends WorkspaceMcpResourcesResult {
  runtimeEpoch?: number;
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

export interface ServeWorkspaceProvidersStatus
  extends WorkspaceProvidersResult {
  acpChannelLive?: boolean;
  newSessionPolicy?: ServeWorkspaceNewSessionPolicyPreview;
  approvalMode?: string;
}

export interface ServeSessionContextStatus extends SessionContextResult {
  /** Bridge-owned live workspace and catalog snapshot, not the agent's target directory. */
  modelSwitchGuard?: { workspaceCwd: string; token: string };
  /** True when the live ACP engine does not implement this status method (`-32601`). */
  unavailable?: true;
}

export interface ServeSessionSupportedCommandsStatus
  extends SessionSupportedCommandsResult {
  /** True when the live ACP engine does not implement this status method (`-32601`). */
  unavailable?: true;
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

export interface ServeSessionAgentsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  now: number;
  tasks: ServeSessionAgentTaskStatus[];
}

export type * from './session-team-status.js';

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

export function createIdleWorkspaceMcpToolsStatus(
  workspaceCwd: string,
  serverName: string,
  options?: { hint?: string; runtimeEpoch?: number },
): ServeWorkspaceMcpToolsStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    serverName,
    initialized: false,
    ...(options?.runtimeEpoch !== undefined
      ? { runtimeEpoch: options.runtimeEpoch }
      : {}),
    acpChannelLive: false,
    tools: [],
    errors: [
      {
        kind: 'mcp_tools',
        status: 'not_started',
        ...(options?.hint ? { hint: options.hint } : {}),
      },
    ],
  };
}

export function createIdleWorkspaceMcpResourcesStatus(
  workspaceCwd: string,
  serverName: string,
  options?: { hint?: string; runtimeEpoch?: number },
): ServeWorkspaceMcpResourcesStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    serverName,
    initialized: false,
    ...(options?.runtimeEpoch !== undefined
      ? { runtimeEpoch: options.runtimeEpoch }
      : {}),
    acpChannelLive: false,
    resources: [],
    errors: [
      {
        kind: 'mcp_resources',
        status: 'not_started',
        ...(options?.hint ? { hint: options.hint } : {}),
      },
    ],
  };
}

export function createIdleWorkspaceToolsStatus(
  workspaceCwd: string,
  acpChannelLive = true,
): ServeWorkspaceToolsStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    acpChannelLive,
    tools: [],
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
