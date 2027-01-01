/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { normalizeOrderKeys } from '../../sidebar-core/workspace-order-utils';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedSidebarWorkspaceOrder } from './managed-sidebar-bridge';

const STORAGE_KEY_PREFIX = 'qwen.web-shell.sidebar.managed-workspace-order:';
const EMPTY_ORDER: readonly string[] = [];

function storageKey(scope: string): string {
  return `${STORAGE_KEY_PREFIX}${scope}`;
}

export function readManagedWorkspaceOrder(scope: string): string[] {
  try {
    const raw = window.localStorage.getItem(storageKey(scope));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? normalizeOrderKeys(
          parsed.filter((item): item is string => typeof item === 'string'),
        )
      : [];
  } catch {
    return [];
  }
}

export function writeManagedWorkspaceOrder(
  scope: string,
  workspaceIds: readonly string[],
): void {
  try {
    const normalized = normalizeOrderKeys(workspaceIds);
    if (normalized.length === 0) {
      window.localStorage.removeItem(storageKey(scope));
    } else {
      window.localStorage.setItem(
        storageKey(scope),
        JSON.stringify(normalized),
      );
    }
  } catch {
    // Ignore storage quota or disabled storage errors.
  }
}

export type ManagedWorkspaceOrderHandle = ManagedSidebarWorkspaceOrder;

