/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { deriveSessionStacks, type SessionStackInfo } from './session-stack';

export interface SidebarStackState {
  stackSessions: DaemonSessionSummary[];
  stacksByIdentity: Map<string, SessionStackInfo>;
}

export function deriveSidebarStacks(
  sourceSessions: readonly DaemonSessionSummary[],
  pinnedSessions: readonly DaemonSessionSummary[],
  identityOf: (session: DaemonSessionSummary) => string,
): SidebarStackState {
  const byIdentity = new Map<string, DaemonSessionSummary>();
  for (const session of sourceSessions) {
    byIdentity.set(identityOf(session), session);
  }
  for (const session of pinnedSessions) {
    byIdentity.set(identityOf(session), session);
  }
  const stackSessions = [...byIdentity.values()];
  // Cross-workspace PR details can only resolve an ID with one owner.
  const owners = new Map<string, string | undefined>();
  for (const [identity, session] of byIdentity) {
    const id = session.sessionId;
    owners.set(id, owners.has(id) ? undefined : identity);
  }
  const unique = stackSessions.filter(
    (session) => owners.get(session.sessionId) !== undefined,
  );
  const stacksByIdentity = new Map<string, SessionStackInfo>();
  for (const [id, stack] of deriveSessionStacks(unique)) {
    stacksByIdentity.set(owners.get(id)!, stack);
  }
  return { stackSessions, stacksByIdentity };
}
