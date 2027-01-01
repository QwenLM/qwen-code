/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { SessionShellHistoryParams } from '@qwen-code/acp-protocol/child/families/context-status.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  createUserMessage,
  isChainParticipant,
  type Message,
} from '@qwen-code/core';
import {
  asWireRecord,
  protocolEntry,
  type ProtocolHandlerEntry,
} from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export interface ShellHistoryFileReadState {
  dump(): unknown;
  load(entries: unknown): void;
}

export interface ShellHistoryRunner {
  getMessages(): readonly Message[];
  replaceMessages(messages: readonly Message[]): void;
  getFileReadState?(): ShellHistoryFileReadState | undefined;
}

export interface ShellHistoryWriter {
  recordMessages(
    messages: readonly Message[],
    startingParentUuidHint?: string | null,
    options?: { immediate?: boolean },
  ): Promise<string | null>;
  close(): Promise<void>;
}

export interface SessionShellHistoryHost {
  isLive(sessionId: string): boolean;
  isBusy(sessionId: string): boolean;
  /**
   * True when the kernel turn loop or command queue is still active
   * (excluding the single incoming foreground prompt waiting to start).
   * Defaults to `isBusy`.
   */
  isKernelBusy?(sessionId: string): boolean;
  /**
   * True when another foreground prompt besides the incoming one is active.
   */
  hasOtherActivePrompt?(sessionId: string): boolean;
  ensureRunner(sessionId: string): Promise<ShellHistoryRunner>;
  isPersistenceEnabled(sessionId: string): boolean;
  getTranscriptPath(sessionId: string): string | undefined;
  acquireExistingWriter(
    sessionId: string,
    filePath: string,
  ): Promise<ShellHistoryWriter | undefined>;
}

export interface SessionShellHistoryController {
  handlers(): readonly [
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionShellHistory>,
  ];
  handle(
    params: SessionShellHistoryParams,
  ): Promise<{ sessionId: string; injected: true }>;
  onTurnSettled(sessionId: string): void;
  onTurnResult(sessionId: string): void;
  onCancel(sessionId: string): void;
  flushBeforePrompt(
    sessionId: string,
    isCancelled?: () => boolean,
  ): Promise<'flushed' | 'cancelled' | 'deferred'> | undefined;
  flushAfterPrompt(sessionId: string): Promise<void> | undefined;
  beginRewind(sessionId: string): Promise<void>;
  endRewind(sessionId: string): void;
  onRewound(sessionId: string): void;
  hasPending(sessionId: string): boolean;
  flushBeforeClose(
    sessionId: string,
    options?: {
      throwOnError?: boolean;
      waitForIdle?: boolean;
      maxWaitMs?: number;
    },
  ): Promise<void>;
  cleanupSession(sessionId: string): void;
}

