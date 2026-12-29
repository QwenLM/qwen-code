/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';

export function makeManagedSessionSummary(
  sessionId = 's1',
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    activeTurnId: 'p1',
    title: `Task ${sessionId}`,
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: {
      canSend: true,
      canCancel: false,
      artifacts: true,
      tasks: true,
    },
    ...extra,
  };
}

export function makeManagedSessionTranscript(
  sessionId?: string,
): ManagedAgentSessionTranscript {
  return {
    ...(sessionId
      ? { sessionId, hasOlder: false, nextBeforeEventId: undefined }
      : {}),
    events: [],
    lastEventId: 0,
  };
}

export async function* emptyManagedEventStream(): AsyncGenerator<never> {}
