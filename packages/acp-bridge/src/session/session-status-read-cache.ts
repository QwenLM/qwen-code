/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { SessionSourceError } from '@qwen-code/qwen-code-core';
import { SessionBusyError, SessionNotFoundError } from '../bridgeErrors.js';
import type { BridgeEvent } from '../eventBus.js';
import { raceLongLived } from '../utils/race-long-lived.js';
import {
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS as control,
} from '../status.js';
import type {
  DaemonToChildRequests,
  MethodName,
  ParamsOf,
  ResultOf,
} from '@qwen-code/acp-protocol/child/contract.js';
import type {
  SessionSourceFailure,
  SourcesRequests,
} from '@qwen-code/acp-protocol/child/families/sources.js';
import {
  PERMISSIONS_SET_RULES_METHOD,
  SESSION_SOURCES_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { withTimeout } from '../utils/with-timeout.js';

export const SESSION_CONTEXT_CACHE_TTL_MS = 2_000;
export const SESSION_STATS_CACHE_TTL_MS = 2_000;
export const SESSION_SOURCES_CACHE_TTL_MS = 5_000;
export const SESSION_STATUS_STALE_MAX_AGE_MS = 30_000;
const ttl = {
  context: SESSION_CONTEXT_CACHE_TTL_MS,
  stats: SESSION_STATS_CACHE_TTL_MS,
  sources: SESSION_SOURCES_CACHE_TTL_MS,
};
/** The protocol package has no types for these yet; the caller names one. */
export type UntypedMethodName = Exclude<
  MethodName,
  keyof DaemonToChildRequests
>;
type Kind = keyof typeof ttl;
type Kinds = Kind | readonly Kind[];
const contextAndStats = ['context', 'stats'] as const;
const contextEvents = new Set([
  'model_switched',
  'approval_mode_changed',
  'language_changed',
  'session_cwd_changed',
  'settings_changed',
  'extensions_changed',
  'mcp_server_changed',
  'mcp_server_added',
  'mcp_server_removed',
]);
const workspaceChanges = new Set<string>([
  control.workspaceReload,
  control.workspaceModelProvidersReload,
  control.workspaceSessionWorkflow,
  control.workspaceSkillsRefresh,
  control.workspaceMcpRestart,
  control.workspaceMcpManage,
  control.workspaceMcpInitialize,
  control.workspaceMcpReload,
  control.workspaceMcpRuntimeAdd,
  control.workspaceMcpRuntimeRemove,
  control.workspaceExtensionsRefresh,
  PERMISSIONS_SET_RULES_METHOD,
]);
export function isWorkspaceContextInvalidatingMethod(method: string): boolean {
  return workspaceChanges.has(method);
}
export function sessionStatusMutationKindsForControlMethod(
  method: string,
): readonly Kind[] | undefined {
  switch (method) {
    case SESSION_SOURCES_METHODS.upsert:
    case SESSION_SOURCES_METHODS.remove:
      return ['sources'];
    case control.sessionModelUsage:
    case control.sessionLiveTranscript:
      return ['stats'];
    case control.sessionMcpRuntimeAdd:
    case control.sessionMcpRuntimeRemove:
      return ['context'];
    default:
      return undefined;
  }
}
export function isTransientBusyStatusError(error: unknown): boolean {
  return (
    error instanceof BridgeTimeoutError || error instanceof SessionBusyError
  );
}
interface Slot {
  snapshot?: { value: unknown; at: number };
  flight?: Promise<unknown>;
}
interface ReadOptions {
  canServeStaleOnError?: (error: unknown) => boolean;
  onStaleFallback?: (info: {
    kind: Kind;
    ageMs: number;
    error: unknown;
  }) => void;
}
export class SessionStatusReadCache {
  private readonly entries = new WeakMap<object, Partial<Record<Kind, Slot>>>();
  private readonly now: () => number;
  constructor({ now = () => Date.now() }: { now?: () => number } = {}) {
    this.now = now;
  }

  async get<T>(
    key: object,
    kind: Kind,
    fetcher: () => Promise<T>,
    options?: ReadOptions,
  ): Promise<T> {
    let slots = this.entries.get(key);
    if (!slots) {
      slots = {};
      this.entries.set(key, slots);
    }
    const slot: Slot = (slots[kind] ??= {});
    const snapshot = slot.snapshot;
    if (snapshot) {
      const age = this.now() - snapshot.at;
      if (age >= 0 && age < ttl[kind])
        return structuredClone(snapshot.value as T);
    }
    // A detached slot belongs only to its original callers. Neither late
    // completion nor cleanup can touch the replacement flight.
    slot.flight ??= fetcher()
      .then(
        (value) => {
          const stored = structuredClone(value);
          slot.snapshot = { value: stored, at: this.now() };
          return stored;
        },
        (error: unknown) => {
          if (
            snapshot &&
            this.entries.get(key)?.[kind] === slot &&
            isTransientBusyStatusError(error)
          ) {
            const ageMs = this.now() - snapshot.at;
            if (
              ageMs >= 0 &&
              ageMs <= SESSION_STATUS_STALE_MAX_AGE_MS &&
              options?.canServeStaleOnError?.(error)
            ) {
              options.onStaleFallback?.({ kind, ageMs, error });
              return snapshot.value;
            }
          } else if (!isTransientBusyStatusError(error)) {
            delete slot.snapshot;
          }
          throw error;
        },
      )
      .finally(() => {
        delete slot.flight;
      });
    return structuredClone((await slot.flight) as T);
  }
  invalidate(key: object, kinds?: Kinds): void {
    if (!kinds) {
      this.entries.delete(key);
      return;
    }
    const slots = this.entries.get(key);
    if (slots)
      for (const kind of typeof kinds === 'string' ? [kinds] : kinds)
        delete slots[kind];
  }
  delete(key: object): void {
    this.entries.delete(key);
  }
  invalidateContextAndStats(key: object): void {
    this.invalidate(key, contextAndStats);
  }
  onPromptStart(key: object): void {
    this.invalidateContextAndStats(key);
  }
  onEvent(key: object, { type, data }: Omit<BridgeEvent, 'id' | 'v'>): void {
    if (!this.entries.has(key)) return;
    switch (type) {
      case 'session_closed':
      case 'session_died':
        this.delete(key);
        return;
      case 'source_changed':
        this.invalidate(key, 'sources');
        return;
      case 'session_messages_deleted':
      case 'session_rewound':
      case 'turn_complete':
      case 'turn_error':
      case 'prompt_cancelled':
        this.invalidateContextAndStats(key);
        return;
      case 'session_update': {
        const update = (
          data as
            | {
                update?: {
                  sessionUpdate?: string;
                  _meta?: Record<string, unknown>;
                };
              }
            | undefined
        )?.update;
        if (
          [
            'config_option_update',
            'current_mode_update',
            'current_model_update',
          ].includes(update?.sessionUpdate ?? '') ||
          (update?.sessionUpdate === 'session_info_update' &&
            update._meta?.['contextSummaryCount'] !== undefined)
        )
          this.invalidate(key, 'context');
        if (
          update?.sessionUpdate === 'usage_update' ||
          update?._meta?.['usage'] !== undefined
        )
          this.invalidate(key, 'stats');
        return;
      }
      default:
        if (contextEvents.has(type)) this.invalidate(key, 'context');
    }
  }
  async withInvalidation<T>(
    key: object,
    kinds: Kinds,
    fn: () => Promise<T>,
  ): Promise<T> {
    this.invalidate(key, kinds);
    try {
      return await fn();
    } finally {
      this.invalidate(key, kinds);
    }
  }
  invalidateOnSettle(promise: Promise<unknown>, key: object): Promise<void> {
    const done = () => this.invalidateContextAndStats(key);
    return promise.then(done, done);
  }
}

export interface SessionStatusReadEntryLike {
  readonly sessionId: string;
  readonly events: object;
  readonly channel: object;
  readonly connection: {
    extMethod(
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };
  readonly sourceType?: string;
  readonly managedConversationBinding?: { readonly released?: boolean };
  readonly closing: boolean;
  readonly activeWorkCloseInFlight: boolean;
  readonly workspaceChangeFence?: unknown;
}
export interface SessionStatusReadChannelLike {
  readonly channel: object;
  readonly sessionIds: ReadonlySet<string>;
  readonly harness: {
    readonly isDying: boolean;
    readonly transportFailed: boolean;
  };
}
interface Dependencies<
  E extends SessionStatusReadEntryLike,
  C extends SessionStatusReadChannelLike,
> {
  getEntry: (sessionId: string) => E | undefined;
  allEntries: () => Iterable<E>;
  getChannelInfo: (entry: E) => C | undefined;
  getTransportClosedReject: (entry: E) => Promise<never>;
  resolveTrustedClientId: (
    entry: E,
    clientId: string | undefined,
  ) => string | undefined;
  standaloneWorkingDirectoryMissingError: () => RequestError;
  defaultTimeoutMs: number;
  isChannelCondemned: (info: C) => boolean;
  isShuttingDown: () => boolean;
  isTrustedOwner?: (sessionId: string) => boolean;
  /**
   * Daemon-owned work only: queued or dispatched prompts, goal and background
   * turns, side requests, agent notifications, MCP app calls and parked
   * deferred-restore questions. Never the child's hold report, and never the
   * control plane's health-surface `entryHasActiveWork`, whose
   * `childWorkIsUnknown` term is true exactly for a child that negotiated
   * reporting and then went silent — wiring that here would let a wedged idle
   * session arm its own fallback instead of failing closed. Re-deriving a
   * narrower prompt-flag set would miss the side work that loads the same pipe.
   */
  hasDaemonOwnedWork: (entry: E) => boolean;
  isStandaloneSourceType: (sourceType: string | undefined) => boolean;
  onDiagnostic?: (line: string) => void;
  onControlRpcOutcome?: (outcome: { timedOut: boolean }) => void;
  cache?: SessionStatusReadCache;
}
export function createSessionStatusReadCoordinator<
  E extends SessionStatusReadEntryLike,
  C extends SessionStatusReadChannelLike,
>(deps: Dependencies<E, C>) {
  const cache = deps.cache ?? new SessionStatusReadCache();
  function live(sessionId: string) {
    const entry = deps.getEntry(sessionId);
    const info = entry && deps.getChannelInfo(entry);
    if (!entry || !info || info.harness.isDying)
      throw new SessionNotFoundError(sessionId);
    return { entry, info };
  }
  function unavailable(entry: E, info: C) {
    return (
      deps.isShuttingDown() ||
      entry.closing ||
      entry.activeWorkCloseInFlight ||
      entry.workspaceChangeFence !== undefined ||
      info.harness.isDying ||
      info.harness.transportFailed ||
      deps.isChannelCondemned(info) ||
      deps.isTrustedOwner?.(entry.sessionId) === false
    );
  }
  function standaloneBlocked(entry: E) {
    return (
      deps.isStandaloneSourceType(entry.sourceType) &&
      entry.managedConversationBinding?.released !== true
    );
  }
  function invalidateChannelContext(info?: C) {
    for (const entry of deps.allEntries())
      if (!info || entry.channel === info.channel)
        cache.invalidate(entry.events, 'context');
  }
  async function withChannelContextMutation<T>(
    info: C | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    invalidateChannelContext(info);
    try {
      return await fn();
    } finally {
      invalidateChannelContext(info);
    }
  }
  function requestSessionStatus<M extends keyof DaemonToChildRequests>(
    sessionId: string,
    method: M,
    params: Omit<ParamsOf<DaemonToChildRequests, M>, 'sessionId'>,
    timeoutMs?: number,
  ): Promise<ResultOf<DaemonToChildRequests, M>>;
  function requestSessionStatus<T>(
    sessionId: string,
    method: UntypedMethodName,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  async function requestSessionStatus<T>(
    sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = deps.defaultTimeoutMs,
  ): Promise<T> {
    const { entry } = live(sessionId);
    const reportOutcome = (timedOut: boolean) => {
      try {
        deps.onControlRpcOutcome?.({ timedOut });
      } catch {
        // Diagnostic hook failures must never disrupt control-plane RPCs.
      }
    };
    const call = () =>
      raceLongLived(
        withTimeout(
          entry.connection.extMethod(method, { ...params, sessionId }),
          timeoutMs,
          method,
        ),
        deps.getTransportClosedReject(entry),
      ) as Promise<T>;
    const kinds = sessionStatusMutationKindsForControlMethod(method);
    try {
      const result = await (kinds
        ? cache.withInvalidation(entry.events, kinds, call)
        : call());
      reportOutcome(false);
      return result;
    } catch (error) {
      if (error instanceof BridgeTimeoutError) {
        reportOutcome(true);
      }
      throw error;
    }
  }
  async function requestSessionSources<M extends keyof SourcesRequests>(
    sessionId: string,
    method: M,
    params: Omit<ParamsOf<SourcesRequests, M>, 'sessionId'>,
  ): Promise<Exclude<ResultOf<SourcesRequests, M>, SessionSourceFailure>> {
    const result = await requestSessionStatus(sessionId, method, params);
    const { sourceError } = result as Partial<SessionSourceFailure>;
    if (sourceError)
      throw new SessionSourceError(sourceError.code, sourceError.message);
    return result as Exclude<
      ResultOf<SourcesRequests, M>,
      SessionSourceFailure
    >;
  }
  function resolveSessionSourcesEntry(
    sessionId: string,
    clientId: string | undefined,
    requireClientId: boolean,
  ): E {
    const entry = deps.getEntry(sessionId);
    if (!entry) throw new SessionNotFoundError(sessionId);
    if (standaloneBlocked(entry))
      throw deps.standaloneWorkingDirectoryMissingError();
    const resolved = deps.resolveTrustedClientId(entry, clientId);
    if (requireClientId && !resolved)
      throw new RequestError(-32602, 'A session-bound client id is required', {
        errorKind: 'client_id_required',
      });
    return entry;
  }
  function read<T>(
    sessionId: string,
    kind: Kind,
    fetcher: () => Promise<T>,
  ): Promise<T> {
    const { entry, info } = live(sessionId);
    if (unavailable(entry, info)) {
      cache.delete(entry.events);
      return fetcher();
    }
    return cache.get(entry.events, kind, fetcher, {
      canServeStaleOnError: () => {
        if (
          deps.getEntry(sessionId) !== entry ||
          deps.getChannelInfo(entry) !== info ||
          unavailable(entry, info) ||
          (kind === 'sources' && standaloneBlocked(entry))
        )
          return false;
        for (const sid of info.sessionIds) {
          const peer = deps.getEntry(sid);
          if (peer?.channel === info.channel && deps.hasDaemonOwnedWork(peer))
            return true;
        }
        return false;
      },
      onStaleFallback: ({ ageMs }) =>
        deps.onDiagnostic?.(
          `session status stale-on-busy fallback session=${sessionId} kind=${kind} ageMs=${ageMs}`,
        ),
    });
  }
  return Object.assign(cache, {
    read,
    requestSessionStatus,
    requestSessionSources,
    resolveSessionSourcesEntry,
    invalidateChannelContext,
    withChannelContextMutation,
    withAllContextMutation: <T>(fn: () => Promise<T>) =>
      withChannelContextMutation(undefined, fn),
  });
}
