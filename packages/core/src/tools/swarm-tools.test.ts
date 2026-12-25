/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const mockIdentity = vi.hoisted(() => ({
  getSwarmMemberName: vi.fn<() => string | undefined>(() => undefined),
  isSwarmWorker: vi.fn<() => boolean>(() => false),
}));

const mockSwarmManagerStatic = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock('../agents/swarm/types.js', () => ({
  SWARM_COORDINATOR_NAME: 'coordinator',
  SWARM_MAX_LIVE_WORKERS: 8,
}));

vi.mock('../agents/swarm/identity.js', () => ({
  getSwarmMemberName: mockIdentity.getSwarmMemberName,
  isSwarmWorker: mockIdentity.isSwarmWorker,
}));

vi.mock('../agents/swarm/swarm-manager.js', () => ({
  SwarmManager: mockSwarmManagerStatic,
}));

import { SwarmTool } from './swarm-tool.js';
import { SwarmPlanTool } from './swarm-plan.js';
import { SwarmPostMessageTool } from './swarm-post-message.js';
import { SwarmReadBoardTool } from './swarm-read-board.js';
import { SwarmWaitTool } from './swarm-wait.js';
import type { Config } from '../config/config.js';
import type { SwarmResultDisplay } from './tools.js';

function createMockManager() {
  return {
    getSwarmId: vi.fn(() => 'swarm-1'),
    getSessionId: vi.fn(() => 'sess-1'),
    add: vi.fn(async () => ({
      swarmId: 'swarm-1',
      title: 'Fix auth bug',
      createdAt: 1700000000000,
      added: [{ name: 'worker-a', role: 'worker', state: 'working' }],
      briefPosts: [{ seq: 1, agent: 'coordinator', text: '@worker-a fix it' }],
      head: 1,
    })),
    status: vi.fn(async () => ({
      swarmId: 'swarm-1',
      sessionId: 'sess-1',
      title: 'Fix auth bug',
      createdAt: 1700000000000,
      head: 2,
      revision: 3,
      members: [
        {
          name: 'coordinator',
          role: 'coordinator',
          addedBy: 'coordinator',
          agentId: 'coord',
          workspaceMode: 'inherit',
          workspacePath: '/repo',
          state: 'working',
          awaitingApproval: false,
          postsCount: 1,
          lastPostSeq: 1,
          lastReadSeq: 2,
          unread: 0,
        },
        {
          name: 'worker-a',
          role: 'worker',
          addedBy: 'coordinator',
          agentId: 'wa',
          model: 'qwen3-coder',
          workspaceMode: 'share',
          workspacePath: '/repo-wt',
          worktreeBranch: 'swarm/worker-a',
          state: 'working',
          awaitingApproval: true,
          postsCount: 1,
          lastPostSeq: 2,
          lastReadSeq: 1,
          unread: 1,
        },
      ],
    })),
    models: vi.fn(() => ({
      currentModel: 'qwen3-coder',
      models: [{ id: 'qwen3-coder', label: 'Qwen3 Coder', isCurrent: true }],
    })),
    switchModel: vi.fn(async () => ({
      switched: [
        {
          name: 'worker-a',
          previousModel: 'qwen3-coder',
          newModel: 'qwen3-max',
          state: 'waiting',
        },
      ],
      skipped: [],
    })),
    kill: vi.fn(async () => ({
      name: 'worker-a',
      killedAt: 1700000010000,
      worktreeRemoved: true,
    })),
    setTitle: vi.fn(async () => ({
      swarmId: 'swarm-1',
      title: 'New Title',
      updatedAt: 1700000020000,
    })),
    postMessage: vi.fn(async () => ({
      seq: 3,
      head: 3,
      mentions: ['verifier'],
      all: false,
      refs: [1],
      deduplicated: false,
      warnings: ['Unknown mention @ghost'],
    })),
    readBoard: vi.fn(async () => ({
      head: 3,
      lastReadSeq: 3,
      unread: 0,
      messages: [
        {
          seq: 2,
          agent: 'worker-a',
          text: 'Submitted fix for #1',
          mentions: ['coordinator'],
          all: false,
          refs: [1],
          ts: 1700000005000,
        },
      ],
    })),
    wait: vi.fn(async () => ({
      parked: true,
      head: 3,
      waitSince: 3,
      mentionsOnly: true,
      messages: [] as Array<{
        seq: number;
        agent: string;
        text: string;
        mentions: string[];
        all: boolean;
        refs: number[];
        ts: number;
      }>,
    })),
    updatePlan: vi.fn(async () => ({
      updatedAt: 1700000030000,
      totalWorkItems: 2,
      doneWorkItems: 1,
      threadsCount: 1,
      revision: 4,
    })),
  };
}

