/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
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
  /** Bumped by the host to retry a failed read. */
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
  const stateRef = useRef(state);
  stateRef.current = state;
  const committedRef = useRef<string[]>([]);
  const saveChainRef = useRef(Promise.resolve(true));
  const saveSeqRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const saveSignalsRef = useRef(new Set<AbortController>());
  const saveGenerationRef = useRef(0);

  // A revision retry only supersedes the read; a provider switch also cancels
  // any save still in flight so the old scope cannot land in the new one.
  useEffect(() => {
    const signals = saveSignalsRef.current;
    return () => {
      for (const controller of signals) controller.abort();
      signals.clear();
    };
  }, [source]);

  useLayoutEffect(() => {
    if (source.serverSupported === undefined) {
      setState(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const saveSeq = saveSeqRef.current;
    const saveGeneration = saveGenerationRef.current;
    saveChainRef.current = Promise.resolve(true);
    const previous = stateRef.current;
    // A revision retries the read. Keep the order already on screen so the
    // list neither blanks nor loses drag while the retry is in flight.
    const retained =
      previous?.source === source && previous.loaded
        ? previous.order
        : undefined;
    if (retained) setState({ source, signal, order: retained, loaded: true });
    const finish = (order: string[], loaded: boolean) => {
      // A save issued after this read started owns the order now.
      if (
        signal.aborted ||
        saveSeqRef.current !== saveSeq ||
        saveGenerationRef.current !== saveGeneration
      ) {
        return;
      }
      committedRef.current = order;
      setState({ source, signal, order, loaded });
    };
    if (serverEnabled && source.workspaceBinding?.getOrder) {
      void source.workspaceBinding
        .getOrder({ clientId: source.clientId, signal })
        .then((ids) => finish(normalizeOrderKeys(ids), true))
        .catch((error) => {
          if (signal.aborted) return;
          finish(retained ?? [], retained !== undefined);
          if (saveSeqRef.current === saveSeq) onErrorRef.current?.(error);
        });
    } else {
      finish(readManagedWorkspaceOrder(source.scope), true);
    }
    return () => controller.abort();
    // A new revision retries a read that failed earlier.
  }, [source, serverEnabled, revision]);

  const current = state?.source === source ? state : undefined;
  const ready = current !== undefined;
  const signal = current?.loaded ? current.signal : undefined;
  const order = current?.order ?? EMPTY_ORDER;
  const saveOrder = useCallback(
    async (nextRaw: readonly string[]) => {
      const currentState = stateRef.current;
      if (!currentState?.loaded || currentState.source !== source) return false;
      const controller = new AbortController();
      const saveSignal = controller.signal;
      saveSignalsRef.current.add(controller);
      const next = normalizeOrderKeys(nextRaw);
      const saveSeq = ++saveSeqRef.current;
      const publish = (order: string[]) => {
        if (!saveSignal.aborted && saveSeqRef.current === saveSeq) {
          setState({ source, signal: saveSignal, order, loaded: true });
        }
      };
      publish(next);
      const persist = saveChainRef.current.then(async () => {
        if (saveSignal.aborted) return false;
        try {
          if (serverEnabled && source.workspaceBinding?.setOrder) {
            const saved = await source.workspaceBinding.setOrder(next, {
              clientId: source.clientId,
              signal: saveSignal,
            });
            if (saveSignal.aborted) return false;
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
          if (saveSignal.aborted) return false;
          publish(committedRef.current);
          // Only the newest save reports; a superseded failure is stale.
          if (saveSeqRef.current === saveSeq) onErrorRef.current?.(error);
          throw error;
        } finally {
          saveSignalsRef.current.delete(controller);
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
