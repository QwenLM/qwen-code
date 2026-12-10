/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, useSyncExternalStore } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useOptionalWorkspaceRuntime } from './workspace-context.js';

const refusedByClient = new WeakMap<DaemonClient, Set<string>>();
const listeners = new Set<() => void>();

export const LocalOnlyApprovalClientContext = createContext<
  DaemonClient | undefined
>(undefined);

export function rememberLocalOnlyRefusal(
  client: DaemonClient,
  requestId: string,
): void {
  const refused = refusedByClient.get(client) ?? new Set<string>();
  if (refused.has(requestId)) return;
  refused.add(requestId);
  refusedByClient.set(client, refused);
  for (const listener of listeners) listener();
}

export function wasRefusedLocalOnly(
  client: DaemonClient,
  requestId: string,
): boolean {
  return refusedByClient.get(client)?.has(requestId) ?? false;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    /^127\./.test(hostname)
  );
}

/**
 * `refused` once the daemon refused a vote on this request from here;
 * `expected` while its policy is `local-only` and this page reaches it by a
 * non-loopback address. The address is only a hint: a proxy on the daemon's
 * machine still counts as local, so the refusal is what settles it.
 */
export function useLocalOnlyApproval(
  requestId: string,
): 'refused' | 'expected' | undefined {
  const workspace = useOptionalWorkspaceRuntime();
  const client = useContext(LocalOnlyApprovalClientContext);
  const isRefused = useSyncExternalStore(
    subscribe,
    () => client !== undefined && wasRefusedLocalOnly(client, requestId),
    () => false,
  );
  if (isRefused) return 'refused';
  if (workspace?.capabilities?.policy?.permission !== 'local-only') {
    return undefined;
  }
  const { hostname } = new URL(
    workspace.baseUrl || window.location.href,
    window.location.href,
  );
  return isLoopbackHost(hostname) ? undefined : 'expected';
}
