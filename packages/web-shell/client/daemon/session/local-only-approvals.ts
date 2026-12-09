/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { useOptionalDaemonWorkspace } from '../workspace/DaemonWorkspaceProvider.js';
import { isRecord } from './httpErrors.js';

/**
 * Under the `local-only` permission policy a daemon accepts approvals only
 * from its own machine. It refuses another client's vote with a 403
 * `permission_forbidden` whose reason is `remote_not_allowed`; over the ACP
 * transport the same fields arrive under `data`.
 */
export function isLocalOnlyRefusal(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 403) {
    return false;
  }
  const body = isRecord(error.body) ? error.body : undefined;
  return [body, isRecord(body?.['data']) ? body['data'] : undefined].some(
    (fields) =>
      fields?.['code'] === 'permission_forbidden' &&
      fields['reason'] === 'remote_not_allowed',
  );
}

const refused = new Set<string>();
const listeners = new Set<() => void>();

/** Remembers a request whose vote the daemon refused for that reason. */
export function noteLocalOnlyRefusal(error: unknown, requestId: string): void {
  if (!isLocalOnlyRefusal(error) || refused.has(requestId)) return;
  refused.add(requestId);
  for (const listener of listeners) listener();
}

/** Whether the daemon refused a vote on `requestId` for that reason. */
export function wasRefusedLocalOnly(requestId: string): boolean {
  return refused.has(requestId);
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
  const workspace = useOptionalDaemonWorkspace();
  const isRefused = useSyncExternalStore(
    subscribe,
    () => wasRefusedLocalOnly(requestId),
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
