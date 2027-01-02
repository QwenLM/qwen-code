/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type {
  DaemonClient,
  DaemonSessionClient,
  DaemonSessionContextStatus,
  DaemonSessionSupportedCommandsStatus,
  DaemonWorkspaceGitStatus,
  DaemonWorkspaceProvidersStatus,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonConnectionState,
  DaemonProductSessionContext,
  DaemonSessionActions,
} from './types.js';
import * as freshState from './fresh-session-state.js';

export const DEFAULT_SESSION_OPEN_CORE_GATE_TIMEOUT_MS = 150;
export const DEFAULT_SESSION_OPEN_WINDOW_MS = 400;
export const DEFAULT_SESSION_OPEN_MAX_CONCURRENT_AUXILIARY = 2;

export interface SessionOpenSchedulerOptions {
  coreGateTimeoutMs?: number;
  openWindowMs?: number;
  maxConcurrentAuxiliary?: number;
}

export interface ScheduleAuxiliaryOptions<T> {
  signal?: AbortSignal;
  bypass?: boolean;
  onCancel?: () => T;
}

export interface SessionOpenSchedulerState {
  activeOwner: object | undefined;
  phase: 'idle' | 'opening' | 'steady';
  corePending: boolean;
  paintYielded: boolean;
  queuedCount: number;
  inFlightAuxiliary: number;
}

export interface SessionOpenScheduler {
  beginOpen(owner: object, opts?: { waitForCoreTranscript?: boolean }): void;
  beginCoreTranscript(owner: object): void;
  endCoreTranscript(owner: object): void;
  cancelOwner(owner: object | undefined): void;
  cancelAll(): void;
  isCoreGatePending(owner: object): boolean;
  waitForCoreGate(owner: object): Promise<boolean>;
  runAfterCoreGate<T>(
    owner: object,
    task: () => Promise<T>,
    fallback: T,
  ): Promise<T>;
  runAfterCoreGateVoid(owner: object, task: () => void): void;
  scheduleAuxiliary<T>(
    owner: object | undefined,
    task: () => Promise<T>,
    opts?: ScheduleAuxiliaryOptions<T>,
  ): Promise<T>;
  getState(): SessionOpenSchedulerState;
}

interface QueuedAuxTask {
  start: () => void;
  cancel: () => void;
  cleanupAbort?: () => void;
}

function createCancelError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException(
      'Session open auxiliary request cancelled',
      'AbortError',
    );
  }
  const error = new Error('Session open auxiliary request cancelled');
  error.name = 'AbortError';
  return error;
}

function scheduleNextPaint(callback: () => void): () => void {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    const id = globalThis.requestAnimationFrame(() => callback());
    return () => {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id);
      }
    };
  }
  const timer = globalThis.setTimeout(callback, 0);
  return () => globalThis.clearTimeout(timer);
}

/**
 * Coordinates HTTP/1.1 connection-pool priority during the initial session-open
 * burst so core first-screen work (`GET /transcript`, SSE `GET /events`,
 * `GET /context`) is not head-of-line blocked behind auxiliary panel/metadata
 * reads, and abandoned reads from rapid session switching are cancelled before
 * touching the wire.
 */
