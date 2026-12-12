/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { AcpSessionBridge } from './acp-session-bridge.js';

export const DEFAULT_SUB_SESSION_PREPARE_TIMEOUT_MS = 10_000;

export type SubSessionPrepareErrorCode =
  | 'prepare_timeout'
  | 'prepare_client_disconnected'
  | 'prepare_aborted'
  | 'prepare_no_subscriber'
  | 'prepare_limit_exceeded';

const SUB_SESSION_PREPARE_ERROR_STATUS: Record<
  SubSessionPrepareErrorCode,
  409 | 429 | 504
> = {
  prepare_timeout: 504,
  prepare_limit_exceeded: 429,
  prepare_client_disconnected: 409,
  prepare_aborted: 409,
  prepare_no_subscriber: 409,
};

export function subSessionPrepareErrorStatus(
  code: SubSessionPrepareErrorCode,
): 409 | 429 | 504 {
  return SUB_SESSION_PREPARE_ERROR_STATUS[code];
}

export class SubSessionPrepareError extends Error {
  readonly code: SubSessionPrepareErrorCode;

  constructor(code: SubSessionPrepareErrorCode, message: string) {
    super(message);
    this.name = 'SubSessionPrepareError';
    this.code = code;
  }
}

export interface SubSessionPrepareRequestEventData {
  sessionId: string;
  requestId: string;
  parentSessionId: string;
  childSessionId: string;
  workspaceCwd: string;
  parentWorkspaceCwd: string;
}

export type SubSessionPrepareAckAction = 'ready' | 'abort';

export type SubSessionPrepareAckResult =
  | { ok: true; acknowledged: true; action: SubSessionPrepareAckAction }
  | {
      ok: false;
      status: 403 | 404;
      code: 'forbidden_prepare_client' | 'prepare_request_not_found';
      error: string;
    };

export interface SubSessionPrepareParams {
  parentBridge: AcpSessionBridge;
  parentWorkspaceCwd: string;
  parentSessionId: string;
  ownerClientId: string | undefined;
  childSessionId: string;
  childWorkspaceCwd: string;
  timeoutMs?: number;
  maxPendingPerSession?: number;
  signal?: AbortSignal;
}

export interface SubSessionPrepareCoordinator {
  register(workspaceCwd: string, parentSessionId: string): { enabled: true };
  unregister(
    workspaceCwd: string,
    parentSessionId: string,
    ownerClientId: string,
  ): { enabled: false; removed: boolean };
  hasRegistration(workspaceCwd: string, parentSessionId: string): boolean;
  activeStreamConnect(
    workspaceCwd: string,
    sessionId: string,
    clientId: string,
  ): void;
  activeStreamDisconnect(
    workspaceCwd: string,
    sessionId: string,
    clientId: string,
  ): void;
  handleClientDetached(
    workspaceCwd: string,
    sessionId: string,
    clientId: string,
  ): void;
  handleSessionClosed(workspaceCwd: string, sessionId: string): void;
  handleWorkspaceClosed(workspaceCwd: string): void;
  acknowledge(params: {
    workspaceCwd: string;
    parentSessionId: string;
    requestId: string;
    clientId: string;
    action: SubSessionPrepareAckAction;
    reason?: string;
  }): SubSessionPrepareAckResult;
  prepare(params: SubSessionPrepareParams): Promise<void>;
}

interface PendingPrepare {
  requestId: string;
  sessionKey: string;
  workspaceCwd: string;
  parentSessionId: string;
  ownerClientId: string;
  resolve: () => void;
  reject: (err: Error) => void;
}

function makeSessionKey(workspaceCwd: string, sessionId: string): string {
  return `${workspaceCwd}\0${sessionId}`;
}

function makeStreamKey(
  workspaceCwd: string,
  sessionId: string,
  clientId: string,
): string {
  return `${workspaceCwd}\0${sessionId}\0${clientId}`;
}

