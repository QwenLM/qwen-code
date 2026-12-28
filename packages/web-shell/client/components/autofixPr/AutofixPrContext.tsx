/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type {
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { AutofixPrWatchesState } from '../../hooks/useAutofixPrWatches';
import type { IndexedAutofixPrWatch } from '../../utils/autofixPrWatches';
import type {
  AutofixFleetAuditTriggerResponse,
  AutofixPrFleetSnapshot,
  WatchFleetMode,
  WatchFleetPreferences,
} from './watch-fleet-model';

export interface AutofixPrStartSessionRequest {
  prompt: string;
  prUrl?: string;
  workspaceCwd?: string;
  sessionTitle?: string;
  /** Propagate non-silent dispatch failures to the fleet controller. */
  surfaceFailure?: boolean;
}

export interface AutofixPrInSessionRequest {
  prompt: string;
  /** The session that runs the command in its own checkout. */
  sessionId: string;
  workspaceCwd?: string;
  /** Localized copy for a dispatch failure; defaults to the start copy. */
  failureFallback?: string;
  /** Keep the current view instead of switching to chat (fleet fallback). */
  keepView?: boolean;
  /** Propagate non-silent dispatch failures to the fleet controller. */
  surfaceFailure?: boolean;
  /** Re-throw the tagged settings guard cancel for the fleet to classify. */
  propagateGuardCancel?: boolean;
}

export interface AutofixPrDirectStartRequest {
  prUrl: string;
  prNumber: number;
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  /** Fallback slash command when Slice 1 REST start is unsupported (404). */
  fallbackPrompt: string;
  sessionTitle?: string;
}

export interface AutofixPrStartOutcome {
  ok: boolean;
  transport: 'rest' | 'legacy_session' | 'legacy_new_session';
  queued?: boolean;
  degraded?: boolean;
  paused?: boolean;
  alreadyInFlight?: boolean;
  cancelled?: boolean;
  error?: string;
}

export type AutofixPrBatchStartItemResult =
  | {
      prKey: string;
      prNumber: number;
      prUrl: string;
      status: 'started';
      queued: boolean;
      degraded: boolean;
    }
  | {
      prKey: string;
      prNumber: number;
      prUrl: string;
      status: 'failed';
      error: string;
    };

export interface AutofixPrBatchStartSummary {
  total: number;
  started: number;
  queued: number;
  degradedCount: number;
  cancelled?: number;
  failed: Array<{
    prNumber: number;
    prUrl: string;
    error: string;
    paused?: boolean;
  }>;
  results?: AutofixPrBatchStartItemResult[];
}

export interface AutofixPrFleetAuditRequest {
  sessionId: string;
  prKey: string;
  workspaceId?: string;
  workspaceCwd?: string;
  force?: boolean;
}

export type AutofixPrFleetNotice =
  | { kind: 'batch_started'; started: number; queued: number }
  | { kind: 'batch_degraded'; started: number; total: number }
  | {
      kind: 'batch_partial_failure';
      started: number;
      total: number;
      failed: AutofixPrBatchStartSummary['failed'];
    }
  | { kind: 'single_degraded'; prNumber: number }
  | { kind: 'paused' }
  | { kind: 'resumed' }
  | { kind: 'control_unsupported' }
  | {
      kind: 'audit_triggered';
      status: AutofixFleetAuditTriggerResponse['status'];
      prKey: string;
    }
  | { kind: 'error'; message: string };

export interface AutofixPrFleetContextValue {
  preferences: WatchFleetPreferences;
  setMode: (mode: WatchFleetMode) => void;
  setAuditOnStart: (auditOnStart: boolean) => void;
  setStrict: (strict: boolean) => void;
  snapshot: AutofixPrFleetSnapshot | null;
  fleetApiAvailable: boolean;
  fleetMutationAvailable: boolean;
  /** Whether `POST /autofix-pr/fleet/audit` is available on this daemon. */
  auditMutationAvailable?: boolean;
  /** Whether the Slice 1 direct-start REST route is usable on this daemon. */
  directStartAvailable: boolean;
  pendingPrKeys: ReadonlySet<string>;
  /** Targets admitted to a running batch but not yet dispatched. */
  admittedPrKeys: ReadonlySet<string>;
  queuedPrKeys: ReadonlySet<string>;
  /** PR keys with an in-flight `POST /autofix-pr/fleet/audit` request. */
  pendingAuditPrKeys?: ReadonlySet<string>;
  busyAction: 'pause' | 'resume' | 'batch' | null;
  batchProgress: { completed: number; total: number } | null;
  lastNotice: AutofixPrFleetNotice | null;
  clearNotice: () => void;
  startWatchNonPreemptive: (
    request: AutofixPrDirectStartRequest,
  ) => Promise<AutofixPrStartOutcome>;
  startBatchWatch: (
    targets: ReadonlyArray<AutofixPrDirectStartRequest>,
  ) => Promise<AutofixPrBatchStartSummary>;
  pauseFleet: () => Promise<void>;
  resumeFleet: () => Promise<void>;
  reloadFleet: () => Promise<void>;
  triggerAudit?: (request: AutofixPrFleetAuditRequest) => Promise<void>;
}

export interface AutofixPrContextValue {
  /** Indexed watches across operable workspaces, keyed by canonical PR URL. */
  watchIndex: ReadonlyMap<string, IndexedAutofixPrWatch>;
  /** Per-workspace watch lists, keyed by `autofixPrWatchesKey`. */
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>;
  error: string | null;
  /** Per-workspace list error, used when only one workspace is unavailable. */
  errorForWorkspace?: (workspaceCwd?: string) => string | null;
  loaded: boolean;
  reload: AutofixPrWatchesState['reload'];
  refresh?: AutofixPrWatchesState['refresh'];
  refreshing?: boolean;
  lastSyncedAt?: number | null;
  locallyStartedPrKeys?: ReadonlySet<string>;
  markLocallyStarted?: (
    prKey?: string | null,
    lookupKey?: string | null,
  ) => void;
  /**
   * Whether watch state for `workspaceCwd` has been fetched cleanly so absence
   * from `watchIndex` reliably means "not watched". When omitted, defaults to
   * `loaded && error === null`.
   */
  isWatchStateReady?: (workspaceCwd?: string) => boolean;
  /**
   * Return the watch list scoped to `workspaceCwd`'s own workspace, if loaded.
   * When omitted (single-workspace fixtures), `getAutofixWatchListForWorkspace`
   * falls back to the sole primary `''` list and fails closed otherwise.
   */
  getWatchListForWorkspace?: (
    workspaceCwd?: string,
  ) => DaemonAutofixPrWatchList | undefined;
  /** Whether a new `/autofix-pr` session can be started for `workspaceCwd`. */
  canStartInWorkspace: (workspaceCwd?: string) => boolean;
  /** Resolve the confirmed owning workspace cwd for a native watch. */
  resolveNativeWatchOwnerCwd?: (
    watch: DaemonAutofixPrWatch,
    listRoot?: string,
  ) => string | undefined;
  /** Start `/autofix-pr` (or `resume` / `stop`) in a dedicated session. */
  startInNewSession: (request: AutofixPrStartSessionRequest) => Promise<void>;
  /** Run `/autofix-pr` in an existing session, whose own checkout it fixes. */
  startInSession: (
    request: AutofixPrInSessionRequest,
  ) => Promise<boolean | void>;
  /** Open an active watch's owning Web Shell session, or the PR watches page. */
  openWatch: (entry: IndexedAutofixPrWatch) => Promise<void>;
  openPrLinks?: (url: string) => void;
  /** Optional fleet controller (non-preemptive start, batch watch, Slice 3 fleet controls). */
  fleet?: AutofixPrFleetContextValue;
}

/** True only when watch state for `workspaceCwd` is known (loaded without error). */
export function isAutofixWatchStateReady(
  ctx: AutofixPrContextValue,
  workspaceCwd?: string,
): boolean {
  if (!ctx.loaded) return false;
  if (ctx.isWatchStateReady) return ctx.isWatchStateReady(workspaceCwd);
  return ctx.error === null;
}

/**
 * Return the watch list belonging to `workspaceCwd`'s own workspace. Multi-
 * workspace contexts without `getWatchListForWorkspace` fail closed so watch
 * ownership can never leak across workspaces.
 */
export function getAutofixWatchListForWorkspace(
  ctx: AutofixPrContextValue,
  workspaceCwd?: string,
): DaemonAutofixPrWatchList | undefined {
  if (ctx.getWatchListForWorkspace) {
    return ctx.getWatchListForWorkspace(workspaceCwd);
  }
  if (ctx.lists.size === 1 && ctx.lists.has('')) {
    return ctx.lists.get('');
  }
  return undefined;
}

export const AutofixPrContext = createContext<AutofixPrContextValue | null>(
  null,
);

export function useAutofixPrOptional(): AutofixPrContextValue | null {
  return useContext(AutofixPrContext);
}