function createMockConfig(
  overrides: {
    swarmEnabled?: boolean;
    manager?: ReturnType<typeof createMockManager> | null;
  } = {},
) {
  let activeManager =
    overrides.manager !== undefined ? overrides.manager : createMockManager();
  return {
    isSwarmEnabled: vi.fn(() => overrides.swarmEnabled ?? true),
    getSwarmManager: vi.fn(() => activeManager),
    setSwarmManager: vi.fn((m: ReturnType<typeof createMockManager> | null) => {
      activeManager = m;
    }),
    getSessionId: vi.fn(() => 'sess-1'),
  } as unknown as Config;
}

const signal = new AbortController().signal;

describe('Swarm native tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIdentity.getSwarmMemberName.mockReturnValue(undefined);
    mockIdentity.isSwarmWorker.mockReturnValue(false);
  });

  it('rejects all 5 tools cleanly when experimental.swarm is disabled', async () => {
    const config = createMockConfig({ swarmEnabled: false });

    const r1 = await new SwarmTool(config)
      .build({ action: 'status' })
      .execute(signal);
    const r2 = await new SwarmPlanTool(config)
      .build({ goal: 'x' })
      .execute(signal);
    const r3 = await new SwarmPostMessageTool(config)
      .build({ text: 'hi' })
      .execute(signal);
    const r4 = await new SwarmReadBoardTool(config).build({}).execute(signal);
    const r5 = await new SwarmWaitTool(config)
      .build({ since: 0 })
      .execute(signal);

    for (const r of [r1, r2, r3, r4, r5]) {
      expect(r.error?.message).toContain('experimental.swarm');
    }
  });

  it('swarm(add) returns structured SwarmResultDisplay metadata for Web Shell Open Swarm', async () => {
    const manager = createMockManager();
    const config = createMockConfig({ manager });
    const tool = new SwarmTool(config);

    const res = await tool
      .build({
        action: 'add',
        name: 'worker-a',
        brief: 'Own auth.ts',
        workspace: 'share',
      })
      .execute(signal);

    expect(res.error).toBeUndefined();
    expect(manager.add).toHaveBeenCalledWith('coordinator', {
      name: 'worker-a',
      brief: 'Own auth.ts',
      workspace: 'share',
    });
    const display = res.returnDisplay as SwarmResultDisplay;
    expect(display).toMatchObject({
      type: 'swarm_result',
      swarmId: 'swarm-1',
      title: 'Fix auth bug',
      action: 'add',
      createdAt: 1700000000000,
      head: 1,
      memberCount: 2,
      workingCount: 1,
    });
    expect(display.summary).toContain('worker-a');
  });

  it('swarm(status/models/model/kill/title) delegates accurately and emits SwarmResultDisplay', async () => {
    const manager = createMockManager();
    const config = createMockConfig({ manager });
    const tool = new SwarmTool(config);

    const statusRes = await tool.build({ action: 'status' }).execute(signal);
    expect((statusRes.returnDisplay as SwarmResultDisplay).action).toBe(
      'status',
    );
    expect(String(statusRes.llmContent)).toContain('awaiting_approval');

    const modelsRes = await tool
      .build({ action: 'models', all: true })
      .execute(signal);
    expect(manager.models).toHaveBeenCalledWith(true);
    expect(String(modelsRes.llmContent)).toContain('qwen3-coder');

    const switchRes = await tool
      .build({ action: 'model', name: 'worker-a', model: 'qwen3-max' })
      .execute(signal);
    expect(manager.switchModel).toHaveBeenCalledWith('coordinator', {
      name: 'worker-a',
      model: 'qwen3-max',
    });
    expect(String(switchRes.llmContent)).toContain('qwen3-max');

    const killRes = await tool
      .build({ action: 'kill', name: 'worker-a' })
      .execute(signal);
    expect(manager.kill).toHaveBeenCalledWith('coordinator', {
      name: 'worker-a',
    });
    expect(String(killRes.llmContent)).toContain('worktree removed');

    const titleRes = await tool
      .build({ action: 'title', title: 'New Title' })
      .execute(signal);
    expect(manager.setTitle).toHaveBeenCalledWith('coordinator', {
      title: 'New Title',
    });
    expect((titleRes.returnDisplay as SwarmResultDisplay).title).toBe(
      'New Title',
    );
  });

  it('swarm_plan enforces Coordinator-only execution and forwards partial patches', async () => {
    const manager = createMockManager();
    const config = createMockConfig({ manager });
    const tool = new SwarmPlanTool(config);

    mockIdentity.isSwarmWorker.mockReturnValue(true);
    const workerRes = await tool.build({ goal: 'hijack' }).execute(signal);
    expect(workerRes.error?.message).toContain('Only the Swarm Coordinator');
    expect(manager.updatePlan).not.toHaveBeenCalled();

    mockIdentity.isSwarmWorker.mockReturnValue(false);
    const coordRes = await tool
      .build({
        goal: 'Ship Swarm',
        upsertWorkItems: [
          {
            id: 'wi-1',
            title: 'Tools',
            owners: ['worker-a'],
            status: 'running',
            submissionState: 'submitted',
            verificationState: 'pending',
          },
        ],
      })
      .execute(signal);
    expect(coordRes.error).toBeUndefined();
    expect(manager.updatePlan).toHaveBeenCalledWith('coordinator', {
      goal: 'Ship Swarm',
      upsertWorkItems: [
        {
          id: 'wi-1',
          title: 'Tools',
          owners: ['worker-a'],
          status: 'running',
          submissionState: 'submitted',
          verificationState: 'pending',
        },
      ],
    });
    expect(String(coordRes.llmContent)).toContain('1/2 work items done');
  });

  it('post_message maps snake_case params and surfaces mention warnings', async () => {
    const manager = createMockManager();
    const config = createMockConfig({ manager });
    mockIdentity.getSwarmMemberName.mockReturnValue('worker-a');

    const res = await new SwarmPostMessageTool(config)
      .build({
        text: '@verifier please check #1',
        request_id: 'req-42',
        waiting_on: ['verifier'],
      })
      .execute(signal);

    expect(res.error).toBeUndefined();
    expect(manager.postMessage).toHaveBeenCalledWith('worker-a', {
      text: '@verifier please check #1',
      requestId: 'req-42',
      waitingOn: ['verifier'],
    });
    expect(String(res.llmContent)).toContain('Posted #3');
    expect(String(res.llmContent)).toContain('Unknown mention @ghost');
  });

  it('read_board forwards cursors and formats messages cleanly', async () => {
    const manager = createMockManager();
    const config = createMockConfig({ manager });
    mockIdentity.getSwarmMemberName.mockReturnValue('verifier');

    const res = await new SwarmReadBoardTool(config)
      .build({ since: 1, limit: 10 })
      .execute(signal);

    expect(manager.readBoard).toHaveBeenCalledWith('verifier', {
      since: 1,
      limit: 10,
    });
    expect(String(res.llmContent)).toContain('Board head: #3');
    expect(String(res.llmContent)).toContain(
      '#2 [@worker-a]: Submitted fix for #1',
    );
  });

  it('swarm_wait is strictly non-blocking for both immediate unseen posts and deferred park', async () => {
    const manager = createMockManager();
    const config = createMockConfig({ manager });

    const parkedRes = await new SwarmWaitTool(config)
      .build({ since: 3, mentions_only: true, waiting_on: ['worker-a'] })
      .execute(signal);
    expect(manager.wait).toHaveBeenCalledWith('coordinator', {
      since: 3,
      mentionsOnly: true,
      waitingOn: ['worker-a'],
    });
    expect(String(parkedRes.llmContent)).toContain('Deferred park armed');

    manager.wait.mockResolvedValueOnce({
      parked: false,
      head: 4,
      waitSince: 3,
      mentionsOnly: true,
      messages: [
        {
          seq: 4,
          agent: 'worker-a',
          text: '@coordinator ready',
          mentions: ['coordinator'],
          all: false,
          refs: [],
          ts: 1700000040000,
        },
      ],
    });
    const immediateRes = await new SwarmWaitTool(config)
      .build({ since: 3 })
      .execute(signal);
    expect(String(immediateRes.llmContent)).toContain('already arrived');
    expect(String(immediateRes.llmContent)).toContain('#4 [@worker-a]');
  });

  it('bundled swarm SKILL.md defines disable-model-invocation, argument-hint, and key policies', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const skillPath = path.resolve(here, '../skills/bundled/swarm/SKILL.md');
    const content = await fs.readFile(skillPath, 'utf8');
    expect(content).toContain('name: swarm');
    expect(content).toContain('disable-model-invocation: true');
    expect(content).toContain("argument-hint: '<goal>'");
    expect(content).toContain('swarm_plan');
    expect(content).toContain('submissionState');
    expect(content).toContain('verificationState');
    expect(content).toContain('kill');
  });
});
