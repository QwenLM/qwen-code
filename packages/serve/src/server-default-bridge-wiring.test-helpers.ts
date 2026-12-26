/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import * as path from 'node:path';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
  type BridgeSessionSummary,
} from './acp-session-bridge.js';

export const WS_BOUND = path.resolve('/work/bound');

export function makeBridge(
  sessionCount = 0,
  liveSessionIds?: ReadonlySet<string>,
): AcpSessionBridge {
  const getSessionSummary = (sessionId: string): BridgeSessionSummary => {
    if (liveSessionIds && !liveSessionIds.has(sessionId)) {
      throw new SessionNotFoundError(sessionId);
    }
    return {
      sessionId,
      workspaceCwd: WS_BOUND,
      createdAt: '2026-05-17T12:00:00.000Z',
      clientCount: 1,
      hasActivePrompt: false,
    };
  };

  return {
    get sessionCount() {
      return sessionCount;
    },
    getSessionSummary,
    getDaemonStatusSnapshot: () => ({
      limits: {
        maxSessions: 20,
        maxPendingPromptsPerSession: 5,
        eventRingSize: 8_000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        compactedReplayMaxBytes: 4 * 1024 * 1024,
        maxJournalEvents: 10_000,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowth: null,
        channelIdleTimeoutMs: 0,
        sessionIdleTimeoutMs: 1_800_000,
        sessionPromptSettledCloseGraceMs: 0,
      },
      sessionCount,
      pendingPermissionCount: 0,
      channelLive: true,
      permissionPolicy: 'first-responder',
      sessions: [],
    }),
    activePromptCount: 0,
    lastActivityAt: null,
    isChannelLive: () => true,
    setSessionResetPending: () => true,
    clearSessionResetPending: () => {},
    acquireSessionResetPending: () => () => {},
    isSessionResetPending: () => false,
    spawnOrAttach: vi.fn(),
    async shutdown() {},
    killAllSync() {},
  } as unknown as AcpSessionBridge;
}
