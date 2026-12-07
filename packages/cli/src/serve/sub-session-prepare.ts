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
  ownerClientId: string;
  childSessionId: string;
  childWorkspaceCwd: string;
  timeoutMs?: number;
  maxPendingPerSession?: number;
  signal?: AbortSignal;
}

export interface SubSessionPrepareCoordinator {
  register(
    workspaceCwd: string,
    parentSessionId: string,
    ownerClientId: string,
  ): { enabled: true };
  unregister(
    workspaceCwd: string,
    parentSessionId: string,
    ownerClientId: string,
  ): { enabled: false; removed: boolean };
  hasRegistration(
    workspaceCwd: string,
    parentSessionId: string,
    ownerClientId: string,
  ): boolean;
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

interface PrepareRegistration {
  workspaceCwd: string;
  parentSessionId: string;
  ownerClientId: string;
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
}

export function createSubSessionPrepareCoordinator(
  coordinatorOpts?: CreateSubSessionPrepareCoordinatorOptions,
): SubSessionPrepareCoordinator {
  const registrations = new Map<string, PrepareRegistration>();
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
    register(workspaceCwd, parentSessionId, ownerClientId) {
      const key = makeSessionKey(workspaceCwd, parentSessionId);
      registrations.set(key, { workspaceCwd, parentSessionId, ownerClientId });
      return { enabled: true };
    },

    unregister(workspaceCwd, parentSessionId, ownerClientId) {
      const key = makeSessionKey(workspaceCwd, parentSessionId);
      const existing = registrations.get(key);
      if (!existing || existing.ownerClientId !== ownerClientId) {
        return { enabled: false, removed: false };
      }
      registrations.delete(key);
      rejectSessionPendingForClient(
        workspaceCwd,
        parentSessionId,
        ownerClientId,
        'Originating client unregistered sub-session preparation.',
      );
      return { enabled: false, removed: true };
    },

    hasRegistration(workspaceCwd, parentSessionId, ownerClientId) {
      const existing = registrations.get(
        makeSessionKey(workspaceCwd, parentSessionId),
      );
      return existing !== undefined && existing.ownerClientId === ownerClientId;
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
      const key = makeSessionKey(workspaceCwd, sessionId);
      const existing = registrations.get(key);
      if (existing && existing.ownerClientId === clientId) {
        registrations.delete(key);
      }
      activeStreams.delete(makeStreamKey(workspaceCwd, sessionId, clientId));
      rejectSessionPendingForClient(
        workspaceCwd,
        sessionId,
        clientId,
        'Originating client detached during sub-session preparation.',
      );
    },

    handleWorkspaceClosed(workspaceCwd) {
      for (const [key, reg] of [...registrations.entries()]) {
        if (reg.workspaceCwd === workspaceCwd) {
          registrations.delete(key);
        }
      }
      const prefix = `${workspaceCwd}\0`;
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
      const reg = registrations.get(sessionKey);
      if (!reg || reg.ownerClientId !== ownerClientId) {
        return;
      }
      const currentOwner =
        parentBridge.getSessionOwnerClientId?.(parentSessionId);
      if (currentOwner !== ownerClientId) {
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
      const effectiveMaxPending =
        maxPendingPerSession ?? coordinatorOpts?.maxPendingPerSession;
      const existingPending = pendingBySession.get(sessionKey);
      if (
        effectiveMaxPending !== undefined &&
        Number.isFinite(effectiveMaxPending) &&
        effectiveMaxPending > 0 &&
        existingPending &&
        existingPending.size >= effectiveMaxPending
      ) {
        throw new SubSessionPrepareError(
          'prepare_limit_exceeded',
          'Too many concurrent sub-session preparation requests for this session.',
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