export interface CreateSubSessionPrepareCoordinatorOptions {
  /** Optional default per-session pending prepare cap; omitted or <= 0 means unbounded. */
  maxPendingPerSession?: number;
  /**
   * When true, require an active SSE or ACP stream owned by `ownerClientId`
   * before dispatching `sub_session_prepare` so unrelated observers on the
   * same parent session cannot satisfy delivery.
   */
  requireActiveOwnerStream?: boolean;
}

export function createSubSessionPrepareCoordinator(
  coordinatorOpts?: CreateSubSessionPrepareCoordinatorOptions,
): SubSessionPrepareCoordinator {
  const registrations = new Set<string>();
  const pendingByRequestId = new Map<string, PendingPrepare>();
  const pendingBySession = new Map<string, Set<PendingPrepare>>();
  const activeStreams = new Map<string, number>();

  const removePending = (entry: PendingPrepare): void => {
    pendingByRequestId.delete(entry.requestId);
    const set = pendingBySession.get(entry.sessionKey);
    if (set) {
      set.delete(entry);
      if (set.size === 0) {
        pendingBySession.delete(entry.sessionKey);
      }
    }
  };

  const rejectSessionPendingForClient = (
    workspaceCwd: string,
    sessionId: string,
    clientId: string,
    message: string,
  ): void => {
    const key = makeSessionKey(workspaceCwd, sessionId);
    const set = pendingBySession.get(key);
    if (!set || set.size === 0) return;
    for (const entry of [...set]) {
      if (entry.ownerClientId !== clientId) continue;
      removePending(entry);
      entry.reject(
        new SubSessionPrepareError('prepare_client_disconnected', message),
      );
    }
  };

  return {
    register(workspaceCwd, parentSessionId) {
      registrations.add(makeSessionKey(workspaceCwd, parentSessionId));
      return { enabled: true };
    },

    unregister(workspaceCwd, parentSessionId, ownerClientId) {
      const key = makeSessionKey(workspaceCwd, parentSessionId);
      if (!registrations.delete(key)) {
        return { enabled: false, removed: false };
      }
      rejectSessionPendingForClient(
        workspaceCwd,
        parentSessionId,
        ownerClientId,
        'Originating client unregistered sub-session preparation.',
      );
      return { enabled: false, removed: true };
    },

    hasRegistration(workspaceCwd, parentSessionId) {
      return registrations.has(makeSessionKey(workspaceCwd, parentSessionId));
    },

    activeStreamConnect(workspaceCwd, sessionId, clientId) {
      const key = makeStreamKey(workspaceCwd, sessionId, clientId);
      activeStreams.set(key, (activeStreams.get(key) ?? 0) + 1);
    },

    activeStreamDisconnect(workspaceCwd, sessionId, clientId) {
      const key = makeStreamKey(workspaceCwd, sessionId, clientId);
      const count = activeStreams.get(key);
      if (count === undefined) return;
      if (count <= 1) {
        activeStreams.delete(key);
        rejectSessionPendingForClient(
          workspaceCwd,
          sessionId,
          clientId,
          'Originating client stream disconnected during sub-session preparation.',
        );
      } else {
        activeStreams.set(key, count - 1);
      }
    },

    handleClientDetached(workspaceCwd, sessionId, clientId) {
      activeStreams.delete(makeStreamKey(workspaceCwd, sessionId, clientId));
      rejectSessionPendingForClient(
        workspaceCwd,
        sessionId,
        clientId,
        'Originating client detached during sub-session preparation.',
      );
    },

    handleSessionClosed(workspaceCwd, sessionId) {
      const sessionKey = makeSessionKey(workspaceCwd, sessionId);
      registrations.delete(sessionKey);
      const prefix = makeStreamKey(workspaceCwd, sessionId, '');
      for (const key of [...activeStreams.keys()]) {
        if (key.startsWith(prefix)) {
          activeStreams.delete(key);
        }
      }
      const pending = pendingBySession.get(sessionKey);
      if (pending && pending.size > 0) {
        for (const entry of [...pending]) {
          removePending(entry);
          entry.reject(
            new SubSessionPrepareError(
              'prepare_client_disconnected',
              'Parent session closed during sub-session preparation.',
            ),
          );
        }
      }
    },

    handleWorkspaceClosed(workspaceCwd) {
      const prefix = `${workspaceCwd}\0`;
      for (const key of registrations) {
        if (key.startsWith(prefix)) {
          registrations.delete(key);
        }
      }
      for (const key of [...activeStreams.keys()]) {
        if (key.startsWith(prefix)) {
          activeStreams.delete(key);
        }
      }
      for (const entry of [...pendingByRequestId.values()]) {
        if (entry.workspaceCwd !== workspaceCwd) continue;
        removePending(entry);
        entry.reject(
          new SubSessionPrepareError(
            'prepare_client_disconnected',
            'Workspace closed during sub-session preparation.',
          ),
        );
      }
    },

    acknowledge({
      workspaceCwd,
      parentSessionId,
      requestId,
      clientId,
      action,
      reason,
    }) {
      const entry = pendingByRequestId.get(requestId);
      if (
        !entry ||
        entry.workspaceCwd !== workspaceCwd ||
        entry.parentSessionId !== parentSessionId
      ) {
        return {
          ok: false,
          status: 404,
          code: 'prepare_request_not_found',
          error:
            'Sub-session preparation request was not found or has already settled.',
        };
      }
      if (entry.ownerClientId !== clientId) {
        return {
          ok: false,
          status: 403,
          code: 'forbidden_prepare_client',
          error:
            'Only the originating owner client may acknowledge sub-session preparation.',
        };
      }
      removePending(entry);
      if (action === 'ready') {
        entry.resolve();
      } else {
        entry.reject(
          new SubSessionPrepareError(
            'prepare_aborted',
            reason && reason.trim().length > 0
              ? reason.trim()
              : 'Sub-session preparation aborted by host.',
          ),
        );
      }
      return { ok: true, acknowledged: true, action };
    },

    async prepare({
      parentBridge,
      parentWorkspaceCwd,
      parentSessionId,
      ownerClientId,
      childSessionId,
      childWorkspaceCwd,
      timeoutMs,
      maxPendingPerSession,
      signal,
    }) {
      const sessionKey = makeSessionKey(parentWorkspaceCwd, parentSessionId);
      if (!registrations.has(sessionKey)) return;
      const currentOwner =
        parentBridge.getSessionOwnerClientId?.(parentSessionId);
      if (ownerClientId === undefined || currentOwner !== ownerClientId) {
        throw new SubSessionPrepareError(
          'prepare_client_disconnected',
          'Originating client is no longer registered on the parent session.',
        );
      }
      if (signal?.aborted) {
        throw new SubSessionPrepareError(
          'prepare_aborted',
          'Sub-session preparation aborted before dispatch.',
        );
      }
      const configuredCaps = [
        coordinatorOpts?.maxPendingPerSession,
        maxPendingPerSession,
      ].filter(
        (cap): cap is number =>
          cap !== undefined && Number.isFinite(cap) && cap > 0,
      );
      const effectiveMaxPending =
        configuredCaps.length > 0 ? Math.min(...configuredCaps) : undefined;
      const existingPending = pendingBySession.get(sessionKey);
      if (
        effectiveMaxPending !== undefined &&
        existingPending &&
        existingPending.size >= effectiveMaxPending
      ) {
        throw new SubSessionPrepareError(
          'prepare_limit_exceeded',
          'Too many concurrent sub-session preparation requests for this session.',
        );
      }

      if (
        coordinatorOpts?.requireActiveOwnerStream &&
        (activeStreams.get(
          makeStreamKey(parentWorkspaceCwd, parentSessionId, ownerClientId),
        ) ?? 0) <= 0
      ) {
        throw new SubSessionPrepareError(
          'prepare_no_subscriber',
          'Originating client has no live event stream for sub-session preparation.',
        );
      }

      const effectiveTimeoutMs =
        timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : DEFAULT_SUB_SESSION_PREPARE_TIMEOUT_MS;
      const requestId = randomUUID();

      let settleResolve!: () => void;
      let settleReject!: (err: Error) => void;
      const promise = new Promise<void>((resolve, reject) => {
        settleResolve = resolve;
        settleReject = reject;
      });
      const pendingEntry: PendingPrepare = {
        requestId,
        sessionKey,
        workspaceCwd: parentWorkspaceCwd,
        parentSessionId,
        ownerClientId,
        resolve: settleResolve,
        reject: settleReject,
      };
      pendingByRequestId.set(requestId, pendingEntry);
      let sessionSet = pendingBySession.get(sessionKey);
      if (!sessionSet) {
        sessionSet = new Set();
        pendingBySession.set(sessionKey, sessionSet);
      }
      sessionSet.add(pendingEntry);

      const payload: SubSessionPrepareRequestEventData = {
        sessionId: parentSessionId,
        requestId,
        parentSessionId,
        childSessionId,
        workspaceCwd: childWorkspaceCwd,
        parentWorkspaceCwd,
      };
      const delivered =
        parentBridge.publishSessionControlEvent?.(parentSessionId, {
          type: 'sub_session_prepare',
          data: payload,
          originatorClientId: ownerClientId,
        }) ?? 0;
      if (delivered <= 0) {
        removePending(pendingEntry);
        throw new SubSessionPrepareError(
          'prepare_no_subscriber',
          'Originating client has no live event stream for sub-session preparation.',
        );
      }

      const onAbort = () => {
        removePending(pendingEntry);
        settleReject(
          new SubSessionPrepareError(
            'prepare_aborted',
            'Sub-session preparation aborted.',
          ),
        );
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        removePending(pendingEntry);
        settleReject(
          new SubSessionPrepareError(
            'prepare_timeout',
            `Sub-session preparation timed out after ${effectiveTimeoutMs}ms.`,
          ),
        );
      }, effectiveTimeoutMs);
      timer.unref();

      try {
        await promise;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        removePending(pendingEntry);
      }
    },
  };
}

