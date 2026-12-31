/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  deriveSessionTeamName,
  IN_PROCESS_TEAMMATE_TASK_TYPE,
  TaskRegistry,
  type AgentUnifiedTask,
  type TaskListItem,
} from '@qwen-code/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  handleSessionTeam,
  readHarnessTeamConfig,
  type PersistedAgentTeamConfig,
  type SessionTeamHost,
} from './session-team.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';
const DERIVED_TEAM = deriveSessionTeamName(SESSION_ID);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-session-team-'));
  tempDirs.push(dir);
  return dir;
}

async function writeHarnessRoster(
  configHomeDir: string,
  teamName: string,
  config: PersistedAgentTeamConfig,
): Promise<void> {
  const encoded = `v-${Buffer.from(teamName, 'utf8').toString('base64url')}`;
  const teamDir = path.join(configHomeDir, 'teams', encoded);
  await mkdir(teamDir, { recursive: true });
  await writeFile(
    path.join(teamDir, 'config.json'),
    JSON.stringify(config, null, 2),
    'utf8',
  );
}

function makeTeammateTask(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    id: 'a-researcher',
    sessionId: SESSION_ID,
    type: IN_PROCESS_TEAMMATE_TASK_TYPE,
    status: 'running',
    description: 'Investigate auth flow',
    startTime: 1_700_000_005_000,
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    agentId: `researcher@${DERIVED_TEAM}`,
    agentName: 'researcher',
    agentType: 'Explore',
    resolvedModel: 'qwen3-coder-plus',
    prompt: 'Inspect auth',
    color: 'cyan',
    isBackgrounded: true,
    taskId: 'task-1',
    teamName: DERIVED_TEAM,
    isIdle: false,
    ...overrides,
  };
}

