/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type { InputHistoryItem } from '../../utils/inputHistoryTypes.js';
import type {
  DaemonAgentMutationResult,
  DaemonAutofixPrWatch,
  DaemonAuthProviderId,
  DaemonAuthProviderCatalog,
  DaemonAuthProviderInstallRequest,
  DaemonAuthProviderInstallResult,
  DaemonAuthStatusSnapshot,
  DaemonSubscriptionActivation,
  DaemonCapabilities,
  DaemonSessionPrActivity,
  DaemonChannelDelivery,
  DaemonChannelEvent,
  DaemonChannelEventsQuery,
  DaemonChannelEventsSnapshot,
  DaemonChannelMutationResult,
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelQrLoginStartResult,
  DaemonChannelQrLoginView,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  DaemonChannelsSnapshot,
  DaemonChannelStartupRequest,
  DaemonChannelTypeCatalog,
  DaemonChannelUpsertRequest,
  DaemonClient,
  DaemonCreateAgentRequest,
  DaemonGitCloneJob,
  DaemonWorkspaceGenerationEvent,
  DaemonGeneratedAgentContent,
  DaemonDeviceFlowStartResult,
  DaemonDeviceFlowState,
  DaemonModelHealthResponse,
  DaemonScheduledTaskWebhookConfig,
  DaemonScheduledTaskWebhookDeliveriesResponse,
  DaemonScheduledTaskWebhookSummary,
  DaemonScheduledTaskWebhookUpsertRequest,
  ExtensionMutationResponse,
  ExtensionInteractionResponse,
  ExtensionInteractionResponseResult,
  ExtensionOperationStatus,
  ExtensionActiveOperations,
  ExtensionRefreshResponse,
  ExtensionScopeRequest,
  ExtensionInstallRequest,
  ExtensionArchiveInstallRequest,
  ExtensionInstallResponse,
  ExtensionUpdateCheckResponse,
  GoalControlRequest,
  GoalSnapshotV2,
  GoalStateResponse,
  DaemonInitWorkspaceResult,
  DaemonMcpRestartResult,
  DaemonMcpManageAction,
  DaemonMcpManageResult,
  DaemonRuntimeMcpAddRequest,
  DaemonRuntimeMcpAddResult,
  DaemonRuntimeMcpRemoveResult,
  DaemonUpdateAgentRequest,
  DaemonWorkspaceAgentDetail,
  DaemonWorkspaceAgentsStatus,
  DaemonWorkspaceAcpPreheatResult,
  DaemonWorkspaceEnvStatus,
  DaemonWorkspaceExtensionsStatus,
  DaemonWorkspaceExtensionSummaries,
  DaemonExtensionEntry,
  DaemonWorkspaceFile,
  DaemonWorkspaceFileBytes,
  DaemonWorkspaceFileEditRequest,
  DaemonWorkspaceFileEditResult,
  DaemonWorkspaceFileWriteRequest,
  DaemonWorkspaceFileWriteResult,
  DaemonWorkspaceMcpStatus,
  DaemonWorkspaceDirectories,
  DaemonWorkspaceDirectoriesMutation,
  DaemonWorkspaceMcpConfigStatus,
  DaemonMcpConfigMutationResult,
  DaemonMcpConfigScope,
  DaemonWorkspaceRuntimeStatus,
  DaemonWorkspaceMcpInitializeResult,
  DaemonWorkspaceMcpReloadResult,
  DaemonWorkspaceMcpToolsStatus,
  DaemonWorkspaceMcpResourcesStatus,
  DaemonWorkspaceMemoryStatus,
  DaemonWorkspaceCapability,
  DaemonWorkspaceRemovalResult,
  DaemonWorkspaceUpdate,
  DaemonWorkspacePreflightStatus,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceSkillsStatus,
  DaemonSkillToggleResult,
  DaemonSkillInstallRequest,
  DaemonSkillMutationResult,
  DaemonSkillScope,
  DaemonWorkspaceToolsStatus,
  DaemonBrand,
  DaemonWorkspaceSettingsStatus,
  DaemonSettingUpdateResult,
  DaemonModelDeleteRequest,
  DaemonModelDeleteResult,
  DaemonSessionGroup,
  DaemonSessionGroupCatalog,
  DaemonSessionGroupInput,
  DaemonSessionGroupUpdate,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionOrganizationResult,
  DaemonSessionOrganizationUpdate,
  DaemonSessionSummary,
  DaemonSessionExportFormat,
  DaemonSessionExportResult,
  DaemonStatusReport,
  DaemonStatusHealthReport,
  DaemonStatusReportDetail,
  DaemonStatusRequestOptions,
  DaemonUsageDashboard,
  DaemonUsageDashboardProgressResponse,
  DaemonUsageRange,
  DaemonWriteMemoryRequest,
  DaemonWriteMemoryResult,
  DaemonRevisionRequest,
  SetUserLanguageResult,
  DaemonWorkspaceArtifactLibraryResult,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from '@qwen-code/sdk/daemon';

// ── Resource Hook Types (shared by workspace hooks) ────────────────

export interface DaemonResourceOptions {
  autoLoad?: boolean;
  enabled?: boolean;
}

export interface ResourceState<T> {
  data: T | undefined;
  loading: boolean;
  error: Error | undefined;
}

export interface ResourceResult<T> extends ResourceState<T> {
  reload: () => Promise<T | undefined>;
}

// ── Workspace Provider ──────────────────────────────────────────────

/**
 * Pre-fetched `/capabilities` snapshot supplied by an embedding host to skip
 * the initial mount request while keeping subsequent refreshes live.
 */
export interface DaemonInitialCapabilities {
  /** Daemon base URL that produced `data` (normalized before comparison). */
  baseUrl: string;
  /** Raw `GET /capabilities` payload returned by that daemon. */
  data: DaemonCapabilities;
}

export interface DaemonWorkspaceProviderProps {
  clientType?: 'web' | 'desktop' | 'vscode';
  baseUrl: string;
  token?: string;
  workspaceCwd?: string;
  autoConnect?: boolean;
  /**
   * Synchronous, one-shot `/capabilities` snapshot used to bootstrap the
   * initial mount for the matching `baseUrl` without waiting on a Promise or
   * blocking subsequent live refreshes.
   */
  initialCapabilities?: DaemonInitialCapabilities;
  sessionAdapter?: import('../session/session-adapter.js').SessionAdapter;
  /**
   * Optional pluggable transport forwarded to `DaemonClient`. When
   * omitted the client uses the default REST+SSE transport.
   */
  transport?: import('@qwen-code/sdk/daemon').DaemonTransport;
  /**
   * Custom `fetch` implementation used for daemon HTTP, SSE, and health-probe
   * requests when the embedding host relays traffic instead of letting the
   * browser reach the daemon directly.
   */
  fetch?: typeof globalThis.fetch;
  children: ReactNode;
}

export type DaemonWorkspaceStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'error';

export interface DaemonWorkspaceContextValue {
  client: DaemonClient;
  token?: string;
  baseUrl: string;
  /** Host REST fetch for requests that can outlive the provider's client. */
  restFetch?: typeof globalThis.fetch;
  workspaceCwd?: string;
  status: DaemonWorkspaceStatus;
  error?: Error;
  capabilities?: DaemonCapabilities;
  /**
   * Web Shell branding resolved by the daemon from the operator settings scopes
   * (system defaults, user, system). Fetched once per client instance beside
   * capabilities; stays `undefined` while the fetch is in flight and on a
   * daemon too old to have the route (whose 404 settles the fetch). A daemon
   * that answered "no brand configured" resolves to an empty object `{}` —
   * read that as "use the built-in brand", not as "still loading" (the SDK
   * publishes the same contract). See
   * {@link DaemonWorkspaceContextValue.brandSettled} to tell "no value yet"
   * from "the definitive answer arrived" — consumers that clear cached
   * branding must key on that flag rather than on `brand === undefined`, or
   * they never fire on the most common deployment.
   */
  brand?: DaemonBrand;
  /**
   * True once this client's brand fetch has reached a definitive outcome:
   * the daemon answered (with a brand or `{}`), or answered 404 (no route,
   * so no brand will ever exist there). A retryable failure — a 503 while
   * the runtime starts, a 429, a transport error — is unknown rather than
   * absent and leaves this false, so cached chrome survives a blip.
   * Per-client: resets to false when the client instance changes.
   */
  brandSettled?: boolean;
  getCapabilities?: () => Promise<DaemonCapabilities>;
  /**
   * Force a fresh `/capabilities` fetch and push the result into the
   * provider's `capabilities` state so consumers re-render. Unlike
   * `getCapabilities` — which memoizes its first in-flight promise for the
   * lifetime of the connection and never calls `setCapabilities` outside the
   * initial mount — this bypasses that cache. Use it after a mutation that
   * changes capabilities (e.g. registering a workspace) so the new state
   * shows without a full page reload.
   */
  refreshCapabilities?: () => Promise<DaemonCapabilities>;
  /**
   * Re-issue the brand fetch for the current client, for the recovery path.
   * A retryable failure (503, 429, transport) leaves the brand unsettled —
   * without a re-ask, the in-app chrome renders built-in for the page's
   * lifetime while the tab keeps the cached white-label. A no-op unless the
   * brand is genuinely missing (`brand === undefined && !brandSettled`), so
   * an already-resolved brand is never blanked mid-session and a definitive
   * 404 outcome is not turned back into "loading". The same 404-only settle
   * rule applies to the retry.
   */
  refreshBrand?: () => void;
  actions: DaemonWorkspaceActions;
}

// ── File System Types (server-only, no SDK coverage) ────────────────

export interface DaemonFileStat {
  kind: 'stat';
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  sizeBytes: number;
  modifiedMs: number;
}

export interface DaemonDirectoryEntry {
  name: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  ignored: boolean;
}

export interface DaemonDirectoryListing {
  kind: 'list';
  path: string;
  entries: DaemonDirectoryEntry[];
  truncated: boolean;
}

// ── Workspace Actions ───────────────────────────────────────────────

export interface DaemonGlobOptions {
  maxResults?: number;
  includeIgnored?: boolean;
  cwd?: string;
}

export interface DaemonGlobResult {
  matches: string[];
}

export interface DaemonChannelsResource {
  catalog: DaemonChannelTypeCatalog;
  snapshot: DaemonChannelsSnapshot;
}

export interface DaemonChannelObservedContacts {
  users: Array<{
    channelName: string;
    id: string;
    label: string;
    lastObservedAt: string;
  }>;
  groups: Array<{
    channelName: string;
    id: string;
    label: string;
    lastObservedAt: string;
  }>;
}

export interface DaemonChannelQrLoginActions {
  /**
   * `clientId` attributes the login to this browser tab. Without it the daemon
   * treats every id-less caller as the same client, so it reattaches a peer's
   * login and lets any of them cancel it.
   */
  start(
    name: string,
    clientId?: string,
  ): Promise<DaemonChannelQrLoginStartResult>;
  state(loginId: string, clientId?: string): Promise<DaemonChannelQrLoginView>;
  cancel(loginId: string, clientId?: string): Promise<DaemonChannelQrLoginView>;
  /**
   * Release a login while the page is going away. Sent with `keepalive` so the
   * request outlives the document: a reload or tab close runs no React cleanup,
   * so `cancel` alone never fires for the abandonment path operators use most.
   * Best-effort — the session still expires if the request is lost.
   */
  release(
    loginId: string,
    clientId?: string,
    workspaceCwd?: string,
  ): Promise<void>;
}

/**
 * What the channels hook hands its consumers: the identity is the tab's own, so
 * a caller cannot supply one per call. Advertising the wider contract here
 * would promise an attribution the hook does not honour — and with no tab id
 * attached, honouring a caller's would attribute the login to a peer tab.
 */
export interface DaemonChannelQrLoginHandlers {
  start(name: string): Promise<DaemonChannelQrLoginStartResult>;
  state(loginId: string): Promise<DaemonChannelQrLoginView>;
  cancel(loginId: string): Promise<DaemonChannelQrLoginView>;
  release(loginId: string): Promise<void>;
}

export interface DaemonChannelPairingActions {
  list(name: string): Promise<DaemonChannelPairingRequestsSnapshot>;
  approve(
    name: string,
    code: string,
  ): Promise<DaemonChannelPairingApprovalResult>;
  approvals(name: string): Promise<DaemonChannelPairingApprovalsSnapshot>;
  revoke(
    name: string,
    request: DaemonChannelPairingRevocationRequest,
  ): Promise<DaemonChannelPairingRevocationResult>;
}

// ── Scheduled Tasks (durable cron, server-only) ─────────────────────

/** A durable scheduled task as returned by the daemon. `name`/`enabled` are
 * normalized (never undefined): `name: null` = unnamed, `enabled` defaults to
 * true for tasks created before the field existed. */
/** One recorded fire of a recurring scheduled task, newest last in
 * {@link DaemonScheduledTask.runs}. Mirrors the daemon's wire shape. */
export interface DaemonScheduledTaskRun {
  /** Distinguishes runs of the same task at the same timestamp. */
  runId?: string;
  /** Fire time (epoch ms). */
  at: number;
  /** `'scheduled'` (on-time), `'catch-up'` (fired late), or `'manual'` (user
   * "run now"); absent = scheduled. */
  kind?: 'scheduled' | 'catch-up' | 'manual';
  /** The session the fire ran in, when present. Mirrors the daemon's
   * `CronTaskRun.sessionId` so the UI can open the run conversation. */
  sessionId?: string;
  /** The daemon could not create the fresh session requested for this run. */
  sessionDispatchFailed?: boolean;
  /** How the task's gate decided this fire; quiet fires are never recorded. */
  gate?: 'delivered' | 'failed' | 'blocked';
  /** READ-ONLY legacy compat: a pre-removal version stamped this on a fire whose
   * precondition withheld the prompt. Never written now, but kept so the UI can
   * still mark such stored entries "skipped" instead of showing them as ordinary
   * successful runs. Absent = a real dispatched run. */
  withheld?: boolean;
}

/** Summary of a gated task's recent gate runs, as the daemon keeps it. */
export interface DaemonScheduledTaskGateStatus {
  /** Fire time (epoch ms) of the most recent gate run. */
  lastAt: number;
  lastOutcome: 'quiet' | 'delivered' | 'failed' | 'blocked';
  /** Quiet fires since the last delivery. */
  quietSinceDelivery: number;
  lastDeliveredAt?: number;
  /** Failed and blocked fires since the last quiet or delivered one. */
  consecutiveFailures: number;
  lastError?: string;
}

export interface DaemonScheduledTask {
  lifecycle?: {
    role: 'fix' | 'verify';
    repo: string;
    pr: number;
    revision: string;
    state?: 'active' | 'paused' | 'closed' | 'merged';
  };
  id: string;
  name: string | null;
  cron: string;
  prompt: string;
  recurring: boolean;
  enabled: boolean;
  /** Shell command the owning session runs at each fire outside the model;
   * silence skips the fire, output wakes the session. Null for an ungated task.
   * Views carry it whether or not the daemon advertises `scheduled_task_gate`;
   * the capability says whether POST and PATCH accept it. */
  gate?: string | null;
  gateStatus?: DaemonScheduledTaskGateStatus | null;
  webhook?: DaemonScheduledTaskWebhookSummary | null;
  delivery?: DaemonChannelDelivery;
  deliveries?: DaemonChannelDelivery[];
  createdAt: number;
  lastFiredAt: number | null;
  /** Next scheduled fire (epoch ms), or null for a disabled task. A GET-time
   * snapshot the UI counts down against; it advances on the next reload. */
  nextRunAt: number | null;
  /** Id of the dedicated session this task is bound to — its transcript is the
   * task's run history. Null for unbound tool-created/legacy tasks. */
  sessionId: string | null;
  /** `persistent` reuses the task's bound session; `per_run` creates a fresh
   * child session for every scheduled or manual fire. */
  sessionMode?: 'persistent' | 'per_run';
  /** Model service selected for each fresh per-run session. */
  modelServiceId?: string | null;
  /** Named group assigned to each fresh per-run session. */
  groupId?: string | null;
  /** Bounded, newest-last history of recent fires. Empty for tasks that have
   * not fired (and, by nature, for one-shots — they are deleted on fire). */
  runs: DaemonScheduledTaskRun[];
  /** The registered workspace this task belongs to, when the aggregated
   * multi-workspace view tagged it client-side. Absent (single-workspace) means
   * the primary workspace. `workspaceId` targets its workspace-qualified route;
   * `workspaceCwd` labels the card. The daemon never sends these — they are
   * attached by the client after a per-workspace fetch. */
  workspaceId?: string;
  workspaceCwd?: string;
}

/** A session's pending loop wakeup (`/loop`), aggregated by the daemon into
 * `GET /scheduled-tasks`. Session-only state: lost when the session ends.
 * `prompt` is truncated to its first 200 characters on the session side. */
export interface DaemonLoopWakeup {
  sessionId: string;
  fireAtMs: number;
  createdAt: number;
  prompt: string;
  /** The registered workspace this wakeup belongs to, tagged client-side by
   * `useLoopWakeups` after the per-workspace fetch. Absent (single-workspace)
   * means the primary workspace — the same convention as
   * {@link DaemonScheduledTask.workspaceId}. The daemon never sends it. */
  workspaceId?: string;
}

export interface DaemonCreateScheduledTaskRequest {
  cron: string;
  prompt: string;
  /** Omit or null for an unnamed task. */
  name?: string | null;
  /** Defaults to true (fire on every match until deleted/expired). */
  recurring?: boolean;
  /** Defaults to true. */
  enabled?: boolean;
  /** Reuse an existing live, idle session instead of creating one. */
  sessionId?: string | null;
  /** Defaults to `persistent` when omitted. */
  sessionMode?: 'persistent' | 'per_run';
  /** Model service for fresh per-run sessions. */
  modelServiceId?: string;
  /** Named group for fresh per-run sessions. */
  groupId?: string;
  /** Gate command; only to a daemon advertising `scheduled_task_gate`, and
   * only on a recurring task. */
  gate?: string;
  delivery?: DaemonChannelDelivery;
  /** Only to a daemon advertising `scheduled_task_multi_delivery`. */
  deliveries?: DaemonChannelDelivery[];
}

/** Partial update. `name: null` (or '') clears the name. Omitted fields are
 * left unchanged. */
export interface DaemonUpdateScheduledTaskRequest {
  cron?: string;
  prompt?: string;
  name?: string | null;
  recurring?: boolean;
  enabled?: boolean;
  sessionMode?: 'persistent' | 'per_run';
  /** Null clears the selected model. */
  modelServiceId?: string | null;
  /** Null clears the selected group. */
  groupId?: string | null;
  /** Null (or '') removes the gate. */
  gate?: string | null;
  /** Null explicitly removes delivery; omission preserves it. */
  delivery?: DaemonChannelDelivery | null;
  /** An empty array removes every target; omission preserves the targets. */
  deliveries?: DaemonChannelDelivery[];
}

export interface DaemonAddWorkspaceResult {
  id: string;
  cwd: string;
  displayName?: string;
  primary: boolean;
  trusted: boolean;
  persisted?: boolean;
}

/**
 * One resident session's incomplete `/goal`, read from its persisted Goal
 * runtime. Paused and blocked goals are included; unloaded sessions are not.
 */
export interface DaemonGoal {
  /** The session driving this goal; its transcript is the goal's history. */
  sessionId: string;
  /** The session's label, or null — the UI falls back to the id. */
  displayName: string | null;
  condition: string;
  /** Canonical Goal turns completed so far. */
  iterations: number;
  setAt: number;
  /** Why the Goal last stopped, or the verifier's most recent reason. */
  lastReason?: string;
  /**
   * The owning session is mid-turn. For a goal session that is almost always
   * the loop working, but a manual prompt in the same session sets it too.
   */
  hasActivePrompt: boolean;
  /** Canonical lifecycle state; UI controls must use its goalId/revision. */
  snapshot: GoalSnapshotV2;
  /**
   * True when the goal was read from disk because the live engine does not
   * support goal control extension methods.
   */
  readOnly?: boolean;
  /** The owning workspace's cwd, tagged client-side by the Goals page (in
   * every listing branch) so opening a goal's session restores it in that
   * workspace's context. Absent when the daemon advertises no workspaces. */
  workspaceCwd?: string;
}

/** The `GET /goals` payload. */
export interface DaemonGoalList {
  goals: DaemonGoal[];
  /**
   * Sessions whose goal could not be probed (wedged or dying child). Their
   * goals are missing from `goals`, so a non-zero count means this list is
   * incomplete rather than empty.
   */
  droppedCount: number;
}

export type { DaemonAutofixPrWatch };

/** The `GET /autofix-pr/watches` payload. */
export interface DaemonAutofixPrWatchList {
  /** False when no git repository is found for the workspace. */
  available: boolean;
  /** Present only when filesystem discovery confirmed no Git repository
   * covers the workspace, distinct from a real enumeration failure. */
  reason?: 'not-a-repository';
  /** The clone's main worktree: two workspaces of one clone list the same
   * watches. */
  root?: string;
  /** When the daemon read the files, for comparing `lastCheck` with. */
  now?: string;
  watches: DaemonAutofixPrWatch[];
  /** State files that could not be read, with the reason. */
  unreadable?: Array<{ pr: number; error: string }>;
}

/** Per-workspace outcome returned by `listAutofixPrWatchesBatch`. */
export type DaemonAutofixPrWatchBatchEntry =
  | { ok: true; list: DaemonAutofixPrWatchList }
  | { ok: false; error: string };

/** Engine-level diagnostics for one PR watch state file, read-only. */
export interface DaemonPrWatchDiagnosticEntry {
  key: string;
  observedAt?: string;
  detailObservedAt?: string;
  eval?: {
    awaitingBaseline?: 'checks';
    checksPending?: boolean;
    checksAwaitedSince?: string | null;
  };
  ended: boolean;
  pendingCount: number;
  pendingKinds: string[];
}

/** The `GET /autofix-pr/watch-diagnostics` payload. */
export interface DaemonPrWatchDiagnosticsSnapshot {
  v: 1;
  now: string;
  watches: DaemonPrWatchDiagnosticEntry[];
  unreadableCount: number;
  invalidCount: number;
  truncated: boolean;
  unavailable?: true;
}

/** Input history kinds persisted per workspace on the daemon. */
export type DaemonInputHistoryKind = 'prompt' | 'shell';

/** Authoritative snapshot returned by workspace input-history endpoints. */
export interface DaemonInputHistorySnapshot {
  kind: DaemonInputHistoryKind;
  entries: string[];
  items?: InputHistoryItem[];
  revision: string;
}

/** Result of `GET /workspace/input-history` (or workspace-qualified). */
export type DaemonInputHistoryResult =
  | { notModified: true }
  | ({ notModified: false } & DaemonInputHistorySnapshot);

/** One entry of a Channel's event journal (`GET .../channels/events`). */
export type DaemonChannelEventEntry = DaemonChannelEvent;

export type DaemonChannelEventList = DaemonChannelEventsSnapshot;

export interface DaemonWorkspacePathSuggestion {
  name: string;
  path: string;
}

export interface DaemonWorkspacePathSuggestions {
  kind: 'workspace-path-suggestions';
  /** Directory the suggestions were listed from. */
  dir: string;
  /** Path separator of the daemon host, for appending on accept. */
  sep: string;
  suggestions: DaemonWorkspacePathSuggestion[];
  truncated: boolean;
}

export type DaemonWorkspaceDirectoryPickerResult =
  | {
      kind: 'workspace-directory-picker';
      selected: true;
      path: string;
    }
  | {
      kind: 'workspace-directory-picker';
      selected: false;
    };

export interface DaemonWorkspaceActions
  extends Pick<
    DaemonClient,
    | 'getSubscriptionConfig'
    | 'startSubscriptionLogin'
    | 'getSubscriptionLogin'
    | 'cancelSubscriptionLogin'
    | 'getSubscriptionUserInfo'
    | 'getSubscriptionDefaultModel'
    | 'signOutSubscription'
  > {
  activateSubscription(options?: {
    workspaceCwd?: string;
    signal?: AbortSignal;
    settingsScope?: 'provider' | 'user';
  }): Promise<DaemonSubscriptionActivation>;
  setUiLanguage(
    language: string,
    scope: 'user' | 'workspace',
    workspaceCwd?: string,
  ): Promise<SetUserLanguageResult>;
  // Sessions
  listSessions(
    options?: DaemonSessionListPageOptions,
  ): Promise<DaemonSessionSummary[]>;
  listSessionsPage(
    options?: DaemonSessionListPageOptions,
  ): Promise<DaemonSessionListPage>;
  listSessionGroups(workspaceCwd?: string): Promise<DaemonSessionGroupCatalog>;
  createSessionGroup(
    input: DaemonSessionGroupInput,
    workspaceCwd?: string,
  ): Promise<DaemonSessionGroup>;
  updateSessionGroup(
    groupId: string,
    update: DaemonSessionGroupUpdate,
  ): Promise<DaemonSessionGroup>;
  deleteSessionGroup(groupId: string): Promise<{ deleted: boolean }>;
  updateSessionOrganization(
    sessionId: string,
    update: DaemonSessionOrganizationUpdate,
  ): Promise<DaemonSessionOrganizationResult>;
  deleteSession(sessionId: string): Promise<boolean>;
  deleteSessions(sessionIds: string[]): Promise<{
    removed: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }>;
  exportSession(
    sessionId: string,
    format?: DaemonSessionExportFormat,
  ): Promise<DaemonSessionExportResult>;
  /**
   * Move a session to the archived directory. Idempotent: an
   * already-archived session resolves `true`. Rejects if the daemon
   * reports a per-session error (e.g. an archive/unarchive conflict).
   */
  archiveSession(sessionId: string): Promise<boolean>;
  /** Restore an archived session to the active directory. Idempotent. */
  unarchiveSession(sessionId: string): Promise<boolean>;

  // Channels
  loadChannels(): Promise<DaemonChannelsResource>;
  listChannelObservedContacts(
    workspaceId?: string,
  ): Promise<DaemonChannelObservedContacts>;
  upsertChannel(
    name: string,
    request: DaemonChannelUpsertRequest,
  ): Promise<DaemonChannelMutationResult>;
  removeChannel(
    name: string,
    request: DaemonRevisionRequest,
  ): Promise<DaemonChannelMutationResult>;
  setChannelStartup(
    name: string,
    request: DaemonChannelStartupRequest,
  ): Promise<DaemonChannelMutationResult>;
  startChannel(name: string): Promise<DaemonChannelMutationResult>;
  stopChannel(name: string): Promise<DaemonChannelMutationResult>;
  restartChannel(name: string): Promise<DaemonChannelMutationResult>;
  channelPairing: DaemonChannelPairingActions;
  channelQrLogin: DaemonChannelQrLoginActions;

  // MCP
  ensureRuntime(): Promise<DaemonWorkspaceRuntimeStatus>;
  loadMcpConfig(): Promise<DaemonWorkspaceMcpConfigStatus>;
  loadMcpStatus(): Promise<DaemonWorkspaceMcpStatus>;
  initializeMcp(): Promise<DaemonWorkspaceMcpInitializeResult>;
  reloadMcp(): Promise<DaemonWorkspaceMcpReloadResult>;
  loadMcpTools(serverName: string): Promise<DaemonWorkspaceMcpToolsStatus>;
  loadMcpResources(
    serverName: string,
  ): Promise<DaemonWorkspaceMcpResourcesStatus>;
  restartMcpServer(serverName: string): Promise<DaemonMcpRestartResult>;
  manageMcpServer(
    serverName: string,
    action: DaemonMcpManageAction,
  ): Promise<DaemonMcpManageResult>;
  addRuntimeMcpServer(
    request: DaemonRuntimeMcpAddRequest,
  ): Promise<DaemonRuntimeMcpAddResult>;
  removeRuntimeMcpServer(name: string): Promise<DaemonRuntimeMcpRemoveResult>;
  setMcpServer(
    name: string,
    scope: DaemonMcpConfigScope,
    config: Record<string, unknown>,
  ): Promise<DaemonMcpConfigMutationResult>;
  removeMcpServer(
    name: string,
    scope: DaemonMcpConfigScope,
  ): Promise<DaemonMcpConfigMutationResult>;
  setMcpServerEnabled(
    name: string,
    scope: DaemonMcpConfigScope,
    enabled: boolean,
  ): Promise<DaemonMcpConfigMutationResult>;

  // Daemon status (read-only)
  loadDaemonStatus(
    detail: 'health',
    options?: DaemonStatusRequestOptions,
  ): Promise<DaemonStatusHealthReport>;
  loadDaemonStatus(
    detail?: DaemonStatusReportDetail,
    options?: DaemonStatusRequestOptions,
  ): Promise<DaemonStatusReport>;

  // Daemon-wide model route health (dual-source: provider + local)
  loadDaemonModelHealth?(options?: {
    refresh?: boolean;
  }): Promise<DaemonModelHealthResponse>;

  // Token-usage dashboard (read-only)
  loadUsageDashboard(opts?: {
    range?: DaemonUsageRange;
    date?: string;
    heatmapDays?: number;
    refresh?: boolean;
  }): Promise<DaemonUsageDashboard>;
  loadUsageDashboardProgress?(opts?: {
    signal?: AbortSignal;
  }): Promise<DaemonUsageDashboardProgressResponse>;

  // Skills
  loadSkillsStatus(): Promise<DaemonWorkspaceSkillsStatus>;
  setWorkspaceSkillEnabled(
    skillName: string,
    enabled: boolean,
  ): Promise<DaemonSkillToggleResult>;
  installWorkspaceSkill(
    request: DaemonSkillInstallRequest,
  ): Promise<DaemonSkillMutationResult>;
  deleteWorkspaceSkill(
    skillName: string,
    scope: DaemonSkillScope,
  ): Promise<DaemonSkillMutationResult>;

  // Extensions
  loadExtensionsStatus(): Promise<DaemonWorkspaceExtensionsStatus>;
  loadExtensionSummaries(): Promise<DaemonWorkspaceExtensionSummaries>;
  loadExtensionDetails(name: string): Promise<DaemonExtensionEntry>;

  // Tools
  preheatAcp(timeoutMs?: number): Promise<DaemonWorkspaceAcpPreheatResult>;
  loadToolsStatus(): Promise<DaemonWorkspaceToolsStatus>;
  setWorkspaceToolEnabled(toolName: string, enabled: boolean): Promise<unknown>;

  // Settings
  loadSettingsStatus(): Promise<DaemonWorkspaceSettingsStatus>;
  setWorkspaceSetting(
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
    options?: {
      mcpServerMutation?: { operation: 'set' | 'remove'; name: string };
    },
  ): Promise<DaemonSettingUpdateResult>;
  unsetWorkspaceSetting(
    scope: 'workspace' | 'user',
    key: string,
  ): Promise<DaemonSettingUpdateResult>;

  // Memory
  loadMemoryStatus(options?: {
    includeContent?: boolean;
  }): Promise<DaemonWorkspaceMemoryStatus>;
  /**
   * `opts.maxBytes` is how a caller accepts partial content: without a window
   * argument the daemon refuses any file above its own read cap instead of
   * silently handing back a truncated file.
   */
  readWorkspaceFile(
    filePath: string,
    opts?: { maxBytes?: number },
  ): Promise<DaemonWorkspaceFile>;
  writeMemory(req: DaemonWriteMemoryRequest): Promise<DaemonWriteMemoryResult>;

  generateContent(
    prompt: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonWorkspaceGenerationEvent>;

  // Agents (CRUD)
  listAgents(): Promise<DaemonWorkspaceAgentsStatus>;
  getAgent(
    agentType: string,
    scope?: 'workspace' | 'global',
  ): Promise<DaemonWorkspaceAgentDetail>;
  createAgent(
    req: DaemonCreateAgentRequest,
  ): Promise<DaemonAgentMutationResult>;
  generateAgent(description: string): Promise<DaemonGeneratedAgentContent>;
  deleteAgent(agentType: string, scope?: 'workspace' | 'global'): Promise<void>;

  // Files
  globWorkspace(
    pattern: string,
    opts?: DaemonGlobOptions,
  ): Promise<DaemonGlobResult>;
  readFileBytes(
    filePath: string,
    opts?: { offset?: number; maxBytes?: number },
  ): Promise<DaemonWorkspaceFileBytes>;
  writeFile(
    req: DaemonWorkspaceFileWriteRequest,
  ): Promise<DaemonWorkspaceFileWriteResult>;
  editFile(
    req: DaemonWorkspaceFileEditRequest,
  ): Promise<DaemonWorkspaceFileEditResult>;
  stat(filePath: string): Promise<DaemonFileStat>;
  listDirectory(dirPath: string): Promise<DaemonDirectoryListing>;

  // Scheduled tasks (durable cron). The optional `workspaceId` targets a
  // registered non-primary workspace's own cron file via the workspace-qualified
  // route; omit it (or pass the primary's) to hit the primary `/scheduled-tasks`
  // surface. The aggregated Web Shell view fans `listScheduledTasks` out over
  // every trusted workspace and threads each task's `workspaceId` back into the
  // mutations.
  listScheduledTasks(workspaceId?: string): Promise<DaemonScheduledTask[]>;
  /** The pending loop wakeups (`/loop`) of the workspace's live sessions,
   * aggregated by the daemon into the same `GET /scheduled-tasks` payload.
   * An older daemon without the `wakeups` field yields `[]`. `skipped`
   * counts the sessions whose wakeup status the daemon could not read
   * (`wakeupsSkipped`): > 0 means the list is partial, not that the skipped
   * sessions have no wakeup. */
  fetchScheduledTaskWakeups(workspaceId?: string): Promise<{
    wakeups: DaemonLoopWakeup[];
    skipped: number;
  }>;
  changePrLifecycle?(
    task: DaemonScheduledTask,
    action: 'link' | 'pause' | 'resume' | 'stop',
    workspaceId?: string,
  ): Promise<void>;
  createScheduledTask(
    req: DaemonCreateScheduledTaskRequest,
    workspaceId?: string,
  ): Promise<DaemonScheduledTask>;
  /** Reject before executing a prompt or recording a run when this daemon
   * cannot safely select the exact expected owner. */
  assertScheduledTaskOwnerSelection(
    expectedSessionId?: string | null,
  ): Promise<void>;
  /** The optional expected owner disambiguates same-id records; null means
   * unbound, while omitting it retains compatibility for unique ids. */
  updateScheduledTask(
    id: string,
    patch: DaemonUpdateScheduledTaskRequest,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<DaemonScheduledTask>;
  /** Run now. Persistent tasks are only recorded here and are executed by the
   * caller; per-run tasks are dispatched into a fresh daemon session. */
  runScheduledTask(
    id: string,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<DaemonScheduledTask>;
  deleteScheduledTask(
    id: string,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<void>;
  getScheduledTaskWebhook?(
    id: string,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<DaemonScheduledTaskWebhookConfig | null>;
  upsertScheduledTaskWebhook?(
    id: string,
    req: DaemonScheduledTaskWebhookUpsertRequest,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<DaemonScheduledTaskWebhookConfig>;
  rotateScheduledTaskWebhookSecret?(
    id: string,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<DaemonScheduledTaskWebhookConfig>;
  deleteScheduledTaskWebhook?(
    id: string,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<boolean>;
  listScheduledTaskWebhookDeliveries?(
    id: string,
    options?: {
      workspaceId?: string;
      expectedSessionId?: string | null;
      limit?: number;
    },
  ): Promise<DaemonScheduledTaskWebhookDeliveriesResponse>;

  /** The `/autofix-pr` watches of a workspace's clone; `workspaceId` as for
   * `listScheduledTasks`. Only to a daemon advertising `autofix_pr_watches`. */
  listAutofixPrWatches(workspaceId?: string): Promise<DaemonAutofixPrWatchList>;
  /** Read-only engine diagnostics for the daemon's native PR watch store.
   * Resolves `null` when the daemon does not expose the endpoint. */
  getPrWatchDiagnostics?(): Promise<DaemonPrWatchDiagnosticsSnapshot | null>;
  listPrLinks?(cwd: string): Promise<{
    links: Array<{
      url: string;
      sessionId: string;
      kind: 'binding' | 'verify';
      role?: 'review' | 'verify' | 'fix';
      activity?: Omit<
        DaemonSessionPrActivity,
        'unresolvedReviewThreadsTruncated'
      > & { unresolvedReviewThreadsTruncated?: boolean };
    }>;
    partial: boolean;
    bindingsPartial?: boolean;
    journal?: DaemonChannelEventsSnapshot;
  }>;

  /** Batch `/autofix-pr` watches across multiple registered workspaces in one
   * request (`POST /autofix-pr/watches`, advertised as `autofix_pr_watches_batch`). */
  listAutofixPrWatchesBatch?(
    workspaceIds: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, DaemonAutofixPrWatchBatchEntry>>;

  /** Workspace-scoped prompt/shell input history (`workspace_input_history`). */
  loadInputHistory(opts: {
    kind: DaemonInputHistoryKind;
    limit?: number;
    workspaceId?: string;
    ifNoneMatch?: string;
  }): Promise<DaemonInputHistoryResult>;
  recordInputHistory(opts: {
    kind: DaemonInputHistoryKind;
    entry: string;
    workspaceId?: string;
    recordUsage?: boolean;
  }): Promise<void>;
  setInputHistoryPinned?(opts: {
    entry: string;
    pinned: boolean;
    workspaceId?: string;
  }): Promise<DaemonInputHistorySnapshot>;
  deleteInputHistoryEntry?(opts: {
    entry: string;
    workspaceId?: string;
  }): Promise<DaemonInputHistorySnapshot>;

  /** The provider workspace's Channel event journal, newest last. A scoped
   * workspace reads its own through its client. */
  listChannelEvents(
    query?: DaemonChannelEventsQuery,
  ): Promise<DaemonChannelEventList>;

  // Goals (session-scoped runtimes, listed workspace-wide). `workspaceId` as
  // for `listScheduledTasks`: the aggregated Web Shell view fans `listGoals`
  // out over every operable workspace; undefined targets the primary surface.
  listGoals(workspaceId?: string): Promise<DaemonGoalList>;
  controlGoal(
    sessionId: string,
    request: GoalControlRequest,
  ): Promise<GoalStateResponse>;
  /** Drop a session's goal hook. No-op when that session has no active goal. */
  clearGoal(sessionId: string): Promise<{ cleared: boolean }>;

  // Providers / env (read-only diagnostics)
  loadProviders(workspaceCwd?: string): Promise<DaemonWorkspaceProvidersStatus>;
  loadEnv(): Promise<DaemonWorkspaceEnvStatus>;
  loadPreflight(): Promise<DaemonWorkspacePreflightStatus>;

  // Workspace init
  initWorkspace(opts?: { force?: boolean }): Promise<DaemonInitWorkspaceResult>;

  // Agent update
  updateAgent(
    agentType: string,
    req: DaemonUpdateAgentRequest,
    scope?: 'workspace' | 'global',
  ): Promise<DaemonAgentMutationResult>;

  // Extensions
  installExtension(
    params: ExtensionInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse>;
  installExtensionArchive(
    params: ExtensionArchiveInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse>;
  extensionOperationStatus(
    operationId: string,
  ): Promise<ExtensionOperationStatus>;
  activeExtensionOperations(): Promise<ExtensionActiveOperations>;
  respondToExtensionInteraction(
    operationId: string,
    interactionId: string,
    response: ExtensionInteractionResponse,
    clientId?: string,
  ): Promise<ExtensionInteractionResponseResult>;
  checkExtensionUpdates(
    clientId?: string,
  ): Promise<ExtensionUpdateCheckResponse>;
  refreshExtensions(clientId?: string): Promise<ExtensionRefreshResponse>;
  enableExtension(
    name: string,
    params: ExtensionScopeRequest,
    clientId?: string,
  ): Promise<ExtensionMutationResponse>;
  disableExtension(
    name: string,
    params: ExtensionScopeRequest,
    clientId?: string,
  ): Promise<ExtensionMutationResponse>;
  updateExtension(
    name: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse>;
  uninstallExtension(
    name: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse>;

  // Auth device-flow
  startDeviceFlow(
    providerId: DaemonAuthProviderId,
  ): Promise<DaemonDeviceFlowStartResult>;
  getDeviceFlow(
    deviceFlowId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonDeviceFlowState>;
  cancelDeviceFlow(deviceFlowId: string): Promise<void>;
  getAuthStatus(): Promise<DaemonAuthStatusSnapshot>;
  getAuthProviders(): Promise<DaemonAuthProviderCatalog>;
  installAuthProvider(
    req: DaemonAuthProviderInstallRequest,
  ): Promise<DaemonAuthProviderInstallResult>;
  deleteModel(
    target: DaemonModelDeleteRequest,
  ): Promise<DaemonModelDeleteResult>;

  // Workspace management
  addWorkspace(
    cwd: string,
    options?: { persist?: boolean; displayName?: string },
  ): Promise<DaemonAddWorkspaceResult>;
  addScratchWorkspace(): Promise<DaemonAddWorkspaceResult>;
  startGitWorkspaceClone(input: {
    url: string;
    target: string;
  }): Promise<{ jobId: string }>;
  getGitWorkspaceCloneJob(jobId: string): Promise<DaemonGitCloneJob>;
  cancelGitWorkspaceClone(jobId: string): Promise<DaemonGitCloneJob>;
  suggestWorkspacePaths(
    prefix: string,
  ): Promise<DaemonWorkspacePathSuggestions>;
  pickWorkspaceDirectory(): Promise<DaemonWorkspaceDirectoryPickerResult>;
  updateWorkspace(
    workspaceSelector: string,
    update: DaemonWorkspaceUpdate,
  ): Promise<DaemonWorkspaceCapability>;
  testCodexConnection?(workspaceId: string): Promise<unknown>;
  listWorkspaceDirectories(
    workspaceSelector: string,
  ): Promise<DaemonWorkspaceDirectories>;
  addWorkspaceDirectory(
    workspaceSelector: string,
    path: string,
  ): Promise<DaemonWorkspaceDirectoriesMutation>;
  removeWorkspaceDirectory(
    workspaceSelector: string,
    path: string,
  ): Promise<DaemonWorkspaceDirectoriesMutation>;
  removeWorkspace(
    workspaceId: string,
    options?: { force?: boolean; timeoutMs?: number },
  ): Promise<DaemonWorkspaceRemovalResult>;

  // Workspace artifact library
  artifactLibrary(
    workspaceSelector: string,
    options?: { signal?: AbortSignal },
  ): Promise<DaemonWorkspaceArtifactLibraryResult>;
  artifactLibraryStream(
    workspaceSelector: string,
    options?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent>;
}

export type {
  DaemonScheduledTaskWebhookAuthMode,
  DaemonScheduledTaskWebhookDelivery,
  DaemonScheduledTaskWebhookDeliveryStatus,
  DaemonScheduledTaskWebhookFilter,
  DaemonScheduledTaskWebhookFilterMode,
  DaemonScheduledTaskWebhookPayloadCondition,
  DaemonScheduledTaskWebhookPayloadOperator,
} from '@qwen-code/sdk/daemon';

export type {
  DaemonArtifactLibraryMemberError,
  DaemonScheduledTaskWebhookConfig,
  DaemonScheduledTaskWebhookDeliveriesResponse,
  DaemonScheduledTaskWebhookSummary,
  DaemonScheduledTaskWebhookUpsertRequest,
  DaemonArtifactLibrarySessionEnvelope,
  DaemonArtifactLibrarySessionMetadata,
  DaemonChannelQrLoginStartResult,
  DaemonChannelQrLoginView,
  DaemonWorkspaceArtifactLibraryResult,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from '@qwen-code/sdk/daemon';
