/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  ReleaseRunningSessionError,
  cancelDiagnosticsSession,
  releaseDiagnosticsSession,
  restartWorkspaceChannels,
} from './daemon-ops-actions';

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

    await releaseDiagnosticsSession(
      { closeSession },
      {
        sessionId: 'sess-idle',
        workspaceCwd: '/work/secondary',
        hasActivePrompt: false,
        pendingPromptCount: 0,
      },
      { invalidateWorkspace },
    );

    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith('sess-idle');
    expect(invalidateWorkspace).toHaveBeenCalledTimes(1);
    expect(invalidateWorkspace).toHaveBeenCalledWith('/work/secondary');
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
