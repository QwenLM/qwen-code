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
  const stacks = deriveSessionStacks(stackSessions);
  const stacksByIdentity = new Map<string, SessionStackInfo>();
  for (const [identity, session] of byIdentity) {
    const stack = stacks.get(session.sessionId);
    if (stack) stacksByIdentity.set(identity, stack);
  }
  return { stackSessions, stacksByIdentity };
}