export function createSessionOpenScheduler(
  options: SessionOpenSchedulerOptions = {},
): SessionOpenScheduler {
  const coreGateTimeoutMs = Math.max(
    0,
    options.coreGateTimeoutMs ?? DEFAULT_SESSION_OPEN_CORE_GATE_TIMEOUT_MS,
  );
  const openWindowMs = Math.max(
    0,
    options.openWindowMs ?? DEFAULT_SESSION_OPEN_WINDOW_MS,
  );
  const maxConcurrentAuxiliary = Math.max(
    1,
    Math.floor(
      options.maxConcurrentAuxiliary ??
        DEFAULT_SESSION_OPEN_MAX_CONCURRENT_AUXILIARY,
    ),
  );

  let generation = 0;
  let activeOwner: object | undefined;
  let phase: 'idle' | 'opening' | 'steady' = 'idle';
  let corePending = false;
  let paintYielded = false;
  let inFlightAuxiliary = 0;
  let draining = false;
  let coreWaiters: Array<(stillActive: boolean) => void> = [];
  let auxQueue: QueuedAuxTask[] = [];
  let cancelPaint: (() => void) | undefined;
  let coreTimer: ReturnType<typeof setTimeout> | undefined;
  let windowTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    cancelPaint?.();
    cancelPaint = undefined;
    if (coreTimer !== undefined) {
      globalThis.clearTimeout(coreTimer);
      coreTimer = undefined;
    }
    if (windowTimer !== undefined) {
      globalThis.clearTimeout(windowTimer);
      windowTimer = undefined;
    }
  };

  const flushCoreWaiters = (stillActive: boolean) => {
    if (coreWaiters.length === 0) return;
    const waiters = coreWaiters;
    coreWaiters = [];
    for (const resolve of waiters) resolve(stillActive);
  };

  const cancelQueuedTasks = () => {
    if (auxQueue.length === 0) return;
    const pending = auxQueue;
    auxQueue = [];
    for (const entry of pending) {
      entry.cleanupAbort?.();
      entry.cancel();
    }
  };

  const releaseCoreAndThen = (openGen: number, next: () => void) => {
    const hadCoreWaiters = coreWaiters.length > 0;
    flushCoreWaiters(true);
    if (hadCoreWaiters) {
      queueMicrotask(() => {
        if (generation === openGen) next();
      });
    } else {
      next();
    }
  };

  const armCoreTimer = (openGen: number) => {
    if (coreTimer !== undefined) globalThis.clearTimeout(coreTimer);
    coreTimer = globalThis.setTimeout(() => {
      if (generation !== openGen) return;
      coreTimer = undefined;
      corePending = false;
      releaseCoreAndThen(openGen, drain);
    }, coreGateTimeoutMs);
  };

  const drain = () => {
    if (draining || phase !== 'opening' || !paintYielded || corePending) return;
    draining = true;
    try {
      while (
        phase === 'opening' &&
        paintYielded &&
        !corePending &&
        inFlightAuxiliary < maxConcurrentAuxiliary &&
        auxQueue.length > 0
      ) {
        const entry = auxQueue.shift();
        if (!entry) break;
        entry.cleanupAbort?.();
        inFlightAuxiliary += 1;
        entry.start();
      }
    } finally {
      draining = false;
    }
  };

  const drainAll = () => {
    if (auxQueue.length === 0) return;
    const pending = auxQueue;
    auxQueue = [];
    for (const entry of pending) {
      entry.cleanupAbort?.();
      entry.start();
    }
  };

  const cancelAll = () => {
    generation += 1;
    activeOwner = undefined;
    phase = 'idle';
    corePending = false;
    paintYielded = false;
    inFlightAuxiliary = 0;
    clearTimers();
    flushCoreWaiters(false);
    cancelQueuedTasks();
  };

  const beginOpen = (
    owner: object,
    opts?: { waitForCoreTranscript?: boolean },
  ) => {
    generation += 1;
    const openGen = generation;
    clearTimers();
    flushCoreWaiters(false);
    cancelQueuedTasks();
    activeOwner = owner;
    phase = 'opening';
    corePending = opts?.waitForCoreTranscript === true;
    paintYielded = false;
    inFlightAuxiliary = 0;

    cancelPaint = scheduleNextPaint(() => {
      if (generation !== openGen) return;
      cancelPaint = undefined;
      paintYielded = true;
      drain();
    });

    if (corePending) {
      armCoreTimer(openGen);
    }

    windowTimer = globalThis.setTimeout(() => {
      if (generation !== openGen) return;
      windowTimer = undefined;
      if (coreTimer !== undefined) {
        globalThis.clearTimeout(coreTimer);
        coreTimer = undefined;
      }
      cancelPaint?.();
      cancelPaint = undefined;
      phase = 'steady';
      corePending = false;
      paintYielded = true;
      releaseCoreAndThen(openGen, drainAll);
    }, openWindowMs);
  };

  const beginCoreTranscript = (owner: object) => {
    if (activeOwner !== owner || phase !== 'opening' || corePending) return;
    corePending = true;
    armCoreTimer(generation);
  };

  const endCoreTranscript = (owner: object) => {
    if (activeOwner !== owner || !corePending) return;
    if (coreTimer !== undefined) {
      globalThis.clearTimeout(coreTimer);
      coreTimer = undefined;
    }
    corePending = false;
    releaseCoreAndThen(generation, drain);
  };

  const cancelOwner = (owner: object | undefined) => {
    if (!owner || activeOwner !== owner) return;
    cancelAll();
  };

  const isCoreGatePending = (owner: object) =>
    activeOwner === owner && phase === 'opening' && corePending;

  const waitForCoreGate = (owner: object): Promise<boolean> => {
    if (activeOwner !== owner) return Promise.resolve(false);
    if (!corePending || phase !== 'opening') return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      coreWaiters.push(resolve);
    });
  };

  const runAfterCoreGate = <T>(
    owner: object,
    task: () => Promise<T>,
    fallback: T,
  ): Promise<T> => {
    if (!isCoreGatePending(owner)) return task();
    return waitForCoreGate(owner).then((stillActive) =>
      stillActive ? task() : fallback,
    );
  };

  const runAfterCoreGateVoid = (owner: object, task: () => void): void => {
    if (!isCoreGatePending(owner)) {
      task();
      return;
    }
    void waitForCoreGate(owner).then((stillActive) => {
      if (stillActive) task();
    });
  };

  const scheduleAuxiliary = <T>(
    owner: object | undefined,
    task: () => Promise<T>,
    opts?: ScheduleAuxiliaryOptions<T>,
  ): Promise<T> => {
    const settleCancelled = (): Promise<T> =>
      opts?.onCancel
        ? Promise.resolve(opts.onCancel())
        : Promise.reject(createCancelError());

    if (opts?.signal?.aborted) {
      return settleCancelled();
    }
    if (
      opts?.bypass === true ||
      !owner ||
      activeOwner !== owner ||
      phase !== 'opening'
    ) {
      return task();
    }

    const entryGen = generation;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onDone = () => {
        if (generation !== entryGen) return;
        inFlightAuxiliary = Math.max(0, inFlightAuxiliary - 1);
        drain();
      };
      const entry: QueuedAuxTask = {
        start: () => {
          if (settled) {
            onDone();
            return;
          }
          if (opts?.signal?.aborted) {
            settled = true;
            if (opts.onCancel) {
              resolve(opts.onCancel());
            } else {
              reject(createCancelError());
            }
            onDone();
            return;
          }
          let result: Promise<T>;
          try {
            result = task();
          } catch (error) {
            settled = true;
            reject(error);
            onDone();
            return;
          }
          result.then(
            (value) => {
              settled = true;
              onDone();
              resolve(value);
            },
            (error) => {
              settled = true;
              onDone();
              reject(error);
            },
          );
        },
        cancel: () => {
          if (settled) return;
          settled = true;
          if (opts?.onCancel) {
            resolve(opts.onCancel());
          } else {
            reject(createCancelError());
          }
        },
      };

      if (opts?.signal) {
        const signal = opts.signal;
        const onAbort = () => {
          const index = auxQueue.indexOf(entry);
          if (index >= 0) auxQueue.splice(index, 1);
          entry.cleanupAbort = undefined;
          entry.cancel();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupAbort = () => {
          signal.removeEventListener('abort', onAbort);
          entry.cleanupAbort = undefined;
        };
      }

      auxQueue.push(entry);
      drain();
    });
  };

  return {
    beginOpen,
    beginCoreTranscript,
    endCoreTranscript,
    cancelOwner,
    cancelAll,
    isCoreGatePending,
    waitForCoreGate,
    runAfterCoreGate,
    runAfterCoreGateVoid,
    scheduleAuxiliary,
    getState: () => ({
      activeOwner,
      phase,
      corePending,
      paintYielded,
      queuedCount: auxQueue.length,
      inFlightAuxiliary,
    }),
  };
}

