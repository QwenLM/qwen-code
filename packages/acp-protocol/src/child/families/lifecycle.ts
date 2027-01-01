/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ACTIVE_WORK_NOTIFICATION_METHOD,
  PREPARE_SHUTDOWN_EXT_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../methods.js';

// Params are type aliases rather than interfaces so that they can be passed
// where any JSON object is taken.
export interface LifecycleRequests {
  /** The daemon's liveness probe; the child returns the nonce it was sent. */
  [SERVE_STATUS_EXT_METHODS.channelPing]: {
    params: ChannelPing;
    result: ChannelPing;
  };
  [SERVE_STATUS_EXT_METHODS.workspaceResource]: {
    params: { cwd: string };
    result: WorkspaceResourceResult;
  };
  /**
   * The daemon ends the child after the answer. The child stops its background
   * shells and takes no new session. Only sent when the child's answer to the
   * handshake has a 1 under this name in `_meta`.
   */
  [PREPARE_SHUTDOWN_EXT_METHOD]: {
    params: Record<string, never>;
    result: Record<string, never>;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionClose]: {
    params: SessionCloseParams;
    result: SessionCloseResult;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionCd]: {
    params: SessionCdParams;
    result: SessionCdResult;
  };
  /**
   * A `standalone` session works in a directory of its own. It takes no prompt
   * until the daemon has moved it there with `sessionCd`, committed the move
   * and released the session, each time with the same expectation. Out of
   * order, or when the directory is another one by now, the answer is `-32004`.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit]: {
    params: ManagedConversationBindingParams;
    result: { sessionId: string; committed: true };
  };
  [SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease]: {
    params: ManagedConversationBindingParams;
    result: { sessionId: string; released: true };
  };
  [SERVE_CONTROL_EXT_METHODS.sessionParent]: {
    params: { sessionId: string; parentSessionId: string };
    result: SessionParentResult;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionSource]: {
    params: SessionSourceParams;
    result: SessionSourceResult;
  };
  [SERVE_CONTROL_EXT_METHODS.workspaceChange]: {
    params: WorkspaceChangeParams;
    result: WorkspaceChangeResult;
  };
  [SERVE_CONTROL_EXT_METHODS.workspaceDirectories]: {
    params: WorkspaceDirectoriesParams;
    result: WorkspaceDirectoriesResult;
  };
  [SERVE_CONTROL_EXT_METHODS.workspaceReload]: {
    params: WorkspaceReloadParams;
    result:
      | WorkspaceReloadResult
      | WorkspaceModelPreferencesReloadResult
      | WorkspaceGeneratedUiReloadResult;
  };
}

export interface LifecycleNotifications {
  [ACTIVE_WORK_NOTIFICATION_METHOD]: { params: ActiveWorkSnapshotV1 };
}

export const CHANNEL_LIVENESS_VERSION = 1 as const;

export type ChannelPing = {
  v: typeof CHANNEL_LIVENESS_VERSION;
  /** A non-negative safe integer. */
  nonce: number;
};

export interface ShellRootSample {
  pid: number;
  sessionId: string;
  agentId: string | null;
  callId?: string;
  rssBytes?: number;
}

export interface WorkspaceResourceResult {
  shellRoots?: ShellRootSample[];
  /** Resident set of the child process; 0 when it cannot be read. */
  rssBytes: number;
  /** CPU use since the previous request, 0–100 over all cores. */
  cpuPercent: number;
  /** Absent from a child that does not measure its heap. */
  heap?: ChildHeapReport;
}

/**
 * An ACP child's lifetime V8 old-generation high-water marks, self-reported
 * through the `workspaceResource` extMethod.
 *
 * Observational. Nothing here sizes a child, refuses a spawn, or widens
 * `limits.memory.enforced` — these exist so a future child-heap policy can be
 * judged against real workloads instead of against a refusal count that cannot
 * answer whether a child would survive a smaller ceiling.
 *
 * Every figure covers the **old generation**, the thing
 * `--max-old-space-size` actually bounds, and not `old_space` alone: a child
 * can OOM against its ceiling with `old_space` at 3 MB while
 * `large_object_space` holds everything.
 */
