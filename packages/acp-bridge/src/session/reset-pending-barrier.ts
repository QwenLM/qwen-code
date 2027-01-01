/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface SessionResetPendingMethods {
  setSessionResetPending(sessionId: string): boolean;
  clearSessionResetPending(sessionId: string): void;
  acquireSessionResetPending(sessionId: string): () => void;
  isSessionResetPending(sessionId: string): boolean;
}

export class ResetPendingBarrier {
  private readonly sticky = new Set<string>();
  private readonly owners = new Map<string, Set<symbol>>();

  isPending(sessionId: string): boolean {
    return (
      this.sticky.has(sessionId) || (this.owners.get(sessionId)?.size ?? 0) > 0
    );
  }

  armSticky(sessionId: string): void {
    this.sticky.add(sessionId);
  }

  clearSticky(sessionId: string): void {
    this.sticky.delete(sessionId);
  }

  acquire(sessionId: string): () => void {
    let owners = this.owners.get(sessionId);
    if (!owners) {
      owners = new Set();
      this.owners.set(sessionId, owners);
    }
    const token = Symbol(sessionId);
    owners.add(token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.owners.get(sessionId);
      if (!current) return;
      current.delete(token);
      if (current.size === 0) this.owners.delete(sessionId);
    };
  }
}

export function createResetPendingMethods(
  barrier: ResetPendingBarrier,
  hasLiveEntry: (sessionId: string) => boolean,
  onCleared: (sessionId: string) => void,
): SessionResetPendingMethods {
  return {
    setSessionResetPending(sessionId) {
      // The barrier is id-keyed and survives entry replacement; arming a
      // session with no live entry still counts (a dormant session is
      // quiescent, but a restore racing the transfer must not re-admit it —
      // the reset route holds the worktree-keyed restore lock for that).
      barrier.armSticky(sessionId);
      return hasLiveEntry(sessionId);
    },

    clearSessionResetPending(sessionId) {
      barrier.clearSticky(sessionId);
      onCleared(sessionId);
    },

    acquireSessionResetPending(sessionId) {
      const release = barrier.acquire(sessionId);
      return () => {
        const wasPending = barrier.isPending(sessionId);
        release();
        if (wasPending && !barrier.isPending(sessionId)) {
          onCleared(sessionId);
        }
      };
    },

    isSessionResetPending(sessionId) {
      return barrier.isPending(sessionId);
    },
  };
}