export interface SessionOpenActionOwner {
  session: object;
  sessionId: string;
  activePrompt: boolean;
}

export function bindSessionActions(
  actions: DaemonSessionActions,
  scheduler: SessionOpenScheduler,
  sessionRef: MutableRefObject<{ sessionId: string } | undefined>,
  hasActivePromptRef: MutableRefObject<() => boolean>,
): DaemonSessionActions {
  return wrapSessionActionsForOpenScheduling(actions, scheduler, () => {
    const session = sessionRef.current;
    return session
      ? {
          session,
          sessionId: session.sessionId,
          activePrompt: hasActivePromptRef.current(),
        }
      : undefined;
  });
}

export interface InitialSessionMetadataParams {
  readRecovery: boolean;
  canReuseSessionMetadata: boolean;
  isFreshEmptySession: boolean;
  activeWorkspaceScoped: boolean;
  prefetchGitBranch: boolean;
  skipMetadataRefreshThisIteration: boolean;
  activeProductSessionContext: DaemonProductSessionContext;
  atLoad: DaemonConnectionState;
  client: DaemonClient;
  goalStateAtLoadStart: DaemonConnectionState['goalState'];
  isConfigOwner: () => boolean;
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>;
}

export type InitialSessionMetadataResults = [
  PromiseSettledResult<DaemonWorkspaceProvidersStatus | undefined>,
  PromiseSettledResult<DaemonSessionSupportedCommandsStatus | undefined>,
  PromiseSettledResult<DaemonSessionContextStatus | undefined>,
  PromiseSettledResult<
    DaemonWorkspaceGitStatus | { branch?: string | null } | undefined
  >,
];