export interface ChildHeapReport {
  /** High-water committed old-generation bytes. Rises with the ceiling the
   *  child was given, so read it as an upper bound on what the workload needs
   *  rather than as its requirement. */
  peakOldGenerationBytes: number;
  /** High-water old-generation bytes still live after a major GC, i.e. what
   *  the workload retains. Independent of the ceiling, which is what makes it
   *  the figure able to say a child cannot fit one. An upper bound rather than
   *  an exact live set: GC entries arrive asynchronously, so allocation
   *  between the collection and the read is counted. 0 when no major GC has
   *  been observed — not a measured zero. */
  peakLiveSetBytes: number;
  /** High-water `total_heap_size`. A cross-check needing no space name; it
   *  includes the young generation, so it cannot localise a missing space. */
  peakTotalHeapBytes: number;
  /** Major collections over the child's lifetime. */
  majorGcCount: number;
  /** Total major-GC pause time in ms — the cost side of a smaller ceiling. */
  majorGcMs: number;
  /** Heap spaces the child could classify as neither old- nor young-
   *  generation. Non-empty means the sums above are incomplete and must not be
   *  read as a full measurement. */
  unclassifiedSpaceNames: string[];
}

export const ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM = 'onlyIfUnheld';
export const ACTIVE_WORK_ALLOW_SHELL_ONLY_HOLDS_PARAM = 'allowShellOnlyHolds';

export type SessionCloseParams = {
  sessionId: string;
  /**
   * How long the child may wait for running turns, at least 1 ms. The daemon
   * always sends it; clients that start the child themselves may not.
   */
  drainTimeoutMs?: number;
  /** Close only a session that holds no active work. */
  [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]?: true;
  /** Ignore background shells when checking for other active work. */
  [ACTIVE_WORK_ALLOW_SHELL_ONLY_HOLDS_PARAM]?: true;
  /** Fail the close when the transcript cannot be written out first. */
  requireFlush?: true;
  /** Why running turns are cancelled. */
  cancelReason?: 'user';
  /**
   * Retires the session, with a receipt. Needs `requireFlush` and
   * `onlyIfUnheld`, and excludes `cancelReason`.
   */
  retirementOperationId?: string;
  /** Only sent when the daemon cleans up after a failed branch. */
  cwd?: string;
};

export interface SessionCloseResult {
  sessionId: string;
  /** True as well for a session the child does not have. */
  closed: boolean;
  /** Only with `closed: false`: the work that kept the session open. */
  holds?: ActiveWorkHoldV1[];
  /** The session has no recorder that could vouch for a retirement. */
  retirementUnavailable?: true;
  /** The id from the request. */
  retirementOperationId?: string;
}

export interface BridgeConversationDirectoryExpectation {
  canonicalSessionId: string;
  root: {
    canonicalPath: string;
    device: number;
    inode: number;
  };
  child: {
    /** `conversation-` and the SHA-256 of the session's id. */
    name: string;
    canonicalPath: string;
    device: number;
    inode: number;
  };
}

export type SessionCdParams = {
  sessionId: string;
  /** Absolute. */
  path: string;
  /** When present, `path` has to resolve to a directory under one of these. */
  allowedRoots?: string[];
  managedRelocation?: 'live-conversation';
  /** Needs `managedRelocation`. */
  conversationDirectoryExpectation?: BridgeConversationDirectoryExpectation;
};

export type ManagedConversationBindingParams = {
  sessionId: string;
  conversationDirectoryExpectation: BridgeConversationDirectoryExpectation;
};

export interface SessionCdResult {
  previousCwd: string;
  /** The real path of the new directory. */
  newCwd: string;
  /** What could not be refreshed after the change. */
  warnings: string[];
}

export interface SessionParentResult {
  sessionId: string;
  parentSessionId: string;
  /** Whether the parent is in the transcript. */
  persisted: boolean;
}

export const DAEMON_OWNED_STANDALONE_CREATION_KEY =
  'daemonOwnedStandaloneCreation';

