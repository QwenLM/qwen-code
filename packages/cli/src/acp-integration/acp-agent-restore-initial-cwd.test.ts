/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  realFsPromises,
} from './__tests__/acp-agent-mocks.js';
import {
  bindRestoreMocks,
  spawnAgent,
  makeRestoreSettings,
  lastSessionMock,
} from './__tests__/acp-restore-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY,
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_META_KEY,
  LOAD_REPLAY_MODE_META_KEY,
  SESSION_INITIAL_CWD_META_KEY,
  SESSION_SOURCE_META_KEY,
} from '@qwen-code/acp-bridge';
import { DAEMON_OWNED_STANDALONE_CREATION_KEY } from '@qwen-code/acp-bridge/sessionSource';
import { AGENT_HOST_SESSION_SOURCE_TYPE } from '../runtime/agent-session-source.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import * as trustedFoldersModule from '../config/trustedFolders.js';

const tempDirs: string[] = [];

async function makeWorkspaceWithWorktree(): Promise<{
  workspaceDir: string;
  worktreesRoot: string;
  worktreeDir: string;
  outsideDir: string;
}> {
  const base = await realFsPromises.realpath(
    await realFsPromises.mkdtemp(
      path.join(os.tmpdir(), 'acp-restore-initial-cwd-'),
    ),
  );
  tempDirs.push(base);
  const workspaceDir = path.join(base, 'workspace');
  const worktreesRoot = path.join(workspaceDir, '.qwen', 'worktrees');
  const worktreeDir = path.join(worktreesRoot, 'task-one');
  const outsideDir = path.join(base, 'outside');
  await realFsPromises.mkdir(worktreeDir, { recursive: true });
  await realFsPromises.mkdir(outsideDir, { recursive: true });
  return { workspaceDir, worktreesRoot, worktreeDir, outsideDir };
}

beforeEach(() => {
  vi.stubEnv('QWEN_CODE_SERVE', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await realFsPromises.rm(dir, { recursive: true, force: true });
  }
});

function bindRestoreMocksWithSandbox(
  opts: Parameters<typeof bindRestoreMocks>[0],
  restrictive = false,
) {
  const innerConfig = bindRestoreMocks(opts);
  Object.assign(innerConfig, {
    isRestrictiveSandbox: vi.fn().mockReturnValue(restrictive),
  });
  return innerConfig;
}

