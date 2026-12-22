/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Type definitions for the DaemonWorkspaceService layer.
 *
 * The facade exposes workspace-scoped status queries plus the
 * tool-toggle / init / MCP-restart mutations. Each method takes a
 * `WorkspaceRequestContext` as its first parameter so audit,
 * client-identity, and route metadata flow naturally without threading
 * individual fields.
 */

import type {
  ServeWorkspaceMcpStatus,
  ServeWorkspaceSkillsStatus,
  ServeWorkspaceSkillsRefreshResult,
  ServeWorkspaceProvidersStatus,
  ServeWorkspaceExtensionsStatus,
  ServeWorkspaceHooksStatus,
  ServeWorkspaceEnvStatus,
  ServeWorkspacePreflightStatus,
  DaemonStatusProvider,
} from '@qwen-code/acp-bridge';
import type { SkillToggleBlock } from '@qwen-code/serve/support/config/skill-settings.js';
import type { WorkspaceTrustStatus } from '@qwen-code/settings/config/trustedFolders.js';
import type {
  PermissionRuleType,
  PermissionSettingsScope,
  QwenPermissionSettings,
} from '@qwen-code/serve/support/config/permission-settings.js';
import type {
  SettingScope,
  EnvReloadResult,
  LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import type { WorkspaceVoiceStatus } from '@qwen-code/serve/support/services/voice-service.js';
import type { VoiceMode } from '@qwen-code/serve/support/services/voice-settings.js';
import type { WorkspaceProvidersStatusProvider } from '../workspace-providers-status.js';
import type { WorkspaceSkillsStatusProvider } from '../workspace-skills-status.js';
import type { ServeModelProviderRuntimeSyncResult } from '../types.js';
import type {
  WorkspaceSkillInstallOptions,
  WorkspaceSkillInstallRequest,
  WorkspaceSkillMutationResult,
  WorkspaceSkillScope,
} from '../workspace-skill-management.js';

export type {
  WorkspaceSkillInstallOptions,
  WorkspaceSkillInstallRequest,
  WorkspaceSkillMutationResult,
  WorkspaceSkillScope,
} from '../workspace-skill-management.js';

// ---------------------------------------------------------------------------
// WorkspaceRequestContext
// ---------------------------------------------------------------------------

/**
 * Per-request context threaded to all facade methods. Carries optional
 * fields the workspace layer needs for audit correlation and
 * client-identity gating.
 *
 * `originatorClientId` is optional because status reads work without a
 * registered client (e.g. stateless GET routes that don't carry the
 * header). `sessionId` is optional for audit correlation on
 * workspace-scoped routes that have no session context.
 */
export interface WorkspaceRequestContext {
  /** Daemon-stamped client identity (from X-Qwen-Client-Id header). */
  originatorClientId?: string;
  /** ACP session id for cross-correlating audit + session events. */
  sessionId?: string;
  /** Route name like 'GET /workspace/mcp' for audit. */
  route: string;
  /** Absolute path to the workspace root — trust boundary. */
  workspaceCwd: string;
}

// ---------------------------------------------------------------------------
// DaemonWorkspaceService (facade)
// ---------------------------------------------------------------------------

/**
 * Callback shape for querying workspace status from the ACP child.
 * Used by the facade to delegate child-dependent status queries
 * without taking a direct reference to the bridge (avoiding circular
 * dependency).
 */
export type QueryWorkspaceStatusFn = <T>(
  method: string,
  idle: () => T,
  params?: Record<string, unknown>,
) => Promise<T>;

/**
 * Callback shape for invoking workspace-level mutation commands
 * through the ACP child. Analogous to `QueryWorkspaceStatusFn` but
 * for state-changing operations (e.g. restart MCP server, toggle tool).
 */
export type InvokeWorkspaceCommandFn = <T>(
  method: string,
  params?: Record<string, unknown>,
  opts?: { timeoutMs?: number },
) => Promise<T>;

export type RefreshExtensionsForAllSessionsFn = (
  sessionIds?: readonly string[],
) => Promise<{
  refreshed: number;
  failed: number;
}>;

/**
 * The unified facade for workspace-scoped daemon operations. Routes
 * delegate here instead of reaching into the bridge for workspace
 * concerns.
 */
export interface DaemonWorkspaceService {
  // -- Workspace status (delegated to ACP child via callbacks) --

  /** MCP server status for the bound workspace. */
  getWorkspaceMcpStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceMcpStatus>;

  /** Skill status for the bound workspace. */
  getWorkspaceSkillsStatus(
    ctx: WorkspaceRequestContext,
    /**
     * Await a new observation, bypassing the warm snapshot path and read
     * throttling. A retained observation may still answer if both fresh
     * sources fail.
     */
    opts?: { requireFresh?: boolean },
  ): Promise<ServeWorkspaceSkillsStatus>;

  /** Live runtime Skills catalog without daemon-local fallback. */
  getWorkspaceSkillsRuntimeStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceSkillsStatus>;

  /** Daemon-local Skills inventory without starting or querying ACP. */
  getWorkspaceSkillsConfigStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceSkillsStatus>;

  /** Model-provider status for the bound workspace. */
  getWorkspaceProvidersStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceProvidersStatus>;

  /** Environment snapshot for the bound workspace. */
  getWorkspaceEnvStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceEnvStatus>;

  /** Preflight diagnostics for the bound workspace. */
  getWorkspacePreflightStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspacePreflightStatus>;

  /** Hook configuration status for the bound workspace. */
  getWorkspaceHooksStatus(
    ctx: WorkspaceRequestContext,
    options?: {
      includeHealth?: boolean;
      environment?: Readonly<NodeJS.ProcessEnv>;
    },
  ): Promise<ServeWorkspaceHooksStatus>;

  /**
   * Record the user's decision on the workspace's pending project hooks.
   * Daemon-local: works without a live ACP child (the decision is needed on
   * a cold, possibly untrusted workspace), writes the same hash-bound
   * record the TUI dialog writes, and never grants folder trust.
   *
   * `expectedHash` is the hash the approving client rendered; when present
   * the decision binds to that exact block and a block that changed since
   * the render stays pending instead of being persisted unseen.
   */
  approveProjectHooks(
    ctx: WorkspaceRequestContext,
    decision: 'approve' | 'reject',
    expectedHash?: string,
  ): Promise<{ decision: 'approve' | 'reject'; reloaded: boolean }>;

  /** Installed extension status for the bound workspace. */
  getWorkspaceExtensionsStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceExtensionsStatus>;

  /** Trust status for the bound workspace. */
  getWorkspaceTrustStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<WorkspaceTrustStatus>;

  /** Permission settings for the bound workspace. */
  getWorkspacePermissionsStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<QwenPermissionSettings>;

  /** Start the ACP child/channel without creating a user-visible session. */
  preheatAcpChild(
    ctx: WorkspaceRequestContext,
    opts?: { timeoutMs?: number },
  ): Promise<WorkspaceAcpPreheatResult>;

  /** Current ACP child/channel liveness for the bound workspace. */
  getWorkspaceAcpStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<WorkspaceAcpStatusResult>;

  /** Voice settings and selectable transcription models for the workspace. */
  getWorkspaceVoiceStatus(
    ctx: WorkspaceRequestContext,
    opts?: { includeModels?: boolean },
  ): Promise<WorkspaceVoiceStatus>;

  // -- Workspace mutations --

  /** Request that the local operator change workspace trust. */
  requestWorkspaceTrustChange(
    ctx: WorkspaceRequestContext,
    request: WorkspaceTrustChangeRequest,
  ): Promise<WorkspaceTrustChangeResult>;

  /**
   * Record the bound workspace as trusted in the local trusted-folders file.
   *
   * `requestWorkspaceTrustChange` only publishes an operator prompt; this
   * writes the decision. The path is always the bound workspace, never
   * caller-supplied, and the route reaching it sits behind the strict
   * mutation gate, so the caller already holds operator authority.
   */
  grantWorkspaceTrust(
    ctx: WorkspaceRequestContext,
  ): Promise<WorkspaceTrustStatus>;

  /** Replace one permission rule list. */
  setWorkspacePermissionRules(
    ctx: WorkspaceRequestContext,
    request: WorkspacePermissionRulesUpdate,
  ): Promise<QwenPermissionSettings>;

  /** Persist workspace voice settings. */
  setWorkspaceVoiceSettings(
    ctx: WorkspaceRequestContext,
    request: WorkspaceVoiceSettingsUpdate,
  ): Promise<WorkspaceVoiceStatus>;

  /** Toggle a tool enabled/disabled in workspace settings. */
  setWorkspaceToolEnabled(
    ctx: WorkspaceRequestContext,
    toolName: string,
    enabled: boolean,
  ): Promise<{ toolName: string; enabled: boolean }>;

  /** Toggle a skill in the workspace skill settings. */
  setWorkspaceSkillEnabled(
    ctx: WorkspaceRequestContext,
    skillName: string,
    enabled: boolean,
    opts?: { refreshRuntime?: boolean },
  ): Promise<WorkspaceSkillToggleResult>;

  /** Toggle multiple skills with one settings write and one session refresh. */
  setWorkspaceSkillsEnabled(
    ctx: WorkspaceRequestContext,
    skillNames: readonly string[],
    enabled: boolean,
  ): Promise<WorkspaceSkillBatchToggleResult>;

  /** Install a project- or user-level Skill from a bounded package. */
  installWorkspaceSkill(
    ctx: WorkspaceRequestContext,
    request: WorkspaceSkillInstallRequest,
    opts?: WorkspaceSkillInstallOptions & { refreshRuntime?: boolean },
  ): Promise<WorkspaceSkillMutationResult>;

  /** Delete a managed project- or user-level Skill. */
  deleteWorkspaceSkill(
    ctx: WorkspaceRequestContext,
    skillName: string,
    scope: WorkspaceSkillScope,
    opts?: { refreshRuntime?: boolean },
  ): Promise<WorkspaceSkillMutationResult>;

  /** Scaffold (init) a QWEN.md file in the workspace. */
  initWorkspace(
    ctx: WorkspaceRequestContext,
    opts: { force?: boolean },
  ): Promise<{ path: string; action: 'created' | 'overwrote' | 'noop' }>;

  /** Restart a configured MCP server. */
  restartMcpServer(
    ctx: WorkspaceRequestContext,
    serverName: string,
    opts?: { entryIndex?: number },
  ): Promise<RestartMcpServerResult>;

  /** Reload all settings (env + model + permissions + tools + memory). */
  reload(ctx: WorkspaceRequestContext): Promise<ReloadResponse>;

  /** Reload only the runtime model-provider registry and spawn environment. */
  reloadModelProviders(
    ctx: WorkspaceRequestContext,
    options?: { subscriptionSignedOut?: boolean; refreshModels?: boolean },
  ): Promise<ServeModelProviderRuntimeSyncResult>;

  /** Drop cached skill status so extension skill changes are re-enumerated. */
  invalidateWorkspaceSkillsStatus(): void;

  refreshWorkspaceSkills(
    ctx: WorkspaceRequestContext,
    sessionIds?: readonly string[],
  ): Promise<ServeWorkspaceSkillsRefreshResult>;

  /** Refresh selected sessions, or all active sessions when omitted. */
  refreshExtensionsForAllSessions(sessionIds?: readonly string[]): Promise<{
    refreshed: number;
    failed: number;
  }>;
}

// -- Result types for workspace mutations --

export type { EnvReloadResult };

export interface ReloadResponse {
  env: EnvReloadResult;
  changedKeys: string[];
  sessionsRefreshed?: string[];
  sessionsSkipped?: string[];
  childReloaded: boolean;
  childError?: string;
  runtimeEnvironmentApplied?: boolean;
}

export interface WorkspaceAcpPreheatResult {
  ready: boolean;
  channelLive: boolean;
  durationMs: number;
  reason?: 'timeout' | 'error';
  error?: string;
}

export interface WorkspaceAcpStatusResult {
  channelLive: boolean;
}

export type WorkspaceTrustDesiredState = 'trusted' | 'untrusted';

export interface WorkspaceTrustChangeRequest {
  desiredState: WorkspaceTrustDesiredState;
  reason?: string;
}

export interface WorkspaceTrustChangeResult {
  accepted: boolean;
  desiredState: WorkspaceTrustDesiredState;
  requiresOperatorAction: true;
}

export interface WorkspaceSettingsWrite {
  scope: SettingScope;
  key: string;
  value: unknown;
}

export type WorkspaceSettingsWrites =
  | WorkspaceSettingsWrite[]
  | ((settings: LoadedSettings) => WorkspaceSettingsWrite[]);

export class WorkspaceSettingsPartialPersistError extends Error {
  readonly committedWrites: WorkspaceSettingsWrite[];
  override readonly cause: unknown;

  constructor(
    message: string,
    committedWrites: WorkspaceSettingsWrite[],
    cause: unknown,
  ) {
    super(message);
    this.name = 'WorkspaceSettingsPartialPersistError';
    this.committedWrites = committedWrites;
    this.cause = cause;
  }
}

export interface WorkspacePermissionRulesUpdate {
  scope: PermissionSettingsScope;
  ruleType: PermissionRuleType;
  rules: string[];
}

export class WorkspacePermissionRulesSessionRequiredError extends Error {
  constructor() {
    super(
      'setWorkspacePermissionRules requires a live ACP session to update active permission rules',
    );
    this.name = 'WorkspacePermissionRulesSessionRequiredError';
  }
}

/**
 * A trust grant wrote its rule but the decision did not change: an
 * equal-depth DO_NOT_TRUST rule under an alias spelling of the same
 * directory, a settings error, or an IDE distrust of the daemon's own cwd
 * wins over the new entry. The write is durably recorded; the failure is
 * about the grant not taking effect, not about persistence.
 */
export class WorkspaceTrustGrantIneffectiveError extends Error {
  constructor(state: string, source: string) {
    super(
      `Workspace trust grant did not take effect (state: ${state}, source: ${source}). ` +
        'Check the workspace trust status and trust policy before retrying.',
    );
    this.name = 'WorkspaceTrustGrantIneffectiveError';
  }
}

export class WorkspaceProjectHooksNotPendingError extends Error {
  constructor() {
    super('No project hooks await approval in this workspace.');
    this.name = 'WorkspaceProjectHooksNotPendingError';
  }
}

/**
 * The decision named the hash of a block that no longer matches the
 * workspace file: the hooks changed since the client rendered them, so the
 * decision must not be persisted against a block the user never saw. The
 * client re-renders and asks again.
 */
export class WorkspaceProjectHooksChangedError extends Error {
  constructor() {
    super(
      'The project hooks changed since they were shown for review; ' +
        'review the current block and decide again.',
    );
    this.name = 'WorkspaceProjectHooksChangedError';
  }
}

export interface WorkspaceVoiceSettingsUpdate {
  enabled?: boolean;
  mode?: VoiceMode;
  language?: string;
  voiceModel?: string;
}

export type WorkspaceSkillToggleActivation =
  | 'applied'
  | 'deferred'
  | 'reconciling'
  | 'partial';

export interface WorkspaceSkillToggleResult {
  skillName: string;
  enabled: boolean;
  changed: boolean;
  /**
   * The settings entry that forbids the toggle from taking effect, when the
   * write was refused for one. A client that flips its row optimistically
   * must read this or it shows an enable the config still denies.
   */
  block?: SkillToggleBlock;
  activation: WorkspaceSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
}

export type WorkspaceSkillToggleErrorCode = 'skill_not_found';

export interface WorkspaceSkillToggleError {
  skillName: string;
  code: WorkspaceSkillToggleErrorCode;
  error: string;
}

export interface WorkspaceSkillBatchToggleItem {
  skillName: string;
  enabled: boolean;
  changed: boolean;
}

export interface WorkspaceSkillBatchToggleResult {
  enabled: boolean;
  activation: WorkspaceSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
  results: WorkspaceSkillBatchToggleItem[];
  errors: WorkspaceSkillToggleError[];
}

export interface PersistDisabledSkillResult {
  changed: boolean;
  disabled: string[];
  /** Set with `changed: false` when a standing entry refused the write. */
  block?: SkillToggleBlock;
  settingsChanges?: Array<{
    key: 'skills.disabled' | 'skills.enabled';
    value: string[] | undefined;
  }>;
}

export interface PersistDisabledSkillsBatchOutcome {
  skillName: string;
  changed: boolean;
}

export interface PersistDisabledSkillsBatchResult {
  outcomes: PersistDisabledSkillsBatchOutcome[];
  settingsChanges: Array<{
    key: 'skills.disabled' | 'skills.enabled';
    value: string[] | undefined;
  }>;
}

export interface PersistUserSkillsActivationResult {
  outcomes: PersistDisabledSkillsBatchOutcome[];
  settingsChanges: Array<{
    key: 'skills.disabled' | 'skills.defaultDisabled' | 'skills.enabled';
    value: string[] | undefined;
  }>;
}

export class WorkspaceSkillNotFoundError extends Error {
  constructor(readonly skillName: string) {
    super(`Skill not found: ${skillName}`);
    this.name = 'WorkspaceSkillNotFoundError';
  }
}

export function mapWorkspaceSkillToggleError(
  error: unknown,
): WorkspaceSkillToggleError | undefined {
  if (error instanceof WorkspaceSkillNotFoundError) {
    return {
      skillName: error.skillName,
      code: 'skill_not_found',
      error: error.message,
    };
  }
  return undefined;
}

/** Discriminated union for MCP server restart outcomes. */
export type RestartMcpServerResult =
  | { serverName: string; restarted: true; durationMs: number }
  | {
      serverName: string;
      restarted: false;
      skipped: true;
      reason:
        | 'in_flight'
        | 'disabled'
        | 'budget_would_exceed'
        | 'authentication_required';
    }
  | {
      serverName: string;
      entries: Array<{
        entryIndex: number;
        restarted: boolean;
        durationMs?: number;
        reason?: string;
      }>;
    };

// ---------------------------------------------------------------------------
// DaemonWorkspaceServiceDeps
// ---------------------------------------------------------------------------

/**
 * Construction-time dependencies for `DaemonWorkspaceService`.
 *
 * Uses callback functions for bridge interactions (not the bridge type
 * directly) to avoid circular dependencies between the workspace
 * service and the bridge.
 */
export interface DaemonWorkspaceServiceDeps {
  /** Canonical absolute path of the bound workspace. */
  boundWorkspace: string;

  /** Trust captured by this immutable workspace runtime generation. */
  isWorkspaceTrusted: () => boolean;

  /** Rejects work after this runtime generation starts draining. */
  assertGenerationOpen?: () => void;

  /** Context filename (e.g. 'QWEN.md') from workspace settings. */
  contextFilename: string;

  /**
   * Daemon-host status provider for env + preflight cells.
   * When present, `getWorkspaceEnvStatus` returns daemon-local process state
   * without querying ACP. When absent, falls back to idle placeholders.
   */
  statusProvider?: DaemonStatusProvider;

  /**
   * Daemon-local provider catalog/default-model snapshot. When present,
   * `/workspace/providers` is answered from fresh workspace settings/env
   * instead of querying the ACP child.
   */
  workspaceProvidersStatusProvider?: WorkspaceProvidersStatusProvider;
  workspaceModelPreferences?: boolean;

  /**
   * Daemon-local skill enumeration. Used as a fallback for
   * `/workspace/skills` when the ACP child cannot answer (e.g. before the
   * first prompt on a cold daemon whose preheat has not yet — or cannot —
   * bring the child up), so skill-backed slash commands autocomplete without
   * waiting on the child. The live child stays authoritative when present.
   */
  workspaceSkillsStatusProvider?: WorkspaceSkillsStatusProvider;

  /**
   * Returns whether the workspace-control ACP channel (Legacy on a paired
   * Bridge) is currently live. Used for preheat results, post-mutation
   * refreshes and the `acpChannelLive` fields without an ACP round-trip.
   */
  isChannelLive?: () => boolean;

  /** Persist tool enable/disable to workspace settings file. */
  persistDisabledTools: (
    workspace: string,
    toolName: string,
    enabled: boolean,
    assertGenerationOpen?: () => void,
  ) => Promise<void>;

  /** Persist a skill enable/disable change to workspace settings. */
  persistDisabledSkills: (
    workspace: string,
    skillName: string,
    enabled: boolean,
    assertGenerationOpen?: () => void,
  ) => Promise<PersistDisabledSkillResult>;

  /** Persist multiple skill changes under one settings lock. */
  persistDisabledSkillsBatch: (
    workspace: string,
    skillNames: readonly string[],
    enabled: boolean,
    assertGenerationOpen?: () => void,
  ) => Promise<PersistDisabledSkillsBatchResult>;

  persistSetting?: (
    workspace: string,
    scope: SettingScope,
    key: string,
    value: unknown,
    assertGenerationOpen?: () => void,
    options?: { throwOnWriteFailure?: boolean },
  ) => Promise<void | LoadedSettings>;

  persistSettings?: (
    workspace: string,
    writes: WorkspaceSettingsWrites,
    assertGenerationOpen?: () => void,
  ) => Promise<void>;

  /** Monotonic invalidation version bumped on daemon-wide settings/trust changes. */
  getVoiceCacheVersion?: () => number;

  /** Runtime-local environment used by workspace Voice operations. */
  voiceEnv?: Readonly<Record<string, string | undefined>>;

  /** Runtime-local environment used to authenticate GitHub Skill installs. */
  skillInstallEnv?: Readonly<Record<string, string | undefined>>;

  /** Force Voice settings writes into this scope for workspace-qualified ACP. */
  voiceSettingsScope?: SettingScope;

  /** Reload daemon-side process.env from .env / settings.env. */
  reloadDaemonEnv?: (
    workspace: string,
    assertGenerationOpen?: () => void,
  ) => Promise<
    EnvReloadResult & {
      runtimeEnvironmentApplied?: boolean;
    }
  >;

  /** Refresh the runtime-local spawn environment for provider mutations. */
  reloadModelProvidersDaemonEnv?: (
    workspace: string,
    assertGenerationOpen?: () => void,
  ) => Promise<
    EnvReloadResult & {
      runtimeEnvironmentApplied?: boolean;
    }
  >;

  /** Eagerly start the ACP child/channel without creating a session. */
  preheatAcpChild?: () => Promise<void>;

  /**
   * Query workspace status from the ACP child. The bridge owns the
   * child lifecycle; this callback abstracts that dependency.
   */
  queryWorkspaceStatus: QueryWorkspaceStatusFn;

  /**
   * Invoke a workspace-level mutation command through the ACP child.
   * For commands like tool-toggle, MCP restart, init-workspace.
   */
  invokeWorkspaceCommand: InvokeWorkspaceCommandFn;

  /**
   * Broadcast an extension refresh to every live session. This must not
   * delegate to `invokeWorkspaceCommand`, which targets only one live channel.
   */
  refreshExtensionsForAllSessions?: RefreshExtensionsForAllSessionsFn;

  /**
   * Publish a workspace-wide event to all sessions' SSE buses.
   * Used after mutations that affect all connected clients.
   */
  publishWorkspaceEvent: (event: {
    type: string;
    data: unknown;
    originatorClientId?: string;
  }) => void;
}
