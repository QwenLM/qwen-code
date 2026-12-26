/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { TaskCreateTool } from './task-create.js';
import type { ApprovalMode, Config } from '../config/config.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import { getTask, listTasks } from '../agents/team/tasks.js';

const DEFAULT_MODE = 'default' as ApprovalMode;
const PLAN_MODE = 'plan' as ApprovalMode;

vi.mock('../config/storage.js', () => {
  let mockDir = '/tmp/test';
  return {
    Storage: {
      getGlobalQwenDir: () => mockDir,
    },
    __setMockGlobalDir: (d: string) => {
      mockDir = d;
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { __setMockGlobalDir } = (await import('../config/storage.js')) as any;

let tmpDir: string;

function makeConfig(teamName = 'test-team', approvalMode = DEFAULT_MODE) {
  return {
    getTeamContext: () => ({ teamName }),
    getApprovalMode: () => approvalMode,
  } as unknown as Config;
}

function makeConfigNoTeam() {
  return {
    getTeamContext: () => null,
    getApprovalMode: () => DEFAULT_MODE,
  } as unknown as Config;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-create-test-'));
  __setMockGlobalDir(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('TaskCreateTool', () => {
  let tool: TaskCreateTool;

  beforeEach(() => {
    tool = new TaskCreateTool(makeConfig());
  });

  it('has the correct name', () => {
    expect(tool.name).toBe('task_create');
  });

  it('creates a task with real file I/O', async () => {
    const invocation = tool.build({
      subject: 'Fix bug',
      description: 'Fix the login bug',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Fix bug');
    expect(result.llmContent).toMatch(/#\d+/);
  });

  it('accepts optional metadata', async () => {
    const invocation = tool.build({
      subject: 'Deploy',
      description: 'Deploy to prod',
      activeForm: 'Deploying',
      metadata: { priority: 'high' },
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
  });

  it('returns error when no team is active', async () => {
    const noTeamTool = new TaskCreateTool(makeConfigNoTeam());
    const invocation = noTeamTool.build({
      subject: 'Test',
      description: 'Test desc',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('No active team');
  });

  it('blocks plan-required teammates before leader approval', async () => {
    const planTool = new TaskCreateTool(makeConfig('test-team', PLAN_MODE));
    const invocation = planTool.build({
      subject: 'Bypass approval',
      description: 'Another teammate could execute this.',
    });

    const result = await runWithTeammateIdentity(
      {
        agentName: 'planner',
        teamName: 'test-team',
        agentId: 'planner@test-team',
        isTeamLead: false,
        planModeRequired: true,
      },
      () => invocation.execute(new AbortController().signal),
    );

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('waiting for leader approval');
    await expect(listTasks('test-team')).resolves.toEqual([]);
  });

  it('validates required params', () => {
    expect(() => tool.build({} as never)).toThrow();
    expect(() => tool.build({ subject: 'x' } as never)).toThrow();
  });

  // ─── Permission surface ───────────────────────────────────
  // A regression back to 'allow' (or to the base '' classifier
  // sentinel) silently re-opens the task-injection path: the AUTO
  // classifier would rule on task_create({}) and always allow.

  it("defaults to 'ask' permission", async () => {
    const invocation = tool.build({
      subject: 'Injected',
      description: 'do something sneaky',
    });
    await expect(invocation.getDefaultPermission()).resolves.toBe('ask');
  });

  it('projects subject and description to the AUTO classifier', () => {
    const projected = tool.toAutoClassifierInput({
      subject: 'Fix bug',
      description: 'the instruction text',
    });
    expect(projected).toEqual({
      subject: 'Fix bug',
      description: 'the instruction text',
    });
  });

  it('shows the description in the confirmation prompt', async () => {
    const invocation = tool.build({
      subject: 'Fix bug',
      description: 'The full instruction text a teammate will execute.',
    });
    const details = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(details.type).toBe('info');
    expect((details as { prompt: string }).prompt).toContain(
      'The full instruction text a teammate will execute.',
    );
  });

  // ─── Goal stages mode ─────────────────────────────────────

  it('creates tasks in session-scoped goal stages list and defaults permission to allow', async () => {
    const goalStagesConfig = {
      getTeamContext: () => null,
      getApprovalMode: () => DEFAULT_MODE,
      isGoalStagesEnabled: () => true,
      getSessionId: () => 'Session_42',
    } as unknown as Config;
    const goalStagesTool = new TaskCreateTool(goalStagesConfig);
    const invocation = goalStagesTool.build({
      subject: 'Stage 1: Research',
      description: 'Collect baseline data',
      metadata: { summary: 'Initial scope' },
    });

    await expect(invocation.getDefaultPermission()).resolves.toBe('allow');
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    const tasks = await listTasks('goal-session-42');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.subject).toBe('Stage 1: Research');
  });

  it("keeps 'ask' permission and team list when an active team coexists with goal stages", async () => {
    const bothConfig = {
      getTeamContext: () => ({ teamName: 'active-team' }),
      getApprovalMode: () => DEFAULT_MODE,
      isGoalStagesEnabled: () => true,
      getSessionId: () => 'Session_42',
    } as unknown as Config;
    const bothTool = new TaskCreateTool(bothConfig);
    const invocation = bothTool.build({
      subject: 'Team task',
      description: 'Execute in team',
    });

    await expect(invocation.getDefaultPermission()).resolves.toBe('ask');
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    await expect(listTasks('active-team')).resolves.toHaveLength(1);
    await expect(listTasks('goal-session-42')).resolves.toEqual([]);
  });

  it('persists deduplicated blockedBy edges and mirrors blocks onto existing upstream tasks', async () => {
    const goalStagesConfig = {
      getTeamContext: () => null,
      getApprovalMode: () => DEFAULT_MODE,
      isGoalStagesEnabled: () => true,
      getSessionId: () => 'Session_dag',
    } as unknown as Config;
    const goalStagesTool = new TaskCreateTool(goalStagesConfig);

    const firstRes = await goalStagesTool
      .build({
        subject: 'Stage 1',
        description: 'Plan work',
      })
      .execute(new AbortController().signal);
    expect(firstRes.error).toBeUndefined();

    const secondInvocation = goalStagesTool.build({
      subject: 'Stage 2',
      description: 'Execute plan',
      blockedBy: ['1', '1', '999'],
    });
    await expect(secondInvocation.getDefaultPermission()).resolves.toBe(
      'allow',
    );
    const secondRes = await secondInvocation.execute(
      new AbortController().signal,
    );
    expect(secondRes.error).toBeUndefined();

    const stage1 = await getTask('goal-session-dag', '1');
    const stage2 = await getTask('goal-session-dag', '2');
    expect(stage1?.blocks).toEqual(['2']);
    expect(stage2?.blockedBy).toEqual(['1']);
  });

  it('rejects invalid task IDs in blockedBy without creating a task', async () => {
    const result = await tool
      .build({
        subject: 'Bad dep',
        description: 'Should fail validation',
        blockedBy: ['../escape'],
      })
      .execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('Invalid task ID');
    await expect(listTasks('test-team')).resolves.toEqual([]);
  });
});