describe('QwenAgent loadSession / resumeSession initialWorkingDir', () => {
  it.each(['load', 'resume'] as const)(
    '%sSession forwards validated initialWorkingDir to loadCliConfig, echoes receipt in _meta, and disarms deferAutomaticWorkUntilCwdRestore',
    async (action) => {
      const { workspaceDir, worktreesRoot, worktreeDir } =
        await makeWorkspaceWithWorktree();
      bindRestoreMocksWithSandbox({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent('trusted-parent-cap');

      const request = {
        cwd: workspaceDir,
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: worktreeDir,
            allowedRoots: [worktreesRoot],
          },
        },
      };

      const response = (
        action === 'load'
          ? await agent.loadSession(request)
          : await agent.resumeSession(request)
      ) as { _meta?: Record<string, unknown> };

      expect(response._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(worktreeDir);
      const loadCliCalls = vi.mocked(loadCliConfig).mock.calls;
      expect(loadCliCalls).toHaveLength(1);
      expect(loadCliCalls[0]![2]).toBe(workspaceDir);
      expect(
        (loadCliCalls[0]![9] as { initialWorkingDir?: string } | undefined)
          ?.initialWorkingDir,
      ).toBe(worktreeDir);
      // Session already started in the validated worktree, so automatic work
      // must NOT stay permanently parked behind cwdRestorePending.
      expect(
        lastSessionMock?.deferAutomaticWorkUntilCwdRestore,
      ).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each(['load', 'resume'] as const)(
    '%sSession still arms deferAutomaticWorkUntilCwdRestore when initialCwd is absent',
    async (action) => {
      const { workspaceDir } = await makeWorkspaceWithWorktree();
      bindRestoreMocksWithSandbox({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent('trusted-parent-cap');

      const request = {
        cwd: workspaceDir,
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
        },
      };

      const response = (
        action === 'load'
          ? await agent.loadSession(request)
          : await agent.resumeSession(request)
      ) as { _meta?: Record<string, unknown> };

      expect(response._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();
      expect(
        lastSessionMock?.deferAutomaticWorkUntilCwdRestore,
      ).toHaveBeenCalledTimes(1);

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each(['load', 'resume'] as const)(
    '%sSession ignores initialCwd from an untrusted ACP parent',
    async (action) => {
      const { workspaceDir, worktreesRoot, worktreeDir } =
        await makeWorkspaceWithWorktree();
      bindRestoreMocksWithSandbox({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent(undefined);

      const request = {
        cwd: workspaceDir,
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: worktreeDir,
            allowedRoots: [worktreesRoot],
          },
        },
      };

      const response = (
        action === 'load'
          ? await agent.loadSession(request)
          : await agent.resumeSession(request)
      ) as { _meta?: Record<string, unknown> };

      expect(response._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();
      const loadCliCalls = vi.mocked(loadCliConfig).mock.calls;
      expect(loadCliCalls).toHaveLength(1);
      expect(
        (loadCliCalls[0]![9] as { initialWorkingDir?: string } | undefined)
          ?.initialWorkingDir,
      ).toBeUndefined();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each(['load', 'resume'] as const)(
    '%sSession rejects symlink escaping allowedRoots before calling loadCliConfig',
    async (action) => {
      const { workspaceDir, worktreesRoot, outsideDir } =
        await makeWorkspaceWithWorktree();
      const symlinkWorktree = path.join(worktreesRoot, 'escape-link');
      await realFsPromises.symlink(outsideDir, symlinkWorktree);

      bindRestoreMocksWithSandbox({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent('trusted-parent-cap');

      const request = {
        cwd: workspaceDir,
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: symlinkWorktree,
            allowedRoots: [worktreesRoot],
          },
        },
      };

      const call =
        action === 'load'
          ? agent.loadSession(request)
          : agent.resumeSession(request);
      await expect(call).rejects.toMatchObject({
        code: -32004,
        data: { errorKind: 'containment_violation' },
      });
      expect(vi.mocked(loadCliConfig)).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('rejects untrusted worktree directory when folderTrust is enabled before calling loadCliConfig', async () => {
    const { workspaceDir, worktreesRoot, worktreeDir } =
      await makeWorkspaceWithWorktree();
    bindRestoreMocksWithSandbox({ sessionExists: true });
    const trustSettings = makeRestoreSettings();
    (
      trustSettings.merged as {
        security?: { folderTrust?: { enabled?: boolean } };
      }
    ).security = { folderTrust: { enabled: true } };
    vi.mocked(loadSettings).mockReturnValue(trustSettings);
    const trustSpy = vi
      .spyOn(trustedFoldersModule, 'loadTrustedFolders')
      .mockReturnValue({
        isPathTrusted: () => false,
      } as unknown as ReturnType<
        typeof trustedFoldersModule.loadTrustedFolders
      >);

    const { agent, agentPromise } = await spawnAgent('trusted-parent-cap');
    try {
      await expect(
        agent.loadSession({
          cwd: workspaceDir,
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            [SESSION_INITIAL_CWD_META_KEY]: {
              path: worktreeDir,
              allowedRoots: [worktreesRoot],
            },
          },
        }),
      ).rejects.toMatchObject({
        code: -32001,
        data: { errorKind: 'directory_not_trusted' },
      });
      expect(vi.mocked(loadCliConfig)).not.toHaveBeenCalled();
    } finally {
      trustSpy.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('rejects restrictive sandbox config on initialWorkingDir restore and cleans up unstored config', async () => {
    const { workspaceDir, worktreesRoot, worktreeDir } =
      await makeWorkspaceWithWorktree();
    const innerConfig = bindRestoreMocksWithSandbox(
      { sessionExists: true },
      true,
    );

    const { agent, agentPromise } = await spawnAgent('trusted-parent-cap');
    try {
      await expect(
        agent.loadSession({
          cwd: workspaceDir,
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            [SESSION_INITIAL_CWD_META_KEY]: {
              path: worktreeDir,
              allowedRoots: [worktreesRoot],
            },
          },
        }),
      ).rejects.toMatchObject({
        code: -32003,
        data: { errorKind: 'restrictive_sandbox' },
      });
      expect(innerConfig.shutdown).toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    {
      label: 'standalone',
      meta: {
        [SESSION_SOURCE_META_KEY]: {
          sourceType: 'standalone',
          [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
        },
      },
    },
    {
      label: 'agent-host',
      meta: {
        [SESSION_SOURCE_META_KEY]: {
          sourceType: AGENT_HOST_SESSION_SOURCE_TYPE,
          sourceId: 'ah-1',
        },
      },
    },
  ])(
    'rejects initialCwd on unsupported session type ($label)',
    async ({ meta }) => {
      const { workspaceDir, worktreesRoot, worktreeDir } =
        await makeWorkspaceWithWorktree();
      bindRestoreMocksWithSandbox({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent('trusted-parent-cap');

      try {
        await expect(
          agent.loadSession({
            cwd: workspaceDir,
            sessionId: 'persisted-1',
            mcpServers: [],
            _meta: {
              ...meta,
              [SESSION_INITIAL_CWD_META_KEY]: {
                path: worktreeDir,
                allowedRoots: [worktreesRoot],
              },
            },
          }),
        ).rejects.toThrow('is not supported for this session type');
        expect(vi.mocked(loadCliConfig)).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('preserves bulk load replay _meta alongside SESSION_INITIAL_CWD_META_KEY', async () => {
    const { workspaceDir, worktreesRoot, worktreeDir } =
      await makeWorkspaceWithWorktree();
    bindRestoreMocksWithSandbox({
      sessionExists: true,
      resumedConversation: {
        messages: [{ role: 'user', parts: [{ text: 'hello' }] }],
      },
    });
    const { agent, agentPromise } = await spawnAgent('trusted-parent-cap');

    try {
      const response = (await agent.loadSession({
        cwd: workspaceDir,
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          [LOAD_REPLAY_MODE_META_KEY]: LOAD_REPLAY_BULK_MODE,
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: worktreeDir,
            allowedRoots: [worktreesRoot],
          },
        },
      })) as { _meta?: Record<string, unknown> };

      expect(response._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(worktreeDir);
      expect(response._meta?.[LOAD_REPLAY_META_KEY]).toBeDefined();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