interface PendingEntry {
  readonly message: Message;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface IdleWaiter {
  wake(): void;
  cancel(): void;
}

interface SessionShellHistoryState {
  generation: number;
  pending: PendingEntry[];
  flushPromise: Promise<void> | undefined;
  rewinding: boolean;
  flushingForPrompt: boolean;
  resultSettleTimer: ReturnType<typeof setTimeout> | undefined;
  idleWaiters: Set<IdleWaiter>;
}

const noop = () => {};
const KERNEL_IDLE_WAIT_MAX_MS = 5_000;
const KERNEL_IDLE_FALLBACK_TICK_MS = 50;

export function formatShellHistoryText(
  command: string,
  output: string,
): string {
  return `I ran the following shell command:\n\`\`\`sh\n${command}\n\`\`\`\n\nThis produced the following result:\n\`\`\`\n${output}\n\`\`\``;
}

function restoreFileReadState(
  runner: ShellHistoryRunner,
  snapshot: unknown,
): void {
  if (snapshot === undefined) return;
  runner.getFileReadState?.()?.load?.(snapshot);
}

function settleDeferredEntries(entries: readonly PendingEntry[]): void {
  for (const entry of entries) {
    entry.resolve();
    entry.resolve = noop;
    entry.reject = noop;
  }
}

export function createSessionShellHistoryController(
  host: SessionShellHistoryHost,
): SessionShellHistoryController {
  const states = new Map<string, SessionShellHistoryState>();

  const stateFor = (sessionId: string): SessionShellHistoryState => {
    let state = states.get(sessionId);
    if (!state) {
      state = {
        generation: 0,
        pending: [],
        flushPromise: undefined,
        rewinding: false,
        flushingForPrompt: false,
        resultSettleTimer: undefined,
        idleWaiters: new Set(),
      };
      states.set(sessionId, state);
    }
    return state;
  };

  const clearResultSettleTimer = (state: SessionShellHistoryState): void => {
    if (state.resultSettleTimer !== undefined) {
      clearTimeout(state.resultSettleTimer);
      state.resultSettleTimer = undefined;
    }
  };

  const wakeIdleWaiters = (state: SessionShellHistoryState): void => {
    for (const waiter of state.idleWaiters) {
      waiter.wake();
    }
  };

  const cancelIdleWaiters = (state: SessionShellHistoryState): void => {
    for (const waiter of state.idleWaiters) {
      waiter.cancel();
    }
  };

  const isBusyNow = (
    sessionId: string,
    state: SessionShellHistoryState,
  ): boolean =>
    state.flushingForPrompt
      ? host.hasOtherActivePrompt?.(sessionId) === true ||
        (host.isKernelBusy
          ? host.isKernelBusy(sessionId)
          : host.isBusy(sessionId))
      : host.isBusy(sessionId);

  const isDeferred = (
    sessionId: string,
    state: SessionShellHistoryState,
  ): boolean => state.rewinding || isBusyNow(sessionId, state);

  const waitForKernelIdle = async (
    sessionId: string,
    state: SessionShellHistoryState,
    options?: {
      isCancelled?: () => boolean;
      abortOnCancel?: boolean;
      maxWaitMs?: number;
    },
  ): Promise<'idle' | 'cancelled' | 'timeout'> => {
    const isCancelled = options?.isCancelled;
    const abortOnCancel = options?.abortOnCancel !== false;
    const waitBudgetMs = Math.max(
      0,
      options?.maxWaitMs ?? KERNEL_IDLE_WAIT_MAX_MS,
    );
    const deadline = Date.now() + waitBudgetMs;
    let cancelledBySignal = false;
    while (
      states.get(sessionId) === state &&
      host.isLive(sessionId) &&
      !state.rewinding &&
      host.hasOtherActivePrompt?.(sessionId) !== true &&
      isBusyNow(sessionId, state)
    ) {
      if (cancelledBySignal || isCancelled?.()) {
        return 'cancelled';
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return 'timeout';
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          state.idleWaiters.delete(waiter);
          resolve();
        };
        const waiter: IdleWaiter = {
          wake: finish,
          cancel: abortOnCancel
            ? () => {
                cancelledBySignal = true;
                finish();
              }
            : noop,
        };
        state.idleWaiters.add(waiter);
        const timer = setTimeout(
          finish,
          Math.min(KERNEL_IDLE_FALLBACK_TICK_MS, remaining),
        );
        timer.unref?.();
      });
      if (cancelledBySignal || isCancelled?.()) {
        return 'cancelled';
      }
    }
    return cancelledBySignal || isCancelled?.() ? 'cancelled' : 'idle';
  };

  const scheduleFlush = (sessionId: string): Promise<void> => {
    const state = states.get(sessionId);
    if (!state) return Promise.resolve();
    if (state.flushPromise) return state.flushPromise;
    if (state.pending.length === 0 || isDeferred(sessionId, state)) {
      if (isDeferred(sessionId, state)) {
        settleDeferredEntries(state.pending);
      }
      return Promise.resolve();
    }

    const run = (async () => {
      while (state.pending.length > 0) {
        if (!host.isLive(sessionId)) {
          settleDeferredEntries(state.pending);
          return;
        }
        if (isDeferred(sessionId, state)) {
          settleDeferredEntries(state.pending);
          return;
        }
        const gen = state.generation;
        let runner: ShellHistoryRunner;
        try {
          runner = await host.ensureRunner(sessionId);
        } catch (error) {
          if (!host.isLive(sessionId) || state.generation !== gen) {
            settleDeferredEntries(state.pending);
            return;
          }
          const failed = state.pending.splice(0);
          for (const entry of failed) {
            entry.reject(error);
            entry.resolve = noop;
            entry.reject = noop;
          }
          throw error;
        }
        if (!host.isLive(sessionId) || state.generation !== gen) {
          settleDeferredEntries(state.pending);
          return;
        }
        if (isDeferred(sessionId, state)) {
          settleDeferredEntries(state.pending);
          return;
        }
        const persistenceEnabled = host.isPersistenceEnabled(sessionId);
        const filePath = persistenceEnabled
          ? host.getTranscriptPath(sessionId)
          : undefined;
        let writer: ShellHistoryWriter | undefined;
        try {
          writer = filePath
            ? await host.acquireExistingWriter(sessionId, filePath)
            : undefined;
        } catch (error) {
          if (!host.isLive(sessionId) || state.generation !== gen) {
            settleDeferredEntries(state.pending);
            return;
          }
          const failed = state.pending.splice(0);
          for (const entry of failed) {
            entry.reject(error);
            entry.resolve = noop;
            entry.reject = noop;
          }
          throw error;
        }
        try {
          if (!host.isLive(sessionId) || state.generation !== gen) {
            settleDeferredEntries(state.pending);
            return;
          }
          if (isDeferred(sessionId, state)) {
            settleDeferredEntries(state.pending);
            return;
          }
          if (persistenceEnabled && filePath && !writer) {
            const error = new Error('History recording writer is unavailable');
            const failed = state.pending.splice(0);
            for (const entry of failed) {
              entry.reject(error);
              entry.resolve = noop;
              entry.reject = noop;
            }
            throw error;
          }
          const batchEntries = state.pending.splice(0);
          if (batchEntries.length === 0) return;
          const batch = batchEntries.map((entry) => entry.message);
          const batchUuids = new Set(batch.map((entry) => entry.uuid));
          const previousMessages = [...runner.getMessages()];
          const parent =
            previousMessages.findLast(isChainParticipant)?.uuid ?? null;
          // Preserve live fileReadState across replaceMessages so Read dedup
          // (readMtimeMs) and non-Read baselines (Bash/seedReadState) survive.
          const savedFileReadState = runner.getFileReadState?.()?.dump?.();
          runner.replaceMessages([...previousMessages, ...batch]);
          restoreFileReadState(runner, savedFileReadState);
          if (writer) {
            try {
              await writer.recordMessages(batch, parent, { immediate: true });
            } catch (error) {
              if (
                host.isLive(sessionId) &&
                state.generation === gen &&
                !isDeferred(sessionId, state)
              ) {
                const current = runner.getMessages();
                const filtered = current.filter(
                  (msg) => !batchUuids.has(msg.uuid),
                );
                if (filtered.length !== current.length) {
                  const latestFileReadState = runner
                    .getFileReadState?.()
                    ?.dump?.();
                  runner.replaceMessages(filtered);
                  restoreFileReadState(
                    runner,
                    latestFileReadState ?? savedFileReadState,
                  );
                }
              }
              for (const entry of batchEntries) {
                entry.reject(error);
                entry.resolve = noop;
                entry.reject = noop;
              }
              throw error;
            }
          }
          for (const entry of batchEntries) {
            entry.resolve();
            entry.resolve = noop;
            entry.reject = noop;
          }
        } finally {
          await writer?.close();
        }
      }
    })().finally(() => {
      if (state.flushPromise === run) {
        state.flushPromise = undefined;
      }
      if (
        states.get(sessionId) === state &&
        state.pending.length > 0 &&
        host.isLive(sessionId) &&
        !isDeferred(sessionId, state)
      ) {
        void scheduleFlush(sessionId).catch(() => {});
      }
    });

    state.flushPromise = run;
    return run;
  };

  const handle = async (
    params: SessionShellHistoryParams,
  ): Promise<{ sessionId: string; injected: true }> => {
    const raw = asWireRecord(params);
    const rawSessionId = raw['sessionId'];
    if (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const sessionId = normalizeSessionId(rawSessionId);

    const command = raw['command'];
    if (typeof command !== 'string') {
      throw RequestError.invalidParams(undefined, 'Invalid or missing command');
    }

    const rawOutput = raw['output'];
    if (rawOutput !== undefined && typeof rawOutput !== 'string') {
      throw RequestError.invalidParams(undefined, 'Invalid output');
    }
    const output = rawOutput ?? '';

    const rawExitCode = raw['exitCode'];
    if (
      rawExitCode !== undefined &&
      rawExitCode !== null &&
      (typeof rawExitCode !== 'number' || !Number.isFinite(rawExitCode))
    ) {
      throw RequestError.invalidParams(undefined, 'Invalid exitCode');
    }

    if (!host.isLive(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found: ${sessionId}`,
      );
    }

    const text = formatShellHistoryText(command, output);
    // Block-array content keeps countCompletedTurns() from counting this meta
    // record as a user turn, preserving isInitialTurn on empty sessions.
    const message = createUserMessage([{ type: 'text', text }], {
      isMeta: true,
    });

    const state = stateFor(sessionId);

    // Bridge calls this with a bounded timeout (default 10s), so when a turn or
    // rewind is active we queue the record and flush it once the session settles.
    if (isDeferred(sessionId, state)) {
      state.pending.push({ message, resolve: noop, reject: noop });
      return { sessionId, injected: true };
    }

    let resolveEntry!: () => void;
    let rejectEntry!: (error: unknown) => void;
    const entryDone = new Promise<void>((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    const entry: PendingEntry = {
      message,
      resolve: resolveEntry,
      reject: rejectEntry,
    };
    state.pending.push(entry);

    void scheduleFlush(sessionId).catch(noop);

    await entryDone;
    return { sessionId, injected: true };
  };

  return {
    handlers: () =>
      [
        protocolEntry(SERVE_CONTROL_EXT_METHODS.sessionShellHistory, handle),
      ] as const,
    handle,
    onTurnSettled(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state) return;
      clearResultSettleTimer(state);
      wakeIdleWaiters(state);
      if (state.pending.length === 0) return;
      if (!host.isLive(sessionId) || isDeferred(sessionId, state)) return;
      void scheduleFlush(sessionId).catch(() => {});
    },
    onTurnResult(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state || state.pending.length === 0) return;
      const attempt = (remainingChecks: number) => {
        if (states.get(sessionId) !== state || state.pending.length === 0) {
          return;
        }
        if (!host.isLive(sessionId)) return;
        if (!isDeferred(sessionId, state)) {
          clearResultSettleTimer(state);
          wakeIdleWaiters(state);
          void scheduleFlush(sessionId).catch(() => {});
          return;
        }
        if (remainingChecks <= 0) return;
        clearResultSettleTimer(state);
        state.resultSettleTimer = setTimeout(() => {
          state.resultSettleTimer = undefined;
          attempt(remainingChecks - 1);
        }, 25);
        state.resultSettleTimer.unref?.();
      };
      queueMicrotask(() => attempt(4));
    },
    onCancel(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state) return;
      cancelIdleWaiters(state);
    },
    flushBeforePrompt(rawSessionId, isCancelled) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state) return undefined;
      if (
        state.rewinding ||
        host.hasOtherActivePrompt?.(sessionId) === true ||
        (!state.flushPromise && state.pending.length === 0)
      ) {
        return undefined;
      }
      return (async (): Promise<'flushed' | 'cancelled' | 'deferred'> => {
        state.flushingForPrompt = true;
        try {
          if (
            state.pending.length > 0 &&
            host.isLive(sessionId) &&
            !state.rewinding &&
            isBusyNow(sessionId, state)
          ) {
            const waitOutcome = await waitForKernelIdle(sessionId, state, {
              isCancelled,
            });
            if (waitOutcome === 'cancelled') {
              return 'cancelled';
            }
          }
          if (isCancelled?.()) return 'cancelled';
          if (state.flushPromise) {
            await state.flushPromise.catch(() => {});
          }
          while (
            states.get(sessionId) === state &&
            state.pending.length > 0 &&
            host.isLive(sessionId) &&
            !isCancelled?.() &&
            !isDeferred(sessionId, state)
          ) {
            await scheduleFlush(sessionId).catch(() => {});
          }
          if (isCancelled?.()) return 'cancelled';
          if (
            states.get(sessionId) === state &&
            host.isLive(sessionId) &&
            (state.pending.length > 0 || state.flushPromise !== undefined)
          ) {
            return 'deferred';
          }
          return 'flushed';
        } finally {
          state.flushingForPrompt = false;
        }
      })();
    },
    flushAfterPrompt(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state) return undefined;
      clearResultSettleTimer(state);
      wakeIdleWaiters(state);
      if (
        (!state.flushPromise && state.pending.length === 0) ||
        isDeferred(sessionId, state)
      ) {
        return undefined;
      }
      return (async () => {
        if (state.flushPromise) {
          await state.flushPromise.catch(() => {});
        }
        while (
          states.get(sessionId) === state &&
          state.pending.length > 0 &&
          host.isLive(sessionId) &&
          !isDeferred(sessionId, state)
        ) {
          await scheduleFlush(sessionId).catch(() => {});
        }
      })();
    },
    async beginRewind(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = stateFor(sessionId);
      state.rewinding = true;
      settleDeferredEntries(state.pending);
      wakeIdleWaiters(state);
      if (state.flushPromise) {
        await state.flushPromise.catch(() => {});
      }
    },
    endRewind(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state) return;
      state.rewinding = false;
      if (
        state.pending.length > 0 &&
        host.isLive(sessionId) &&
        !isBusyNow(sessionId, state)
      ) {
        void scheduleFlush(sessionId).catch(() => {});
      }
    },
    onRewound(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state) return;
      state.generation += 1;
      settleDeferredEntries(state.pending);
      state.pending.length = 0;
      wakeIdleWaiters(state);
    },
    hasPending(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      return Boolean(state && (state.pending.length > 0 || state.flushPromise));
    },
    async flushBeforeClose(rawSessionId, options) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state) return;
      const throwOnError = options?.throwOnError === true;
      let waitOutcome: 'idle' | 'cancelled' | 'timeout' | undefined;
      if (
        options?.waitForIdle === true &&
        state.pending.length > 0 &&
        host.isLive(sessionId) &&
        !state.rewinding &&
        isBusyNow(sessionId, state)
      ) {
        waitOutcome = await waitForKernelIdle(sessionId, state, {
          abortOnCancel: false,
          ...(options.maxWaitMs !== undefined
            ? { maxWaitMs: options.maxWaitMs }
            : {}),
        });
      }
      if (state.flushPromise) {
        if (throwOnError) {
          await state.flushPromise;
        } else {
          await state.flushPromise.catch(() => {});
        }
      }
      while (
        states.get(sessionId) === state &&
        state.pending.length > 0 &&
        host.isLive(sessionId) &&
        !isDeferred(sessionId, state)
      ) {
        if (throwOnError) {
          await scheduleFlush(sessionId);
        } else {
          await scheduleFlush(sessionId).catch(() => {});
        }
      }
      if (
        options?.waitForIdle === true &&
        states.get(sessionId) === state &&
        host.isLive(sessionId) &&
        (state.pending.length > 0 || state.flushPromise !== undefined)
      ) {
        throw new Error(
          waitOutcome === 'timeout'
            ? 'Timed out waiting for session to become idle before flushing shell history'
            : 'Pending shell history could not be flushed before session close',
        );
      }
    },
    cleanupSession(rawSessionId) {
      const sessionId = normalizeSessionId(rawSessionId);
      const state = states.get(sessionId);
      if (!state) return;
      clearResultSettleTimer(state);
      state.generation += 1;
      settleDeferredEntries(state.pending);
      state.pending.length = 0;
      state.rewinding = false;
      state.flushingForPrompt = false;
      wakeIdleWaiters(state);
      states.delete(sessionId);
    },
  };
}
