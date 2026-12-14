/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { deriveSessionStacks, type SessionStackInfo } from './session-stack';

export function deriveSidebarStacks(
  sourceSessions: readonly DaemonSessionSummary[],
  pinnedSessions: readonly DaemonSessionSummary[],
  identityOf: (session: DaemonSessionSummary) => string,
): Map<string, SessionStackInfo> {
  const byIdentity = new Map<string, DaemonSessionSummary>();
  for (const session of sourceSessions) {
    byIdentity.set(identityOf(session), session);
  }
  for (const session of pinnedSessions) {
    byIdentity.set(identityOf(session), session);
  }
  return deriveSessionStacks([...byIdentity.values()]);
}