function makeHost(overrides: Partial<SessionTeamHost> = {}): SessionTeamHost {
  return {
    isLive: (id) => id === SESSION_ID,
    getTaskRegistry: () => undefined,
    listTasks: async () => [],
    isLeadActive: () => false,
    isAgentTeamsEnabled: () => true,
    readTeamConfig: async () => null,
    now: () => 1_700_000_010_000,
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('handleSessionTeam', () => {
  it.each([
    {},
    { sessionId: '' },
    { sessionId: 42 },
    { sessionId: SESSION_ID, teamName: '' },
    { sessionId: SESSION_ID, teamName: '   ' },
    { sessionId: SESSION_ID, teamName: 'x'.repeat(129) },
    { sessionId: SESSION_ID, teamName: 123 },
    { sessionId: SESSION_ID, createdAt: 0 },
    { sessionId: SESSION_ID, createdAt: -5 },
    { sessionId: SESSION_ID, createdAt: 1.5 },
    { sessionId: SESSION_ID, createdAt: '100' },
  ])('rejects invalid params %j', async (params) => {
    await expect(handleSessionTeam(params, makeHost())).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('rejects a non-live session', async () => {
    await expect(
      handleSessionTeam(
        { sessionId: SESSION_ID },
        makeHost({ isLive: () => false }),
      ),
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('Session not found'),
    });
  });

  it('returns not_found when no live teammate tasks or persisted roster exist', async () => {
    const result = await handleSessionTeam(
      { sessionId: SESSION_ID.toUpperCase() },
      makeHost(),
    );
    expect(result).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      state: 'not_found',
      team: null,
    });
  });

  it('returns ended when a specific teamName is requested and absent', async () => {
    const result = await handleSessionTeam(
      { sessionId: SESSION_ID, teamName: 'retired-team' },
      makeHost(),
    );
    expect(result).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      state: 'ended',
      team: null,
    });
  });

  it('projects live teammate tasks, persisted roster metadata, and shared tasks', async () => {
    const configHome = await makeTempDir();
    const createdAtIso = new Date(1_700_000_000_000).toISOString();
    const updatedAtIso = new Date(1_700_000_008_000).toISOString();
    await writeHarnessRoster(configHome, DERIVED_TEAM, {
      name: DERIVED_TEAM,
      leadSessionId: SESSION_ID,
      createdAt: createdAtIso,
      updatedAt: updatedAtIso,
      members: [
        {
          name: 'team-lead',
          agentId: SESSION_ID,
          agentType: 'team-lead',
          sessionId: SESSION_ID,
          status: 'running',
          joinedAt: createdAtIso,
          updatedAt: updatedAtIso,
        },
        {
          name: 'researcher',
          agentId: `researcher@${DERIVED_TEAM}`,
          agentType: 'Explore',
          resolvedModel: 'qwen3-coder-plus',
          sessionId: 'child-session-1',
          status: 'running',
          color: 'cyan',
          joinedAt: createdAtIso,
          updatedAt: updatedAtIso,
        },
        {
          name: 'reviewer',
          agentId: `reviewer@${DERIVED_TEAM}`,
          agentType: 'Plan',
          status: 'stopped',
          color: 'purple',
          joinedAt: createdAtIso,
          updatedAt: updatedAtIso,
        },
      ],
    });

    const registry = new TaskRegistry();
    registry.register(
      makeTeammateTask({
        progress: {
          isSubagentProgress: true,
          agentName: 'researcher',
          recentActivity: [
            {
              id: 'act-1',
              type: 'tool_call',
              content: 'Read auth.ts',
              description: 'Reading auth.ts',
              status: 'running',
            },
          ],
        },
      }),
    );
    registry.register(
      makeTeammateTask({
        id: 'a-tester',
        agentId: `tester@${DERIVED_TEAM}`,
        agentName: 'tester',
        agentType: 'general-purpose',
        status: 'running',
        isIdle: true,
        color: 'green',
      }),
    );

    const tasks: TaskListItem[] = [
      {
        id: '1',
        subject: 'Audit login flow',
        description: 'Check token verification',
        activeForm: 'Auditing login flow',
        owner: 'team-lead',
        status: 'in_progress',
        blocks: ['2'],
        blockedBy: [],
        metadata: {
          submissionState: 'submitted',
          submissionSummary: 'Initial notes ready',
          verification: { state: 'passed', summary: 'All checks green' },
        },
      },
      {
        id: '2',
        subject: 'Internal housekeeping',
        description: 'Hidden from UI',
        status: 'pending',
        blocks: [],
        blockedBy: [],
        metadata: { _internal: true },
      },
    ];

    const result = await handleSessionTeam(
      { sessionId: SESSION_ID },
      makeHost({
        getTaskRegistry: () => registry,
        listTasks: async () => tasks,
        isLeadActive: () => true,
        getConfigHomeDir: () => configHome,
        readTeamConfig: undefined,
      }),
    );

    expect(result).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      state: 'live',
      team: {
        name: DERIVED_TEAM,
        createdAt: 1_700_000_000_000,
        leadAgentId: SESSION_ID,
        leadSessionId: SESSION_ID,
        updatedAt: 1_700_000_010_000,
        members: [
          {
            agentId: SESSION_ID,
            name: 'team-lead',
            isLead: true,
            status: 'running',
            joinedAt: 1_700_000_000_000,
            lastActivityAt: 1_700_000_008_000,
            currentActivity: 'Auditing login flow',
            sessionId: SESSION_ID,
          },
          {
            agentId: `researcher@${DERIVED_TEAM}`,
            name: 'researcher',
            isLead: false,
            status: 'running',
            agentType: 'Explore',
            model: 'qwen3-coder-plus',
            color: 'cyan',
            currentActivity: 'Reading auth.ts',
            joinedAt: 1_700_000_000_000,
            lastActivityAt: 1_700_000_008_000,
            sessionId: 'child-session-1',
          },
          {
            agentId: `reviewer@${DERIVED_TEAM}`,
            name: 'reviewer',
            isLead: false,
            status: 'completed',
            agentType: 'Plan',
            color: 'purple',
            joinedAt: 1_700_000_000_000,
            lastActivityAt: 1_700_000_008_000,
          },
          {
            agentId: `tester@${DERIVED_TEAM}`,
            name: 'tester',
            isLead: false,
            status: 'idle',
            agentType: 'general-purpose',
            model: 'qwen3-coder-plus',
            color: 'green',
            joinedAt: 1_700_000_005_000,
          },
        ],
        tasks: [
          {
            id: '1',
            subject: 'Audit login flow',
            description: 'Check token verification',
            activeForm: 'Auditing login flow',
            owner: 'team-lead',
            status: 'in_progress',
            blocks: ['2'],
            blockedBy: [],
            submissionState: 'submitted',
            verificationState: 'passed',
            submissionSummary: 'Initial notes ready',
            verificationSummary: 'All checks green',
          },
        ],
      },
    });
  });

  it('returns replaced when createdAt does not match the team snapshot', async () => {
    const registry = new TaskRegistry();
    registry.register(makeTeammateTask({ startTime: 1_700_000_005_000 }));

    const result = await handleSessionTeam(
      { sessionId: SESSION_ID, createdAt: 1_700_000_001_000 },
      makeHost({ getTaskRegistry: () => registry }),
    );
    expect(result).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      state: 'replaced',
      team: null,
    });
  });

  it('returns persisted when only a stopped disk roster exists and ignores other sessions', async () => {
    const configHome = await makeTempDir();
    const createdAtIso = new Date(1_700_000_000_000).toISOString();
    await writeHarnessRoster(configHome, DERIVED_TEAM, {
      name: DERIVED_TEAM,
      leadSessionId: SESSION_ID,
      createdAt: createdAtIso,
      updatedAt: createdAtIso,
      members: [
        {
          name: 'team-lead',
          agentId: SESSION_ID,
          status: 'idle',
          joinedAt: createdAtIso,
        },
        {
          name: 'worker',
          agentId: `worker@${DERIVED_TEAM}`,
          status: 'stopped',
          joinedAt: createdAtIso,
        },
      ],
    });
    await writeHarnessRoster(configHome, 'other-team', {
      name: 'other-team',
      leadSessionId: '22222222-2222-4222-8222-22222222222b',
      createdAt: createdAtIso,
      updatedAt: createdAtIso,
      members: [],
    });

    const persisted = await handleSessionTeam(
      { sessionId: SESSION_ID },
      makeHost({
        getConfigHomeDir: () => configHome,
        readTeamConfig: undefined,
      }),
    );
    expect(persisted).toMatchObject({
      v: 1,
      sessionId: SESSION_ID,
      state: 'persisted',
      team: { name: DERIVED_TEAM },
    });

    const foreign = await handleSessionTeam(
      { sessionId: SESSION_ID, teamName: 'other-team' },
      makeHost({
        getConfigHomeDir: () => configHome,
        readTeamConfig: undefined,
      }),
    );
    expect(foreign).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      state: 'ended',
      team: null,
    });
  });

  it('maps killed and failed live teammate tasks accurately', async () => {
    const registry = new TaskRegistry();
    registry.register(
      makeTeammateTask({
        id: 'a-1',
        agentId: 'a1',
        agentName: 'alpha',
        status: 'killed',
        endTime: 1_700_000_009_000,
      }),
    );
    registry.register(
      makeTeammateTask({
        id: 'a-2',
        agentId: 'a2',
        agentName: 'beta',
        status: 'failed',
      }),
    );

    const result = (await handleSessionTeam(
      { sessionId: SESSION_ID },
      makeHost({ getTaskRegistry: () => registry }),
    )) as {
      team: { members: Array<{ name: string; status: string }> };
    };
    expect(result.team.members.map((m) => [m.name, m.status])).toEqual([
      ['team-lead', 'idle'],
      ['alpha', 'cancelled'],
      ['beta', 'failed'],
    ]);
  });

  it('deduplicates multiple live tasks for the same teammate, preferring active over terminal', async () => {
    const registry = new TaskRegistry();
    registry.register(
      makeTeammateTask({
        id: 'a-old',
        agentId: `researcher@${DERIVED_TEAM}`,
        agentName: 'researcher',
        status: 'killed',
        startTime: 1_700_000_001_000,
      }),
    );
    registry.register(
      makeTeammateTask({
        id: 'a-new',
        agentId: `researcher@${DERIVED_TEAM}`,
        agentName: 'researcher',
        status: 'running',
        startTime: 1_700_000_005_000,
      }),
    );

    const result = (await handleSessionTeam(
      { sessionId: SESSION_ID },
      makeHost({ getTaskRegistry: () => registry }),
    )) as {
      team: { members: Array<{ name: string; status: string }> };
    };
    expect(result.team.members.map((m) => [m.name, m.status])).toEqual([
      ['team-lead', 'idle'],
      ['researcher', 'running'],
    ]);
  });

  it('handles missing or corrupt harness config files gracefully', async () => {
    const configHome = await makeTempDir();
    expect(await readHarnessTeamConfig('missing-team', configHome)).toBeNull();

    const encoded = `v-${Buffer.from('corrupt-team', 'utf8').toString('base64url')}`;
    const dir = path.join(configHome, 'teams', encoded);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'config.json'), '{not-json', 'utf8');
    expect(await readHarnessTeamConfig('corrupt-team', configHome)).toBeNull();
  });
});