export type SessionSourceParams = {
  sessionId: string;
  sourceType: string;
  sourceId?: string;
  /** Vouches for a source type that only the daemon may use. */
  [DAEMON_OWNED_STANDALONE_CREATION_KEY]?: true;
};

export interface SessionSourceResult {
  sessionId: string;
  sourceType: string;
  sourceId?: string;
  /**
   * Whether this source is in the transcript. It is written once: repeating it
   * is fine, and another one is not persisted.
   */
  persisted: boolean;
  /** Only with `persisted: false`. */
  reason?: 'recording_unavailable' | 'write_not_confirmed';
}

/**
 * A workspace change that is already on disk. The child acknowledges it after
 * applying it to its live sessions.
 */
export type WorkspaceChangeParams = {
  v: 1;
  /** The answer repeats it. */
  revision: number;
  /** Whether running turns that the change could restrict are cancelled. */
  tightening: boolean;
  cwd: string;
} & (
  | { kind: 'permissions'; scope?: 'user' | 'workspace' }
  | { kind: 'settings' }
  | { kind: 'sessionWorkflow'; enabled: boolean }
  | { kind: 'modelProviders'; subscriptionSignedOut?: true }
  | {
      kind: 'skills';
      reason?: 'settings' | 'content' | 'all';
      includeUserSettings?: boolean;
    }
  | { kind: 'directories'; action: 'add' | 'remove'; path: string }
  | {
      kind: 'mcpManage';
      serverName: string;
      action: 'approve' | 'enable' | 'disable' | 'authenticate' | 'clear-auth';
    }
);

/** Any other answer is not an acknowledgement. */
export interface WorkspaceChangeResult {
  v: 1;
  revision: number;
  acknowledged: true;
  /** `directories` only. */
  warnings?: string[];
  /** The rest is for `skills` only. */
  sessionsRefreshed?: number;
  sessionsFailed?: number;
  configsRefreshed?: number;
  configsFailed?: number;
  reason?: 'settings' | 'content' | 'all';
}

export type WorkspaceDirectoriesParams = {
  action: 'add' | 'remove';
  /** Absolute for `add`; `remove` also takes an entry as it was saved. */
  path: string;
};

export interface WorkspaceDirectoriesResult {
  primaryDirectory: string;
  /** The extra directories after the change, as absolute paths. */
  directories: string[];
  /** Whether the saved list changed. */
  changed: boolean;
  warnings: string[];
}

/** At most one of the two flags; without one the child re-reads everything. */
export type WorkspaceReloadParams = {
  cwd: string;
  modelPreferencesOnly?: true;
  generatedUiOnly?: true;
};

/** The answer to a request without a flag. */
export interface WorkspaceReloadResult {
  env: { updatedKeys: string[]; removedKeys: string[] };
  /** Top-level settings keys. */
  changedKeys: string[];
  /** Session ids. */
  sessionsRefreshed: string[];
  /** Ids of sessions that were busy or failed to reload. */
  sessionsSkipped: string[];
}

/** The answer to `modelPreferencesOnly`. */
export type WorkspaceModelPreferencesReloadResult = Pick<
  WorkspaceReloadResult,
  'sessionsRefreshed' | 'sessionsSkipped'
>;

/** The answer to `generatedUiOnly`. */
export interface WorkspaceGeneratedUiReloadResult {
  /** Whether a session has to be recreated for the setting to apply. */
  restartRequired: boolean;
}

export const ACTIVE_WORK_HEARTBEAT_VERSION = 1 as const;
/** Reporting cadence the daemon asks for; the child may choose another value
 *  inside [MIN, MAX] and the daemon clamps whatever comes back. */
export const ACTIVE_WORK_HEARTBEAT_INTERVAL_MS = 15_000;
export const ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS = 5_000;
export const ACTIVE_WORK_HEARTBEAT_MAX_INTERVAL_MS = 60_000;

/** Bounds on a single snapshot. Generous next to any real deployment — it
 *  exists so a version-skewed or buggy child cannot make the daemon walk an
 *  unbounded Session list per report. An oversized packet is discarded whole. */
