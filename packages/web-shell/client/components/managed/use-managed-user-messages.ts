import { useCallback, useEffect, useRef, useState } from 'react';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';

export type ManagedUserMessageSnapshot =
  import('./generated/managed-agent-api').components['schemas']['UserMessageSnapshot'];
export type ManagedUserMessageCommand =
  import('./generated/managed-agent-api').components['schemas']['UserMessageCommand'];

const ACTIVE_POLL_MS = 1_000;
const IDLE_POLL_MS = 5_000;

function isDocumentHidden(): boolean {
  return (
    typeof document !== 'undefined' &&
    (document.hidden || document.visibilityState === 'hidden')
  );
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    typeof left !== 'object' ||
    left === null ||
    typeof right !== 'object' ||
    right === null
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (
      !Array.isArray(left) ||
      !Array.isArray(right) ||
      left.length !== right.length
    ) {
      return false;
    }
    for (let index = 0; index < left.length; index++) {
      if (!valuesEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  for (const key of leftKeys) {
    const rightValue = Object.prototype.hasOwnProperty.call(rightRecord, key)
      ? rightRecord[key]
      : undefined;
    if (!valuesEqual(leftRecord[key], rightValue)) return false;
  }
  for (const key of rightKeys) {
    if (
      !Object.prototype.hasOwnProperty.call(leftRecord, key) &&
      rightRecord[key] !== undefined
    ) {
      return false;
    }
  }
  return true;
}

function isQueueActive(
  snapshot: ManagedUserMessageSnapshot | undefined,
): boolean {
  return Boolean(snapshot && (snapshot.paused || snapshot.messages.length > 0));
}

export function useManagedUserMessages(
  provider: ManagedAgentProvider,
  sessionId?: string,
) {
  const [state, setState] = useState<{
    sessionId?: string;
    provider?: ManagedAgentProvider;
    snapshot?: ManagedUserMessageSnapshot;
    error?: string;
  }>({});
  const current = useRef({ sessionId, provider });
  current.current = { sessionId, provider };
  const querySequence = useRef(0);
  const latestSnapshotRef = useRef<{
    sessionId?: string;
    provider?: ManagedAgentProvider;
    snapshot?: ManagedUserMessageSnapshot;
    hasError?: boolean;
  }>({});
  const rescheduleRef = useRef<(() => void) | undefined>(undefined);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (!sessionId || !provider.userMessages) return;
      const sequence = ++querySequence.current;
      try {
        const snapshot = await provider.userMessages.query(sessionId, {
          signal,
          clientId: 'managed-user-messages',
        });
        if (
          !signal?.aborted &&
          current.current.sessionId === sessionId &&
          current.current.provider === provider &&
          sequence === querySequence.current
        ) {
          const previous = latestSnapshotRef.current;
          const unchanged =
            previous.sessionId === sessionId &&
            previous.provider === provider &&
            valuesEqual(previous.snapshot, snapshot);
          if (unchanged && !previous.hasError) {
            rescheduleRef.current?.();
            return;
          }
          const nextSnapshot = unchanged ? previous.snapshot : snapshot;
          latestSnapshotRef.current = {
            sessionId,
            provider,
            snapshot: nextSnapshot,
            hasError: false,
          };
          setState((currentState) => {
            if (
              currentState.sessionId === sessionId &&
              currentState.provider === provider &&
              valuesEqual(currentState.snapshot, snapshot)
            ) {
              return currentState.error === undefined
                ? currentState
                : { sessionId, provider, snapshot: currentState.snapshot };
            }
            return { sessionId, provider, snapshot: nextSnapshot };
          });
          rescheduleRef.current?.();
        }
      } catch {
        // A transient read failure must not discard an authoritative snapshot.
      }
    },
    [provider, sessionId],
  );
  useEffect(() => {
    if (!sessionId || !provider.userMessages) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    const pollDelay = () => {
      const latest = latestSnapshotRef.current;
      const snapshot =
        latest.sessionId === sessionId && latest.provider === provider
          ? latest.snapshot
          : undefined;
      return isQueueActive(snapshot) ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    };
    const clearTimer = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const scheduleNext = () => {
      clearTimer();
      if (controller.signal.aborted || running || isDocumentHidden()) return;
      timer = setTimeout(() => void poll(), pollDelay());
    };
    const poll = async () => {
      if (controller.signal.aborted || running || isDocumentHidden()) return;
      clearTimer();
      running = true;
      try {
        await refresh(controller.signal);
      } finally {
        running = false;
        scheduleNext();
      }
    };
    const onVisibilityChange = () => {
      if (controller.signal.aborted) return;
      if (isDocumentHidden()) {
        clearTimer();
      } else {
        clearTimer();
        void poll();
      }
    };
    rescheduleRef.current = scheduleNext;
    if (!isDocumentHidden()) {
      void poll();
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      rescheduleRef.current = undefined;
      controller.abort();
      clearTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [provider, sessionId, refresh]);
  const command = useCallback(
    async (command: ManagedUserMessageCommand, key = managedRequestId()) => {
      if (!sessionId || !provider.userMessages)
        throw new Error('User message queue unavailable');
      try {
        await provider.userMessages.command(sessionId, command, {
          idempotencyKey: key,
        });
        await refresh();
      } catch (error) {
        if (
          current.current.sessionId === sessionId &&
          current.current.provider === provider
        ) {
          const previous = latestSnapshotRef.current;
          latestSnapshotRef.current =
            previous.sessionId === sessionId && previous.provider === provider
              ? { ...previous, hasError: true }
              : { sessionId, provider, hasError: true };
          setState((state) => ({
            ...state,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
        await refresh();
        throw error;
      }
    },
    [provider, sessionId, refresh],
  );
  const snapshot =
    state.sessionId === sessionId && state.provider === provider
      ? state.snapshot
      : undefined;
  return {
    snapshot,
    supported: !!snapshot,
    error:
      state.sessionId === sessionId && state.provider === provider
        ? state.error
        : undefined,
    command,
    refresh,
  };
}