export function useManagedWorkspaceOrder({
  workspaceBinding,
  clientId,
  scope,
  serverSupported,
  revision,
  onError,
}: {
  workspaceBinding: ManagedAgentProvider['workspaceBinding'];
  clientId: string;
  scope: string;
  serverSupported: boolean | undefined;
  /** Bumped by the host to retry a failed read or refresh after restore. */
  revision: number;
  onError?: (error: unknown) => void;
}): ManagedWorkspaceOrderHandle {
  const serverEnabled =
    serverSupported === true &&
    typeof workspaceBinding?.getOrder === 'function' &&
    typeof workspaceBinding?.setOrder === 'function';
  const source = useMemo(
    () => ({ workspaceBinding, clientId, scope, serverSupported }),
    [workspaceBinding, clientId, scope, serverSupported],
  );
  const [state, setState] = useState<{
    source: typeof source;
    signal: AbortSignal;
    order: string[];
    loaded: boolean;
  }>();
  const [readRetry, setReadRetry] = useState(0);
  const pendingReadRef = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const activeSourceRef = useRef<typeof source | undefined>(undefined);
  const committedRef = useRef<string[]>([]);
  const saveChainRef = useRef(Promise.resolve(true));
  const saveSeqRef = useRef(0);
  const saveGenerationRef = useRef(0);
  const saveSignalsRef = useRef(new Set<AbortController>());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // Cancel any remaining in-flight saves synchronously when the hook unmounts.
  useLayoutEffect(() => {
    const signals = saveSignalsRef.current;
    return () => {
      activeSourceRef.current = undefined;
      for (const controller of signals) controller.abort();
      signals.clear();
    };
  }, []);

  useLayoutEffect(() => {
    const sameSource = activeSourceRef.current === source;
    if (!sameSource) {
      // Abort old-source saves synchronously before the new read starts so a
      // settling microtask cannot advance saveGenerationRef for the new source.
      for (const controller of saveSignalsRef.current) controller.abort();
      saveSignalsRef.current.clear();
      saveChainRef.current = Promise.resolve(true);
      saveSeqRef.current = 0;
      saveGenerationRef.current = 0;
      committedRef.current = [];
      pendingReadRef.current = false;
      activeSourceRef.current = source;
    }
    if (source.serverSupported === undefined) {
      setState(undefined);
      return;
    }
    // While a save is already in flight on the same loaded source, let the
    // save own the authoritative order instead of racing a re-read against it.
    if (
      sameSource &&
      stateRef.current?.source === source &&
      stateRef.current.loaded &&
      saveSignalsRef.current.size > 0
    ) {
      // Defer this read until the save chain settles so a restore that lands
      // mid-save still refreshes the restored rank.
      pendingReadRef.current = true;
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const saveSeq = saveSeqRef.current;
    const saveGeneration = saveGenerationRef.current;
    const retryRead = readRetry > 0;
    const previous = stateRef.current;
    const hasRetained =
      sameSource && previous?.source === source && previous.loaded;
    const retainedCommitted = hasRetained ? committedRef.current : undefined;
    if (hasRetained && retainedCommitted) {
      setState({ source, signal, order: retainedCommitted, loaded: true });
    }
    const finish = (
      order: string[],
      loaded: boolean,
      commitBaseline: boolean,
    ) => {
      if (
        signal.aborted ||
        activeSourceRef.current !== source ||
        saveSignalsRef.current.size > 0 ||
        saveSeqRef.current !== saveSeq ||
        saveGenerationRef.current !== saveGeneration
      ) {
        // A save that started after this retry read superseded its result, so
        // defer once more instead of losing the restored rank.
        if (
          retryRead &&
          !signal.aborted &&
          activeSourceRef.current === source &&
          (saveSignalsRef.current.size > 0 ||
            saveSeqRef.current !== saveSeq ||
            saveGenerationRef.current !== saveGeneration)
        ) {
          if (saveSignalsRef.current.size > 0) {
            pendingReadRef.current = true;
          } else {
            setReadRetry((value) => value + 1);
          }
        }
        return;
      }
      if (commitBaseline) committedRef.current = order;
      setState({ source, signal, order, loaded });
    };
    if (serverEnabled && source.workspaceBinding?.getOrder) {
      void source.workspaceBinding
        .getOrder({ clientId: source.clientId, signal })
        .then((ids) => finish(normalizeOrderKeys(ids), true, true))
        .catch((error) => {
          if (signal.aborted || activeSourceRef.current !== source) return;
          finish(retainedCommitted ?? [], hasRetained, false);
          if (
            saveSignalsRef.current.size === 0 &&
            saveSeqRef.current === saveSeq
          ) {
            onErrorRef.current?.(error);
          }
        });
    } else {
      finish(readManagedWorkspaceOrder(source.scope), true, true);
    }
    return () => controller.abort();
    // A new revision retries a read that failed earlier or refreshes after restore.
  }, [source, serverEnabled, revision, readRetry]);

  const current = state?.source === source ? state : undefined;
  const ready = current !== undefined;
  const signal = current?.loaded ? current.signal : undefined;
  const order = current?.order ?? EMPTY_ORDER;
  const saveOrder = useCallback(
    async (nextRaw: readonly string[]) => {
      const currentState = stateRef.current;
      if (
        activeSourceRef.current !== source ||
        !currentState?.loaded ||
        currentState.source !== source
      ) {
        return false;
      }
      const controller = new AbortController();
      const saveSignal = controller.signal;
      saveSignalsRef.current.add(controller);
      const next = normalizeOrderKeys(nextRaw);
      const saveSeq = ++saveSeqRef.current;
      const publish = (nextOrder: string[]) => {
        if (
          !saveSignal.aborted &&
          activeSourceRef.current === source &&
          saveSeqRef.current === saveSeq
        ) {
          setState({
            source,
            signal: saveSignal,
            order: nextOrder,
            loaded: true,
          });
        }
      };
      publish(next);
      const persist = saveChainRef.current.then(async () => {
        if (saveSignal.aborted || activeSourceRef.current !== source) {
          return false;
        }
        try {
          if (serverEnabled && source.workspaceBinding?.setOrder) {
            const saved = await source.workspaceBinding.setOrder(next, {
              clientId: source.clientId,
              signal: saveSignal,
            });
            if (saveSignal.aborted || activeSourceRef.current !== source) {
              return false;
            }
            committedRef.current = normalizeOrderKeys(saved);
            saveGenerationRef.current += 1;
            publish(committedRef.current);
          } else {
            writeManagedWorkspaceOrder(source.scope, next);
            committedRef.current = next;
            saveGenerationRef.current += 1;
          }
          return true;
        } catch (error) {
          if (saveSignal.aborted || activeSourceRef.current !== source) {
            return false;
          }
          publish(committedRef.current);
          // Only the newest save reports; a superseded failure is stale.
          if (saveSeqRef.current === saveSeq) onErrorRef.current?.(error);
          throw error;
        } finally {
          saveSignalsRef.current.delete(controller);
          if (
            saveSignalsRef.current.size === 0 &&
            pendingReadRef.current &&
            activeSourceRef.current === source
          ) {
            pendingReadRef.current = false;
            setReadRetry((value) => value + 1);
          }
        }
      });
      saveChainRef.current = persist.catch(() => false);
      return persist;
    },
    [source, serverEnabled],
  );

  return useMemo(
    () => ({
      scope,
      order,
      ready,
      canReorder: signal !== undefined,
      saveOrder,
    }),
    [scope, order, ready, signal, saveOrder],
  );
}
