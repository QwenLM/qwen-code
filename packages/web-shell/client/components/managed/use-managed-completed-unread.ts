/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  isManagedSessionRunning,
  managedSessionDisplayLifecycleState,
  type ManagedAgentSessionPhase,
  type ManagedAgentSessionSummary,
} from './managed-agent-provider';

/**
 * Tracks Managed sessions that transitioned from a running phase to completed
 * while not currently selected, matching Local sidebar completedUnread semantics.
 */
export function useManagedCompletedUnread(
  sessions: readonly ManagedAgentSessionSummary[],
  activeSessionId?: string,
  scopeToken?: unknown,
): ReadonlySet<string> {
  const [unreadIds, setUnreadIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const previousPhasesRef = useRef<Map<string, ManagedAgentSessionPhase>>(
    new Map(),
  );
  const previousScopeRef = useRef<unknown>(scopeToken);

  useEffect(() => {
    const scopeChanged = !Object.is(previousScopeRef.current, scopeToken);
    if (scopeChanged) {
      previousScopeRef.current = scopeToken;
      previousPhasesRef.current = new Map();
    }

    const previousPhases = previousPhasesRef.current;
    const nextPhases = new Map<string, ManagedAgentSessionPhase>();
    const newlyCompleted: string[] = [];
    const cleared = new Set<string>();

    for (const session of sessions) {
      const nonActiveLifecycle =
        managedSessionDisplayLifecycleState(session) !== undefined;
      nextPhases.set(session.sessionId, session.phase);
      const prevPhase = previousPhases.get(session.sessionId);
      const wasRunning =
        !scopeChanged &&
        prevPhase !== undefined &&
        isManagedSessionRunning(prevPhase);
      const isRunning = isManagedSessionRunning(session.phase);

      if (
        nonActiveLifecycle ||
        isRunning ||
        session.sessionId === activeSessionId ||
        session.phase === 'failed'
      ) {
        cleared.add(session.sessionId);
      } else if (wasRunning && session.phase === 'completed') {
        newlyCompleted.push(session.sessionId);
      }
    }

    // A snapshot can omit a session for reasons other than deletion (the
    // Archived/Active filter clears the list), so absence neither clears the
    // marker nor erases the phase baseline it depends on.
    for (const [id, phase] of previousPhases) {
      if (!nextPhases.has(id)) nextPhases.set(id, phase);
    }
    previousPhasesRef.current = nextPhases;

    setUnreadIds((current) => {
      if (scopeChanged) {
        return current.size === 0 ? current : new Set();
      }
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        // The session the user is reading is read even when a sidebar filter
        // hides it from the snapshot.
        if (cleared.has(id) || id === activeSessionId) {
          changed = true;
        } else {
          next.add(id);
        }
      }
      for (const id of newlyCompleted) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [activeSessionId, scopeToken, sessions]);

  return unreadIds;
}
