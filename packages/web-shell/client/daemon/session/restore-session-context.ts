/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isStandaloneSessionNotFoundError,
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonCapabilities,
  type DaemonClient,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonProductSessionContext,
  PendingSessionLoad,
} from './types.js';

type Classification = 'standalone' | 'not-standalone';
type LookupClient = Pick<DaemonClient, 'getStandaloneSession'>;

/**
 * Classify a session by the daemon's standalone registry. Only the daemon's
 * specific not-found response means the session is not standalone.
 */
export async function classifyRestoreSession(
  client: LookupClient,
  capabilities: Pick<DaemonCapabilities, 'features'> | undefined,
  sessionId: string,
  signal: AbortSignal,
): Promise<Classification | 'cancelled'> {
  if (signal.aborted) return 'cancelled';
  if (!capabilities?.features?.includes(STANDALONE_SESSIONS_CAPABILITY)) {
    return 'not-standalone';
  }

  return await new Promise<Classification | 'cancelled'>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      resolve('cancelled');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const finish = () => signal.removeEventListener('abort', onAbort);

    Promise.resolve()
      .then(() => client.getStandaloneSession(sessionId))
      .then(
        () => {
          finish();
          resolve(signal.aborted ? 'cancelled' : 'standalone');
        },
        (error: unknown) => {
          finish();
          if (signal.aborted) resolve('cancelled');
          else if (isStandaloneSessionNotFoundError(error)) {
            resolve('not-standalone');
          } else reject(error);
        },
      );
  });
}

interface TrackedRestore {
  sessionId: string;
  daemonKey?: string;
  classification?: Classification;
}

export interface RestoreContextRequest {
  sessionId: string | undefined;
  context: DaemonProductSessionContext | undefined;
  defaultWorkspaceCwd: string | undefined;
  client: LookupClient;
  daemonKey: string;
  capabilities: Pick<DaemonCapabilities, 'features'> | undefined;
  pendingLoad: PendingSessionLoad | undefined;
  getCurrentPendingLoad: () => PendingSessionLoad | undefined;
  signal: AbortSignal;
  hasAdapter: boolean;
}

export type RestoreContextResult =
  | { cancelled: true }
  | { cancelled: false; context: DaemonProductSessionContext | undefined };

/** Tracks contextless restores for one provider across reconnects. */
export class RestoreSessionContextTracker {
  private tracked: TrackedRestore | undefined;

  constructor(
    initialSessionId: string | undefined,
    initialContext: DaemonProductSessionContext | undefined,
  ) {
    if (initialSessionId && !initialContext) {
      this.tracked = { sessionId: initialSessionId };
    }
  }

  /** Mark the load created by a controlled transition without explicit context. */
  registerControlledLoad(
    previous: PendingSessionLoad | undefined,
    current: PendingSessionLoad | undefined,
    sessionId: string,
  ): void {
    if (current && current !== previous && current.sessionId === sessionId) {
      current.resolveContextFromSession = true;
      this.tracked = { sessionId };
    }
  }

  clear(): void {
    this.tracked = undefined;
  }

  isResolvedStandalone(sessionId: string | undefined): boolean {
    return (
      sessionId !== undefined &&
      this.tracked?.sessionId === sessionId &&
      this.tracked.classification === 'standalone'
    );
  }

  /** Record the authoritative context of a loaded contextless session. */
  rememberLoaded(
    sessionId: string,
    context: DaemonProductSessionContext,
  ): void {
    if (this.tracked?.sessionId === sessionId) {
      this.tracked.classification =
        context.kind === 'standalone' ? 'standalone' : 'not-standalone';
    }
  }

  resolve(
    request: RestoreContextRequest,
  ): RestoreContextResult | Promise<RestoreContextResult> {
    const { sessionId, context, pendingLoad } = request;
    const unchanged: RestoreContextResult = { cancelled: false, context };

    if (!sessionId || request.hasAdapter) {
      this.clear();
      return unchanged;
    }

    const matchingLoad =
      pendingLoad?.sessionId === sessionId ? pendingLoad : undefined;
    if (matchingLoad) {
      if (!matchingLoad.resolveContextFromSession) {
        // An explicit request, or an internal reload with a known context.
        this.clear();
        return unchanged;
      }
      if (this.tracked?.sessionId !== sessionId) {
        this.tracked = { sessionId };
      }
    }

    const tracked = this.tracked;
    if (!tracked || tracked.sessionId !== sessionId) {
      this.clear();
      return unchanged;
    }

    if (tracked.daemonKey !== request.daemonKey) {
      tracked.daemonKey = request.daemonKey;
      tracked.classification = undefined;
    }

    if (tracked.classification) {
      if (this.isStale(request, tracked)) return { cancelled: true };
      return this.apply(request, matchingLoad, tracked.classification);
    }

    if (
      !request.signal.aborted &&
      !request.capabilities?.features?.includes(STANDALONE_SESSIONS_CAPABILITY)
    ) {
      if (this.isStale(request, tracked)) return { cancelled: true };
      tracked.classification = 'not-standalone';
      return this.apply(request, matchingLoad, 'not-standalone');
    }

    return this.lookup(request, tracked, matchingLoad);
  }

  private async lookup(
    request: RestoreContextRequest,
    tracked: TrackedRestore,
    matchingLoad: PendingSessionLoad | undefined,
  ): Promise<RestoreContextResult> {
    let result: Classification | 'cancelled';
    try {
      result = await classifyRestoreSession(
        request.client,
        request.capabilities,
        tracked.sessionId,
        request.signal,
      );
    } catch (error) {
      if (this.isStale(request, tracked)) return { cancelled: true };
      throw error;
    }
    if (result === 'cancelled' || this.isStale(request, tracked)) {
      return { cancelled: true };
    }
    tracked.classification = result;
    return this.apply(request, matchingLoad, result);
  }

  private apply(
    request: RestoreContextRequest,
    matchingLoad: PendingSessionLoad | undefined,
    classification: Classification,
  ): RestoreContextResult {
    let resolved = request.context;
    if (classification === 'standalone') {
      resolved = { kind: 'standalone' };
    } else if (resolved && resolved.kind !== 'workspace') {
      // The previous session's non-workspace context must not carry over to a
      // different, contextless workspace session.
      resolved = request.defaultWorkspaceCwd
        ? { kind: 'workspace', cwd: request.defaultWorkspaceCwd }
        : undefined;
    }

    if (matchingLoad) {
      if (resolved) matchingLoad.sessionContext = resolved;
      else delete matchingLoad.sessionContext;
    }
    return { cancelled: false, context: resolved };
  }

  private isStale(
    request: RestoreContextRequest,
    tracked: TrackedRestore,
  ): boolean {
    if (request.signal.aborted || this.tracked !== tracked) return true;
    const current = request.getCurrentPendingLoad();
    return current !== undefined && current !== request.pendingLoad;
  }
}
