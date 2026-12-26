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
const mockSwarmManagerStatic = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock('../agents/swarm/types.js', () => ({
  SWARM_COORDINATOR_NAME: 'coordinator',
  SWARM_MAX_LIVE_WORKERS: 8,
}));
vi.mock('../agents/swarm/identity.js', () => mockIdentity);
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

const mkMemberStatus = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  role: 'worker',
  addedBy: 'coordinator',
  agentId: name,
  workspaceMode: 'inherit',
  workspacePath: '/repo',
  state: 'working',
  awaitingApproval: false,
  postsCount: 1,
  lastPostSeq: 1,
  lastReadSeq: 1,
  unread: 0,
  ...extra,
});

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
        mkMemberStatus('coordinator', { role: 'coordinator', lastReadSeq: 2 }),
        mkMemberStatus('worker-a', {
          model: 'qwen3-coder',
          workspaceMode: 'share',
          workspacePath: '/repo-wt',
          worktreeBranch: 'swarm/worker-a',
          awaitingApproval: true,
          lastPostSeq: 2,
          unread: 1,
        }),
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
      messages: [] as Array<Record<string, unknown>>,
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
  let active =
    overrides.manager !== undefined ? overrides.manager : createMockManager();
  return {
    isSwarmEnabled: vi.fn(() => overrides.swarmEnabled ?? true),
    getSwarmManager: vi.fn(() => active),
    setSwarmManager: vi.fn((m: ReturnType<typeof createMockManager> | null) => {
      active = m;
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

  it('rejects all 5 tools when experimental.swarm is disabled', async () => {
    const config = createMockConfig({ swarmEnabled: false });
    const results = await Promise.all([
      new SwarmTool(config).build({ action: 'status' }).execute(signal),
      new SwarmPlanTool(config).build({ goal: 'x' }).execute(signal),
      new SwarmPostMessageTool(config).build({ text: 'hi' }).execute(signal),
      new SwarmReadBoardTool(config).build({}).execute(signal),
      new SwarmWaitTool(config).build({ since: 0 }).execute(signal),
    ]);
    for (const r of results) {
      expect(r.error?.message).toContain('experimental.swarm');
    }
  });

  it('swarm(add/status/models/model/kill/title) delegates and emits SwarmResultDisplay', async () => {
    const manager = createMockManager();
    const tool = new SwarmTool(createMockConfig({ manager }));
    const run = (params: Parameters<SwarmTool['build']>[0]) =>
      tool.build(params).execute(signal);

    const addRes = await run({
      action: 'add',
      name: 'worker-a',
      brief: 'Own auth.ts',
      workspace: 'share',
    });
    expect(addRes.error).toBeUndefined();
    expect(addRes.returnDisplay as SwarmResultDisplay).toMatchObject({
      type: 'swarm_result',
      swarmId: 'swarm-1',
      title: 'Fix auth bug',
      action: 'add',
      head: 1,
      memberCount: 2,
      workingCount: 1,
    });

    const statusRes = await run({ action: 'status' });
    expect((statusRes.returnDisplay as SwarmResultDisplay).action).toBe(
      'status',
    );
    expect(String(statusRes.llmContent)).toContain('awaiting_approval');
    expect(
      String((await run({ action: 'models', all: true })).llmContent),
    ).toContain('qwen3-coder');
    expect(
      String(
        (await run({ action: 'model', name: 'worker-a', model: 'qwen3-max' }))
          .llmContent,
      ),
    ).toContain('qwen3-max');
    expect(
      String((await run({ action: 'kill', name: 'worker-a' })).llmContent),
    ).toContain('worktree removed');
    const titleRes = await run({ action: 'title', title: 'New Title' });
    expect((titleRes.returnDisplay as SwarmResultDisplay).title).toBe(
      'New Title',
    );
  });

  it('swarm_plan enforces Coordinator-only execution and forwards partial patches', async () => {
    const manager = createMockManager();
    const tool = new SwarmPlanTool(createMockConfig({ manager }));
    mockIdentity.isSwarmWorker.mockReturnValue(true);
    expect(
      (await tool.build({ goal: 'hijack' }).execute(signal)).error?.message,
    ).toContain('Only the Swarm Coordinator');
    expect(manager.updatePlan).not.toHaveBeenCalled();

    mockIdentity.isSwarmWorker.mockReturnValue(false);
    const workItem = {
      id: 'wi-1',
      title: 'Tools',
      owners: ['worker-a'],
      status: 'running' as const,
      submissionState: 'submitted' as const,
      verificationState: 'pending' as const,
    };
    const coordRes = await tool
      .build({ goal: 'Ship Swarm', upsertWorkItems: [workItem] })
      .execute(signal);
    expect(coordRes.error).toBeUndefined();
    expect(manager.updatePlan).toHaveBeenCalledWith('coordinator', {
      goal: 'Ship Swarm',
      upsertWorkItems: [workItem],
    });
  });

  it('post_message, read_board, and non-blocking swarm_wait map params and format outputs', async () => {
    const manager = createMockManager();
    const config = createMockConfig({ manager });
    mockIdentity.getSwarmMemberName.mockReturnValue('worker-a');

    const postRes = await new SwarmPostMessageTool(config)
      .build({
        text: '@verifier check #1',
        request_id: 'req-42',
        waiting_on: ['verifier'],
      })
      .execute(signal);
    expect(manager.postMessage).toHaveBeenCalledWith('worker-a', {
      text: '@verifier check #1',
      requestId: 'req-42',
      waitingOn: ['verifier'],
    });
    expect(String(postRes.llmContent)).toContain('Unknown mention @ghost');

    mockIdentity.getSwarmMemberName.mockReturnValue('verifier');
    const readRes = await new SwarmReadBoardTool(config)
      .build({ since: 1, limit: 10 })
      .execute(signal);
    expect(String(readRes.llmContent)).toContain(
      '#2 [@worker-a]: Submitted fix for #1',
    );

    mockIdentity.getSwarmMemberName.mockReturnValue(undefined);
    const parkedRes = await new SwarmWaitTool(config)
      .build({ since: 3, mentions_only: true, waiting_on: ['worker-a'] })
      .execute(signal);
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
    const immRes = await new SwarmWaitTool(config)
      .build({ since: 3 })
      .execute(signal);
    expect(String(immRes.llmContent)).toContain('already arrived');
  });

  it('bundled swarm SKILL.md defines disable-model-invocation, argument-hint, and key policies', async () => {
    const skillPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../skills/bundled/swarm/SKILL.md',
    );
    const content = await fs.readFile(skillPath, 'utf8');
    for (const token of [
      'name: swarm',
      'disable-model-invocation: true',
      "argument-hint: '<goal>'",
      'swarm_plan',
      'submissionState',
      'verificationState',
      'kill',
    ]) {
      expect(content).toContain(token);
    }
  });
});