export function createSubSessionPrepareWorkspaceBindings(timeoutMs?: number) {
  const coordinator = createSubSessionPrepareCoordinator({
    requireActiveOwnerStream: true,
  });
  return {
    coordinator,
    launcherOptions: {
      subSessionPrepare: coordinator,
      ...(timeoutMs !== undefined
        ? { subSessionPrepareTimeoutMs: timeoutMs }
        : {}),
    },
    onClientDetached:
      (workspaceCwd: string) => (sessionId: string, clientId: string) =>
        coordinator.handleClientDetached(workspaceCwd, sessionId, clientId),
    handleLifecycleEvent: (
      workspaceCwd: string,
      event: { type: string; sessionId: string },
    ): void => {
      if (event.type === 'removed') {
        coordinator.handleSessionClosed(workspaceCwd, event.sessionId);
      }
    },
    bridgeOptions: <T extends { type: string; sessionId: string }>(
      workspaceCwd: string,
      isClosed: () => boolean,
      forwardLifecycle: (event: T) => void,
    ) => ({
      onClientDetached: (sessionId: string, clientId: string) =>
        coordinator.handleClientDetached(workspaceCwd, sessionId, clientId),
      sessionLifecycle: (event: T): void => {
        if (event.type === 'registered' && isClosed()) return;
        if (event.type === 'removed') {
          coordinator.handleSessionClosed(workspaceCwd, event.sessionId);
        }
        forwardLifecycle(event);
      },
    }),
  };
}
