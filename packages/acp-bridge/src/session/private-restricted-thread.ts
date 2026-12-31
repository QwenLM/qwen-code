/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpSessionBridge, BridgeSessionSummary } from '../bridgeTypes.js';
import type { BridgeSessionLifecycle } from '../bridgeOptions.js';

export function privateThreads(deps: {
  workspace: string | undefined;
  check: (id: string) => void;
  reservations: Map<
    string,
    { token: symbol; settlementPromise: Promise<void> }
  >;
  capacity: () => (() => void) | undefined | null;
  admission: (input: {
    sessionId: string;
    workspaceCwd: string;
    operation: 'spawn' | 'resume';
  }) => { ensure(): void; releaseOnce(): void };
  assertOpen: () => void;
  emit: BridgeSessionLifecycle;
  markChanged: () => void;
  touchActivity: () => void;
}) {
  const live = new Map<string, () => BridgeSessionSummary>();
  const closing = new Set<() => Promise<void>>();
  const reserve: NonNullable<AcpSessionBridge['reservePrivateSession']> = (
    sessionId,
    workspaceCwd,
    operation,
    close,
  ) => {
    if (!workspaceCwd || workspaceCwd !== deps.workspace)
      throw new Error('Private workspace mismatch');
    deps.assertOpen();
    deps.check(sessionId);
    const admission = deps.admission({ sessionId, operation, workspaceCwd });
    const capacity = deps.capacity();
    if (!capacity) throw new Error('No private session capacity');
    try {
      admission.ensure();
      deps.check(sessionId);
    } catch (error) {
      capacity();
      admission.releaseOnce();
      throw error;
    }
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const token = Symbol(sessionId);
    deps.reservations.set(sessionId, {
      token,
      settlementPromise: promise,
    });
    const release = () => {
      if (deps.reservations.get(sessionId)?.token === token) {
        deps.reservations.delete(sessionId);
      }
      resolve();
      capacity();
      admission.releaseOnce();
    };
    closing.add(close);
    let released = false;
    const identity = { sessionId, workspaceCwd, reason: 'private' };
    return {
      publish(sourceId, createdAt, active) {
        deps.assertOpen();
        if (released || live.has(sessionId))
          throw new Error('Private session unavailable');
        live.set(sessionId, () => {
          const busy = active();
          return {
            sessionId,
            workspaceCwd,
            createdAt,
            sourceType: 'inbox-agent',
            sourceId,
            clientCount: 1,
            hasActivePrompt: busy,
            activeWorkState: busy ? 'active' : 'idle',
          };
        });
        // sessionCount now includes this live thread; releasing its global
        // admission reservation here keeps total-session accounting at one.
        admission.releaseOnce();
        deps.touchActivity();
        deps.markChanged();
        deps.emit({ ...identity, type: 'registered' });
      },
      markActivityChanged() {
        if (released || !live.has(sessionId)) return;
        deps.touchActivity();
        deps.markChanged();
      },
      release() {
        if (released) return;
        released = true;
        closing.delete(close);
        if (live.delete(sessionId)) {
          deps.markChanged();
          deps.emit({ ...identity, type: 'removed' });
        }
        release();
      },
    };
  };
  return {
    reserve,
    live,
    closing,
    activeCount: () => {
      let count = 0;
      for (const summary of live.values()) {
        if (summary().hasActivePrompt) count += 1;
      }
      return count;
    },
    close: () =>
      Promise.allSettled(
        [...closing].map((close) => Promise.resolve().then(() => close())),
      ).then(() => undefined),
  };
}
