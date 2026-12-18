/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Regression coverage for concurrent changes to a persisted team's owner. */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import type { TeamManager } from '../agents/team/TeamManager.js';
import { reattachTeamForSession } from '../agents/team/reattach-team.js';
import { readInbox, writeMessage } from '../agents/team/mailbox.js';
import { createTask, listTasks, updateTask } from '../agents/team/tasks.js';
import {
  getTeamDir,
  getTeamFilePath,
  getTasksDir,
  readTeamFile,
  writeTeamFile,
} from '../agents/team/teamHelpers.js';
import { TeamCreateTool } from './team-create.js';

vi.mock('../config/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/storage.js')>();
  let mockDir = '/tmp/test';
  return {
    ...actual,
    Storage: {
      getGlobalQwenDir: () => mockDir,
    },
    __setMockGlobalDir: (d: string) => {
      mockDir = d;
    },
  };
});

const hooks = vi.hoisted(() => ({
  afterRead: undefined as ((file: string) => Promise<void>) | undefined,
  afterRemove: undefined as ((file: string) => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const wrapped = {
    ...actual,
    async readFile(...args: Parameters<typeof actual.readFile>) {
      const contents = await actual.readFile(...args);
      await hooks.afterRead?.(String(args[0]));
      return contents;
    },
    async rm(...args: Parameters<typeof actual.rm>) {
      await actual.rm(...args);
      await hooks.afterRemove?.(String(args[0]));
    },
  };
  return { ...wrapped, default: wrapped };
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function pauseOnce(operation: keyof typeof hooks, file: string) {
  const reached = deferred();
  const resume = deferred();
  hooks[operation] = async (p) => {
    if (p !== file) return;
    hooks[operation] = undefined;
    reached.resolve();
    await resume.promise;
  };
  return { reached: reached.promise, release: resume.resolve };
}

function makeConfig(sessionId: string) {
  let manager: TeamManager | null = null;
  return {
    isAgentTeamEnabled: () => true,
    getArenaManager: () => null,
    getTeamManager: () => manager,
    getSubagentManager: () => null,
    getAgentsSettings: () => ({}),
    getSessionId: () => sessionId,
    setTeamManager: vi.fn((value: TeamManager | null) => {
      manager = value;
    }),
    setTeamContext: vi.fn(),
  } as unknown as Config;
}

function createTeam(config: Config) {
  return new TeamCreateTool(config)
    .build({ team_name: 'race' })
    .execute(new AbortController().signal);
}

describe('same-name team ownership', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reclaim-race-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tmpDir);
    await writeTeamFile('race', {
      name: 'race',
      createdAt: 1,
      leadAgentId: 'leader@race',
      leadSessionId: 'old-session',
      leadPid: spawnSync(process.execPath, ['-e', '']).pid!,
      members: [
        {
          agentId: 'worker@race',
          name: 'worker',
          joinedAt: 1,
          cwd: tmpDir,
          tmuxPaneId: '',
          subscriptions: [],
        },
      ],
    });
  });

  afterEach(async () => {
    hooks.afterRead = undefined;
    hooks.afterRemove = undefined;
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps the name reserved while the reclaimed directory is absent (#10209)', async () => {
    const removed = pauseOnce('afterRemove', getTeamDir('race'));
    const first = createTeam(makeConfig('first'));
    await removed.reached;
    const second = makeConfig('second');
    const contender = await createTeam(second).finally(removed.release);
    expect((await first).error).toBeUndefined();
    expect(contender.error).toBeDefined();
    // Even after lock release, another session in the same process sees a live owner.
    expect((await createTeam(second)).error?.message).toContain('live');
    expect(second.setTeamManager).not.toHaveBeenCalled();
    expect((await readTeamFile('race'))?.leadSessionId).toBe('first');
  });

  it('preserves the recovered generation when a creator races abandoned-task cleanup', async () => {
    await createTask('race', { subject: 'old work', description: '' });
    await updateTask('race', '1', { owner: 'worker', status: 'in_progress' });
    // A read report exercises inbox retention without preventing stale reclaim.
    const report = {
      from: 'worker',
      text: 'report',
      timestamp: 't',
      read: true,
    };
    await writeMessage('race', 'leader', report);
    await writeMessage('race', 'worker', { ...report, read: false });
    const cleanup = pauseOnce(
      'afterRead',
      path.join(getTasksDir('race'), '1.json'),
    );
    const oldSession = makeConfig('old-session');
    const recovery = reattachTeamForSession(oldSession);
    await cleanup.reached;
    const newSession = makeConfig('new-session');
    const contender = await createTeam(newSession).finally(cleanup.release);
    const result = await recovery;
    const manager = oldSession.getTeamManager();
    manager?.stopLeaderInboxPolling();

    expect(contender.error).toBeDefined();
    expect(newSession.setTeamManager).not.toHaveBeenCalled();
    expect(manager).not.toBeNull();
    expect(result).toMatchObject({
      status: 'reattached',
      unassignedTaskCount: 1,
    });
    expect(await readTeamFile('race')).toMatchObject({
      leadSessionId: 'old-session',
      leadPid: process.pid,
      members: [],
    });
    const [task] = await listTasks('race');
    expect(task).toMatchObject({ subject: 'old work', status: 'pending' });
    expect(task).not.toHaveProperty('owner');
    expect(await readInbox('race', 'leader')).toEqual([report]);
    expect(await readInbox('race', 'worker')).toEqual([]);
  });

  it('leaves the replacement team, tasks and inboxes intact when a delayed resume loses', async () => {
    const discovery = pauseOnce('afterRead', getTeamFilePath('race'));
    const oldSession = makeConfig('old-session');
    const recovery = reattachTeamForSession(oldSession);
    await discovery.reached;
    const newSession = makeConfig('new-session');
    const report = {
      from: 'worker',
      text: 'new work',
      timestamp: 't',
      read: false,
    };
    try {
      expect((await createTeam(newSession)).error).toBeUndefined();
      await createTask('race', {
        subject: 'replacement task',
        description: '',
      });
      await updateTask('race', '1', {
        owner: 'worker',
        status: 'in_progress',
      });
      await writeMessage('race', 'leader', report);
      await writeMessage('race', 'worker', report);
    } finally {
      discovery.release();
    }

    expect(await recovery).toBeNull();
    expect(oldSession.setTeamManager).not.toHaveBeenCalled();
    expect(newSession.setTeamManager).toHaveBeenCalledOnce();
    expect(await readTeamFile('race')).toMatchObject({
      leadSessionId: 'new-session',
      leadPid: process.pid,
    });
    expect(await listTasks('race')).toMatchObject([
      { subject: 'replacement task', status: 'in_progress', owner: 'worker' },
    ]);
    expect(await readInbox('race', 'leader')).toEqual([report]);
    expect(await readInbox('race', 'worker')).toEqual([report]);
  });
});
