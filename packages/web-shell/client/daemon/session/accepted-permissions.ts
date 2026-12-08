/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonEvent,
  DaemonTranscriptStore,
  PermissionResponse,
} from '@qwen-code/sdk/daemon';

export interface AcceptedPermissionEntry {
  sessionId: string;
  requestId: string;
  outcome: string;
  voterClientId?: string;
}

export interface AcceptedPermissionCleanupContext {
  sessionId: string | undefined;
  currentSessionId: string | undefined;
  ownsCurrentSession: boolean;
  ownsEmptyState: boolean;
  keepSession: boolean;
}

export interface AcceptedPermissionTracker {
  record: (entry: AcceptedPermissionEntry) => boolean;
  isPartialVote: (sessionId: string, requestId: string) => boolean;
  clearRequest: (sessionId: string, requestId: string) => void;
  observeEvent: (sessionId: string, event: DaemonEvent) => void;
  reconcile: (
    sessionId: string,
    store: Pick<DaemonTranscriptStore, 'getSnapshot' | 'dispatch'>,
  ) => number;
  clearSession: (sessionId?: string) => void;
  clearOnCleanup: (context: AcceptedPermissionCleanupContext) => void;
}

export function isConsensusPermissionPolicy(
  capabilities: DaemonCapabilities | undefined,
): boolean {
  return capabilities?.policy?.permission === 'consensus';
}

export function formatPermissionResponseOutcome(
  response: PermissionResponse,
): string {
  return response.outcome.outcome === 'selected'
    ? `selected:${response.outcome.optionId}`
    : 'cancelled';
}

export function hasPendingPermissionInStore(
  store: Pick<DaemonTranscriptStore, 'getSnapshot'>,
  requestId: string,
): boolean {
  return store
    .getSnapshot()
    .blocks.some(
      (block) =>
        block.kind === 'permission' &&
        block.requestId === requestId &&
        block.resolved === undefined,
    );
}

export function resolvePendingPermissionInStore(
  store: Pick<DaemonTranscriptStore, 'getSnapshot' | 'dispatch'>,
  entry: AcceptedPermissionEntry,
): boolean {
  if (!hasPendingPermissionInStore(store, entry.requestId)) return false;
  store.dispatch({
    type: 'permission.resolved',
    requestId: entry.requestId,
    outcome: entry.outcome,
    ...(entry.voterClientId ? { voterClientId: entry.voterClientId } : {}),
  });
  return true;
}

function permissionKey(sessionId: string, requestId: string): string {
  return `${sessionId}\0${requestId}`;
}

function extractPermissionEventRequestId(
  event: DaemonEvent,
): string | undefined {
  if (!event.data || typeof event.data !== 'object') return undefined;
  const requestId = (event.data as { requestId?: unknown }).requestId;
  return typeof requestId === 'string' && requestId.length > 0
    ? requestId
    : undefined;
}

/**
 * Tracks permission responses accepted by HTTP (`POST /session/:id/permission/:requestId`)
 * while an SSE stream is active so that if the stream drops before delivering
 * `permission_resolved`, the local transcript still reconciles instead of leaving
 * AskUserQuestion / ToolApproval permanently locked in a submitting state.
 * Consensus partial votes are excluded so quorum-pending cards stay open.
 */
export function createAcceptedPermissionTracker(): AcceptedPermissionTracker {
  const pending = new Map<string, AcceptedPermissionEntry>();
  const partialVotes = new Set<string>();

  return {
    record(entry) {
      const key = permissionKey(entry.sessionId, entry.requestId);
      if (entry.outcome === 'cancelled') {
        partialVotes.delete(key);
        pending.set(key, entry);
        return true;
      }
      if (partialVotes.has(key)) return false;
      pending.set(key, entry);
      return true;
    },

    isPartialVote(sessionId, requestId) {
      return partialVotes.has(permissionKey(sessionId, requestId));
    },

    clearRequest(sessionId, requestId) {
      const key = permissionKey(sessionId, requestId);
      pending.delete(key);
      partialVotes.delete(key);
    },

    observeEvent(sessionId, event) {
      if (event.type === 'permission_partial_vote') {
        const requestId = extractPermissionEventRequestId(event);
        if (!requestId) return;
        const key = permissionKey(sessionId, requestId);
        // An HTTP-accepted cancel is authoritative on the server; an earlier
        // in-flight partial-vote frame arriving on the SSE socket must not erase it.
        if (pending.get(key)?.outcome === 'cancelled') return;
        pending.delete(key);
        partialVotes.add(key);
        return;
      }
      if (
        event.type === 'permission_resolved' ||
        event.type === 'permission_already_resolved'
      ) {
        const requestId = extractPermissionEventRequestId(event);
        if (!requestId) return;
        const key = permissionKey(sessionId, requestId);
        pending.delete(key);
        partialVotes.delete(key);
      }
    },

    reconcile(sessionId, store) {
      let resolvedCount = 0;
      for (const [key, entry] of [...pending.entries()]) {
        if (entry.sessionId !== sessionId) continue;
        pending.delete(key);
        if (resolvePendingPermissionInStore(store, entry)) {
          resolvedCount += 1;
        }
      }
      return resolvedCount;
    },

    clearSession(sessionId) {
      if (sessionId === undefined) {
        pending.clear();
        partialVotes.clear();
        return;
      }
      const prefix = `${sessionId}\0`;
      for (const key of [...pending.keys()]) {
        if (key.startsWith(prefix)) pending.delete(key);
      }
      for (const key of [...partialVotes]) {
        if (key.startsWith(prefix)) partialVotes.delete(key);
      }
    },

    clearOnCleanup(context) {
      if (context.keepSession) return;
      if (context.sessionId === undefined) {
        if (context.ownsEmptyState) this.clearSession();
        return;
      }
      if (
        context.ownsCurrentSession ||
        context.currentSessionId !== context.sessionId
      ) {
        this.clearSession(context.sessionId);
      }
    },
  };
}