export function scheduleInitialMetadata(
  scheduler: SessionOpenScheduler,
  activeSession: DaemonSessionClient,
  params: InitialSessionMetadataParams,
): Promise<InitialSessionMetadataResults | undefined> {
  const contextPromise = params.readRecovery
    ? activeSession.context()
    : Promise.resolve(undefined);
  void contextPromise.catch(() => {});
  scheduler.runAfterCoreGateVoid(activeSession, () =>
    freshState.hydrateInitialSessionGoalState({
      isFreshEmptySession: params.isFreshEmptySession,
      activeSession,
      goalStateAtLoadStart: params.goalStateAtLoadStart,
      isConfigOwner: params.isConfigOwner,
      setConnection: params.setConnection,
    }),
  );
  return scheduler.runAfterCoreGate(
    activeSession,
    () => {
      const { providersPromise, gitPromise } =
        freshState.resolveInitialWorkspaceMetadataPromises({
          isFreshEmptySession: params.isFreshEmptySession,
          activeWorkspaceScoped: params.activeWorkspaceScoped,
          prefetchGitBranch: params.prefetchGitBranch,
          skipMetadataRefreshThisIteration:
            params.skipMetadataRefreshThisIteration,
          canReuseSessionMetadata: params.canReuseSessionMetadata,
          activeSession,
          activeProductSessionContext: params.activeProductSessionContext,
          atLoad: params.atLoad,
          client: params.client,
        });
      return Promise.allSettled([
        providersPromise,
        params.canReuseSessionMetadata
          ? Promise.resolve(undefined)
          : activeSession.supportedCommands(),
        contextPromise,
        gitPromise,
      ]);
    },
    undefined,
  );
}

/**
 * Thin wrapper over `DaemonSessionActions` that routes non-essential read-only
 * side-panel queries through `SessionOpenScheduler` during the initial open
 * burst while keeping user-driven actions, mutations, and active-turn recovery
 * immediate.
 */
export function wrapSessionActionsForOpenScheduling(
  actions: DaemonSessionActions,
  scheduler: SessionOpenScheduler,
  getOwner: () => SessionOpenActionOwner | undefined,
): DaemonSessionActions {
  const schedule = <T>(
    task: () => Promise<T>,
    opts?: ScheduleAuxiliaryOptions<T>,
  ): Promise<T> => {
    const owner = getOwner();
    return scheduler.scheduleAuxiliary(owner?.session, task, opts);
  };
  return {
    ...actions,
    // The initial binding can precede capability negotiation.
    get getContextUsageItem() {
      return actions.getContextUsageItem;
    },
    get getContextUsageMessages() {
      return actions.getContextUsageMessages;
    },
    listSources: (options) => schedule(() => actions.listSources(options)),
    getTasks: (opts) =>
      schedule(() => actions.getTasks(opts), {
        bypass: opts?.silent !== true,
      }),
    listAttachments: () => schedule(() => actions.listAttachments()),
    getPendingPrompts: (opts) => {
      const owner = getOwner();
      const bypass =
        !owner ||
        owner.activePrompt ||
        (opts?.sessionId !== undefined && opts.sessionId !== owner.sessionId);
      return scheduler.scheduleAuxiliary(
        owner?.session,
        () => actions.getPendingPrompts(opts),
        { bypass },
      );
    },
    getMidTurnMessages: (opts) => {
      const owner = getOwner();
      const bypass = !owner || owner.activePrompt;
      return scheduler.scheduleAuxiliary(
        owner?.session,
        () => actions.getMidTurnMessages(opts),
        {
          signal: opts?.signal,
          bypass,
          onCancel: () => undefined,
        },
      );
    },
  };
}