export const ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS = 1024;
/** Shared per-Session hold bound. Oversized snapshots are discarded whole;
 *  oversized close refusals retain the Session without replacing its cache. */
export const ACTIVE_WORK_MAX_SESSION_HOLDS = 1024;

/**
 * Work categories a child reports holds for. The category travels on every
 * hold so peers can negotiate coverage explicitly when the scope widens.
 */
export type ActiveWorkHoldCategory =
  | 'agent'
  | 'monitor'
  | 'notification'
  | 'shell'
  | 'session'
  | 'workflow'
  | 'tool';

/** Categories understood by active-work v1 before category negotiation was
 * added to the daemon's initialize request. */
export const ACTIVE_WORK_LEGACY_HOLD_CATEGORIES: readonly ActiveWorkHoldCategory[] =
  ['agent', 'notification'];

export const ACTIVE_WORK_HOLD_CATEGORIES: readonly ActiveWorkHoldCategory[] = [
  'agent',
  'monitor',
  'notification',
  'shell',
  'session',
  'workflow',
  'tool',
];

export interface ActiveWorkHeartbeatCapabilityV1 {
  v: typeof ACTIVE_WORK_HEARTBEAT_VERSION;
  intervalMs: number;
  /** Which categories this child actually reports. A daemon that cares about
   *  a category the child omits degrades its reporting grade rather than
   *  silently treating the gap as "no work". */
  categories: ActiveWorkHoldCategory[];
}

/**
 * Coerce a peer-supplied reporting cadence into the agreed range.
 *
 * Both sides call this on whatever the other side sent. Neither is treated as
 * hostile, but a version-skewed or buggy peer proposing 1ms would flood the
 * transport and one proposing hours would make the daemon's freshness grade
 * meaningless, so the value is never used raw. Anything unusable falls back to
 * the default cadence rather than disabling reporting.
 */
export function clampActiveWorkIntervalMs(raw: unknown): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : NaN;
  if (Number.isNaN(value)) return ACTIVE_WORK_HEARTBEAT_INTERVAL_MS;
  return Math.min(
    ACTIVE_WORK_HEARTBEAT_MAX_INTERVAL_MS,
    Math.max(ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS, Math.round(value)),
  );
}

export interface ActiveWorkHoldV1 {
  category: ActiveWorkHoldCategory;
  id: string;
}

export interface ActiveWorkSessionSnapshotV1 {
  sessionId: string;
  holds: ActiveWorkHoldV1[];
  hasRunningBackgroundTasks?: boolean;
  finishedBackgroundTurnId?: string;
}

/**
 * A full, channel-wide snapshot: every Session the child currently owns, with
 * every hold it currently holds. Full-snapshot (rather than incremental
 * transition) semantics are what make a dropped report self-correcting in
 * both directions, and a Session's *absence* from a fresh snapshot is
 * positive evidence the child no longer owns it.
 */
export interface ActiveWorkSnapshotV1 {
  v: typeof ACTIVE_WORK_HEARTBEAT_VERSION;
  seq: number;
  sessions: ActiveWorkSessionSnapshotV1[];
}

export const CHANNEL_STARTUP_PROFILE_VERSION = 1 as const;

export interface ChannelStartupProfileV1 {
  v: typeof CHANNEL_STARTUP_PROFILE_VERSION;
  complete: boolean;
  responseBuiltAtEpochMs?: number;
  processToResponseMs?: number;
  phases: {
    processToProfilerReadyMs?: number;
    geminiImportMs?: number;
    argsParseMs?: number;
    settingsLoadMs?: number;
    configConstructionMs?: number;
    appInitializationMs?: number;
    acpImportMs?: number;
    bootstrapConfigInitializationMs?: number;
    transportSetupMs?: number;
    initializeHandlerMs?: number;
    unattributedMs?: number;
  };
  config: {
    extensionsInitialMs?: number;
    hooksMs?: number;
    skillsMs?: number;
    extensionsFinalMs?: number;
    hierarchicalMemoryMs?: number;
    toolRegistryMs?: number;
    ripgrepProbeMs?: number;
    toolWarmupMs?: number;
    otherMs?: number;
  };
}
