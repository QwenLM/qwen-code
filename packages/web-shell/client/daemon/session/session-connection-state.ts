/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, type SetStateAction } from 'react';
import { getConnectionAfterSessionClear } from './actions.js';
import { sessionContextKey } from './session-context.js';
import type {
  DaemonConnectionState,
  DaemonProductSessionContext,
} from './types.js';

export function applyConnectionUpdate(
  current: DaemonConnectionState,
  update: SetStateAction<DaemonConnectionState>,
): DaemonConnectionState {
  const next = typeof update === 'function' ? update(current) : update;
  if (next.contextSummaryCount === undefined) return next;
  const sameSession =
    next.sessionId === current.sessionId &&
    (next.sessionContext === current.sessionContext ||
      sessionContextKey(next.sessionContext) ===
        sessionContextKey(current.sessionContext));
  return sameSession ? next : { ...next, contextSummaryCount: undefined };
}

export function clearNonWorkspaceSessionState(
  current: DaemonConnectionState,
): DaemonConnectionState {
  if (
    current.sessionContext !== undefined &&
    current.sessionContext.kind !== 'workspace'
  ) {
    return {
      ...getConnectionAfterSessionClear(current, current.sessionId),
      newSessionPolicy: undefined,
    };
  }
  return current;
}

export function useStableProductSessionContext(
  context: DaemonProductSessionContext | undefined,
): DaemonProductSessionContext | undefined {
  const identity = sessionContextKey(context);
  const stableRef = useRef({ identity, context });
  if (stableRef.current.identity !== identity) {
    stableRef.current = { identity, context };
  }
  return stableRef.current.context;
}
