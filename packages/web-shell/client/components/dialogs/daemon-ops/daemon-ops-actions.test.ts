/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import {
  ReleaseRunningSessionError,
  cancelDiagnosticsSession,
  releaseDiagnosticsSession,
  restartWorkspaceChannels,
} from './daemon-ops-actions';

function statusWithSession(
  session: {
    sessionId: string;
    workspaceCwd: string;
    hasActivePrompt?: boolean;
    pendingPromptCount?: number;
    hasRunningBackgroundTasks?: boolean;
  } | null,
  extraSessions: Array<{
    sessionId: string;
    workspaceCwd: string;
    hasActivePrompt?: boolean;
    pendingPromptCount?: number;
    hasRunningBackgroundTasks?: boolean;
  }> = [],
): DaemonStatusReport {
  return {
    full: {
      sessions: session ? [session, ...extraSessions] : extraSessions,
    },
  } as unknown as DaemonStatusReport;
}

describe('daemon-ops-actions', () => {
  it('cancels an active session turn with cancelReason=user', async () => {
    const cancel = vi.fn(async () => undefined);
    await cancelDiagnosticsSession(
      { cancel },
      { sessionId: 'sess-run', workspaceCwd: '/work/secondary' },
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('sess-run', undefined, {
      cancelReason: 'user',
    });
  });

  it('releases an idle session and invalidates only its owning workspace catalog', async () => {
    const closeSession = vi.fn(async () => undefined);
    const invalidateWorkspace = vi.fn();
    const daemonStatus = vi.fn(async () =>
      statusWithSession({
        sessionId: 'sess-idle',
        workspaceCwd: '/work/secondary',
        hasActivePrompt: false,
        pendingPromptCount: 0,
      }),
    );
    const capabilities = vi.fn(async () => ({
      sessionCloseRequireIdle: true,
    }));

    await releaseDiagnosticsSession(
      { closeSession, daemonStatus, capabilities },
      {
        sessionId: 'sess-idle',
        workspaceCwd: '/work/secondary',
        hasActivePrompt: false,
        pendingPromptCount: 0,
      },
      { invalidateWorkspace },
    );

    expect(capabilities).toHaveBeenCalledBefore(daemonStatus);
    expect(daemonStatus).toHaveBeenCalledWith('full', {
      includeMetrics: false,
    });
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith('sess-idle', undefined, {
      requireIdle: true,
    });
    expect(invalidateWorkspace).toHaveBeenCalledTimes(1);
    expect(invalidateWorkspace).toHaveBeenCalledWith('/work/secondary');
  });

  it.each([
    [
      'fresh background work',
      () =>
        statusWithSession({
          sessionId: 'sess-idle',
          workspaceCwd: '/work/secondary',
          hasRunningBackgroundTasks: true,
        }),
    ],
    [
      'a fresh active prompt',
      () =>
        statusWithSession({
          sessionId: 'sess-idle',
          workspaceCwd: '/work/secondary',
          hasActivePrompt: true,
        }),
    ],
    [
      'a workspace mismatch',
      () =>
        statusWithSession({
          sessionId: 'sess-idle',
          workspaceCwd: '/work/other',
        }),
    ],
    [
      'a missing session',
      () =>
        statusWithSession({
          sessionId: 'sess-other',
          workspaceCwd: '/work/secondary',
        }),
    ],
    [
      'a duplicate session id',
      () =>
        statusWithSession(
          { sessionId: 'sess-idle', workspaceCwd: '/work/secondary' },
          [{ sessionId: 'sess-idle', workspaceCwd: '/work/secondary' }],
        ),
    ],
  ])('refuses stale release on %s', async (_name, freshStatus) => {
    const closeSession = vi.fn(async () => undefined);
    const invalidateWorkspace = vi.fn();
    await expect(
      releaseDiagnosticsSession(
        {
          closeSession,
          capabilities: vi.fn(async () => ({
            sessionCloseRequireIdle: true,
          })),
          daemonStatus: vi.fn(async () => freshStatus()),
        },
        {
          sessionId: 'sess-idle',
          workspaceCwd: '/work/secondary',
          hasActivePrompt: false,
          pendingPromptCount: 0,
        },
        { invalidateWorkspace },
      ),
    ).rejects.toBeInstanceOf(ReleaseRunningSessionError);
    expect(closeSession).not.toHaveBeenCalled();
    expect(invalidateWorkspace).not.toHaveBeenCalled();
  });

  it('refuses release when the fresh status refresh fails', async () => {
    const closeSession = vi.fn(async () => undefined);
    await expect(
      releaseDiagnosticsSession(
        {
          closeSession,
          capabilities: vi.fn(async () => ({
            sessionCloseRequireIdle: true,
          })),
          daemonStatus: vi.fn(async () => {
            throw new Error('offline');
          }),
        },
        {
          sessionId: 'sess-idle',
          workspaceCwd: '/work/secondary',
          hasActivePrompt: false,
          pendingPromptCount: 0,
        },
      ),
    ).rejects.toBeInstanceOf(ReleaseRunningSessionError);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it.each([
    ['missing method', undefined],
    ['missing capability', vi.fn(async () => ({}))],
    [
      'false capability',
      vi.fn(async () => ({ sessionCloseRequireIdle: false })),
    ],
    [
      'failed capability read',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    ],
  ])('refuses release with %s', async (_name, capabilities) => {
    const closeSession = vi.fn(async () => undefined);
    const daemonStatus = vi.fn(async () =>
      statusWithSession({
        sessionId: 'sess-idle',
        workspaceCwd: '/work/secondary',
      }),
    );
    await expect(
      releaseDiagnosticsSession(
        { closeSession, daemonStatus, capabilities },
        {
          sessionId: 'sess-idle',
          workspaceCwd: '/work/secondary',
          hasActivePrompt: false,
          pendingPromptCount: 0,
        },
      ),
    ).rejects.toBeInstanceOf(ReleaseRunningSessionError);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('refuses to release a session with an active or queued prompt', async () => {
    const closeSession = vi.fn(async () => undefined);
    const invalidateWorkspace = vi.fn();

    await expect(
      releaseDiagnosticsSession(
        { closeSession },
        {
          sessionId: 'sess-busy',
          workspaceCwd: '/work/secondary',
          hasActivePrompt: true,
          pendingPromptCount: 1,
        },
        { invalidateWorkspace },
      ),
    ).rejects.toBeInstanceOf(ReleaseRunningSessionError);

    await expect(
      releaseDiagnosticsSession(
        { closeSession },
        {
          sessionId: 'sess-queued',
          workspaceCwd: '/work/secondary',
          hasActivePrompt: false,
          pendingPromptCount: 2,
        },
        { invalidateWorkspace },
      ),
    ).rejects.toBeInstanceOf(ReleaseRunningSessionError);

    expect(closeSession).not.toHaveBeenCalled();
    expect(invalidateWorkspace).not.toHaveBeenCalled();
  });

  it('routes channel restarts strictly through workspaceByCwd(target.workspaceCwd) and aggregates partial failures', async () => {
    const restartByWorkspace = new Map<string, ReturnType<typeof vi.fn>>();
    const workspaceByCwd = vi.fn((cwd: string) => {
      let fn = restartByWorkspace.get(cwd);
      if (!fn) {
        fn = vi.fn(async (name: string) => {
          if (name === 'dingtalk') throw new Error('rate limited');
          return { restarted: true };
        });
        restartByWorkspace.set(cwd, fn);
      }
      return { restartWorkspaceChannel: fn };
    });

    const outcome = await restartWorkspaceChannels(
      { workspaceByCwd },
      {
        key: 'worker:/work/secondary',
        workspaceCwd: '/work/secondary',
        channelNames: ['github', 'dingtalk'],
      },
    );

    expect(workspaceByCwd).toHaveBeenCalledTimes(1);
    expect(workspaceByCwd).toHaveBeenCalledWith('/work/secondary');
    expect(restartByWorkspace.has('/work/primary')).toBe(false);
    expect(outcome).toEqual({
      workspaceCwd: '/work/secondary',
      succeeded: ['github'],
      failed: [{ channel: 'dingtalk', error: 'rate limited' }],
      noneConfigured: false,
    });
  });

  it('discovers channels from the owning workspace when status omitted names, and reports noneConfigured if empty', async () => {
    const restartWorkspaceChannel = vi.fn(async () => ({}));
    const workspaceChannels = vi
      .fn()
      .mockResolvedValueOnce({
        revision: 'rev-1',
        instances: {
          github: { name: 'github', startsWithServe: true },
          'manual-bot': { name: 'manual-bot', startsWithServe: false },
        },
      })
      .mockResolvedValueOnce({
        revision: 'rev-2',
        instances: {},
      });
    const workspaceByCwd = vi.fn(() => ({
      workspaceChannels,
      restartWorkspaceChannel,
    }));

    const discovered = await restartWorkspaceChannels(
      { workspaceByCwd },
      {
        key: 'issue:channel_restore_failed:/work/secondary',
        workspaceCwd: '/work/secondary',
        channelNames: [],
      },
    );
    expect(workspaceByCwd).toHaveBeenCalledWith('/work/secondary');
    expect(restartWorkspaceChannel).toHaveBeenCalledTimes(1);
    expect(restartWorkspaceChannel).toHaveBeenCalledWith('github');
    expect(discovered.succeeded).toEqual(['github']);
    expect(discovered.noneConfigured).toBe(false);

    const empty = await restartWorkspaceChannels(
      { workspaceByCwd },
      {
        key: 'issue:channel_restore_failed:/work/empty',
        workspaceCwd: '/work/empty',
        channelNames: [],
      },
    );
    expect(empty.noneConfigured).toBe(true);
    expect(empty.succeeded).toEqual([]);
  });

  it('ignores the all selection sentinel and discovers concrete instances instead', async () => {
    const restartWorkspaceChannel = vi.fn(async () => ({}));
    const workspaceChannels = vi.fn(async () => ({
      revision: 'rev-1',
      instances: {
        telegram: { name: 'telegram', startsWithServe: true },
      },
    }));
    const workspaceByCwd = vi.fn(() => ({
      workspaceChannels,
      restartWorkspaceChannel,
    }));

    const discovered = await restartWorkspaceChannels(
      { workspaceByCwd },
      {
        key: 'worker:/work/secondary',
        workspaceCwd: '/work/secondary',
        channelNames: ['all'],
      },
    );

    expect(workspaceChannels).toHaveBeenCalledTimes(1);
    expect(restartWorkspaceChannel).toHaveBeenCalledWith('telegram');
    expect(restartWorkspaceChannel).not.toHaveBeenCalledWith('all');
    expect(discovered.succeeded).toEqual(['telegram']);
  });
});
