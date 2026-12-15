/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { SessionCard } from '../overview/overview-model';
import {
  evaluateEventInboxSessionActions,
  executeEventInboxSessionMutation,
} from './event-inbox-actions';

function makeCard(overrides: Partial<SessionCard> = {}): SessionCard {
  return {
    sessionId: 'sess-1',
    label: 'Session One',
    status: 'idle',
    updatedAt: '2026-12-14T10:00:00.000Z',
    isCurrent: false,
    workspaceCwd: '/repo/alpha',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
}

describe('event-inbox-actions', () => {
  it('blocks all mutations on untrusted workspaces and realtime voice sessions', () => {
    expect(
      evaluateEventInboxSessionActions({
        card: makeCard({ status: 'running', hasActivePrompt: true }),
        isUntrustedWorkspace: true,
        isDuplicateSessionId: false,
        sessionArchiveEnabled: true,
      }),
    ).toEqual({ canStop: false, canRelease: false, canArchive: false });

    expect(
      evaluateEventInboxSessionActions({
        card: makeCard({ sourceType: 'qwen-live' }),
        isUntrustedWorkspace: false,
        isDuplicateSessionId: false,
        sessionArchiveEnabled: true,
      }),
    ).toEqual({ canStop: false, canRelease: false, canArchive: false });
  });

  it('blocks cancel and release when duplicate live session IDs exist across workspaces', () => {
    expect(
      evaluateEventInboxSessionActions({
        card: makeCard({ status: 'running', hasActivePrompt: true }),
        isUntrustedWorkspace: false,
        isDuplicateSessionId: true,
        sessionArchiveEnabled: true,
      }),
    ).toEqual({ canStop: false, canRelease: false, canArchive: false });

    expect(
      evaluateEventInboxSessionActions({
        card: makeCard({ status: 'idle', isLive: true }),
        isUntrustedWorkspace: false,
        isDuplicateSessionId: true,
        sessionArchiveEnabled: true,
      }),
    ).toEqual({ canStop: false, canRelease: false, canArchive: true });
  });

  it('forbids releasing the currently active session or sessions with background tasks', () => {
    expect(
      evaluateEventInboxSessionActions({
        card: makeCard({ isCurrent: true, isLive: true, status: 'idle' }),
        isUntrustedWorkspace: false,
        isDuplicateSessionId: false,
        sessionArchiveEnabled: true,
      }),
    ).toEqual({ canStop: false, canRelease: false, canArchive: true });

    expect(
      evaluateEventInboxSessionActions({
        card: makeCard({ hasRunningBackgroundTasks: true, status: 'idle' }),
        isUntrustedWorkspace: false,
        isDuplicateSessionId: false,
        sessionArchiveEnabled: true,
      }),
    ).toEqual({ canStop: false, canRelease: false, canArchive: false });

    // Running / active-prompt sessions cannot be archived or released (m18).
    expect(
      evaluateEventInboxSessionActions({
        card: makeCard({ status: 'running', hasActivePrompt: true }),
        isUntrustedWorkspace: false,
        isDuplicateSessionId: false,
        sessionArchiveEnabled: true,
      }),
    ).toEqual({ canStop: true, canRelease: false, canArchive: false });
    expect(
      evaluateEventInboxSessionActions({
        card: makeCard({ status: 'idle', hasActivePrompt: true }),
        isUntrustedWorkspace: false,
        isDuplicateSessionId: false,
        sessionArchiveEnabled: true,
      }),
    ).toEqual({ canStop: true, canRelease: false, canArchive: false });
  });

  it('routes cancel, release, and archive with isolated workspace vs standalone refresh callbacks', async () => {
    const cancelCurrentSession = vi.fn().mockResolvedValue(undefined);
    const cancelSession = vi.fn().mockResolvedValue(undefined);
    const releaseSession = vi.fn().mockResolvedValue(undefined);
    const archiveSession = vi.fn().mockResolvedValue(undefined);
    const onRefreshWorkspace = vi.fn();
    const onRefreshStandalone = vi.fn();

    await executeEventInboxSessionMutation(
      makeCard({ sessionId: 'cur-1', isCurrent: true, status: 'running' }),
      'cancel',
      {
        currentClientId: 'cid-1',
        cancelCurrentSession,
        cancelSession,
        releaseSession,
        archiveSession,
        onRefreshWorkspace,
        onRefreshStandalone,
      },
    );
    expect(cancelCurrentSession).toHaveBeenCalledTimes(1);
    expect(cancelSession).not.toHaveBeenCalled();
    expect(onRefreshWorkspace).toHaveBeenCalledWith('/repo/alpha');
    expect(onRefreshStandalone).not.toHaveBeenCalled();

    onRefreshWorkspace.mockClear();
    await executeEventInboxSessionMutation(
      makeCard({
        sessionId: 'st-2',
        workspaceCwd: '',
        sourceType: 'standalone',
        status: 'idle',
      }),
      'archive',
      {
        archiveSession,
        onRefreshWorkspace,
        onRefreshStandalone,
      },
    );
    expect(archiveSession).toHaveBeenCalledWith('st-2', undefined, true);
    expect(onRefreshStandalone).toHaveBeenCalledTimes(1);
    expect(onRefreshWorkspace).not.toHaveBeenCalled();

    await executeEventInboxSessionMutation(
      makeCard({ sessionId: 'idle-3', workspaceCwd: '/repo/beta' }),
      'release',
      {
        releaseSession,
        onRefreshWorkspace,
        onRefreshStandalone,
      },
    );
    expect(releaseSession).toHaveBeenCalledWith('idle-3');
    expect(onRefreshWorkspace).toHaveBeenCalledWith('/repo/beta');
  });
});
