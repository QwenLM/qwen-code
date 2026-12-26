/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Content } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../../config/config.js';
import { AgentEventEmitter, AgentEventType } from '../runtime/agent-events.js';
import type { AgentCore } from '../runtime/agent-core.js';
import { ContextState } from '../runtime/agent-headless.js';
import { AgentInteractive } from '../runtime/agent-interactive.js';
import { AgentStatus, isTerminalStatus } from '../runtime/agent-types.js';
import { ToolConfirmationOutcome } from '../../tools/tools.js';
import {
  SwarmManager,
  type SwarmWorkerFactory,
  type SwarmWorkerSpawnRequest,
} from './swarm-manager.js';
import {
  SWARM_COORDINATOR_NAME,
  SwarmEventType,
  type SwarmApprovalRequestEvent,
} from './types.js';

interface MockWorkerRecord {
  request: SwarmWorkerSpawnRequest;
  emitter: AgentEventEmitter;
  enqueued: string[];
  switchCalls: Array<{
    model: string;
    hasRuntimeViewKey: boolean;
    runtimeView: unknown;
  }>;
  model: string;
  status: AgentStatus;
  history: Content[];
  aborted: boolean;
  onTurnSettled:
    | ((info: {
        roundError?: string;
        cancelled: boolean;
        hadToolFailure: boolean;
      }) => string | null | undefined | Promise<string | null | undefined>)
    | null;
  agent: AgentInteractive;
}

function createMockWorkerFactory(): {
  factory: SwarmWorkerFactory;
  workers: Map<string, MockWorkerRecord>;
} {
  const workers = new Map<string, MockWorkerRecord>();
  const factory: SwarmWorkerFactory = async (request) => {
    const emitter = new AgentEventEmitter();
    const record: MockWorkerRecord = {
      request,
      emitter,
      enqueued: request.initialTask ? [request.initialTask] : [],
      switchCalls: [],
      model: request.member.model ?? 'qwen3-coder-plus',
      status: request.initialTask ? AgentStatus.RUNNING : AgentStatus.IDLE,
      history: request.initialHistory ? [...request.initialHistory] : [],
      aborted: false,
      onTurnSettled: null,
      agent: null as unknown as AgentInteractive,
    };
    const mockAgent = {
      enqueueMessage: (msg: string) => {
        record.enqueued.push(msg);
        record.status = AgentStatus.RUNNING;
        emitter.emit(AgentEventType.STATUS_CHANGE, {
          agentId: request.member.agentId,
          previousStatus: AgentStatus.IDLE,
          newStatus: AgentStatus.RUNNING,
          timestamp: Date.now(),
        });
      },
      switchModel: async (
        newModel: string,
        opts?: { notice?: string; runtimeView?: unknown },
      ) => {
        if (record.status === AgentStatus.RUNNING) {
          throw new Error('Cannot switch model while running');
        }
        // Mirrors AgentInteractive.switchModel's terminal-state guard.
        if (isTerminalStatus(record.status)) {
          throw new Error(
            `Cannot switch model in terminal state "${record.status}"`,
          );
        }
        record.switchCalls.push({
          model: newModel,
          hasRuntimeViewKey: opts ? 'runtimeView' in opts : false,
          runtimeView: opts?.runtimeView,
        });
        record.model = newModel;
        if (opts?.notice) record.enqueued.push(opts.notice);
      },
      abort: () => {
        record.aborted = true;
        record.status = AgentStatus.CANCELLED;
      },
      getStatus: () => record.status,
      getModel: () => record.model,
      getChatHistory: () => [...record.history],
      getEventEmitter: () => emitter,
      setOnTurnSettled: (cb: MockWorkerRecord['onTurnSettled']) => {
        record.onTurnSettled = cb;
      },
    } as unknown as AgentInteractive;
    record.agent = mockAgent;
    workers.set(request.member.name, record);
    return { agent: mockAgent, cleanup: () => {} };
  };
  return { factory, workers };
}

function setWorkerIdle(worker: MockWorkerRecord): void {
  worker.status = AgentStatus.IDLE;
  worker.emitter.emit(AgentEventType.STATUS_CHANGE, {
    agentId: worker.request.member.agentId,
    previousStatus: AgentStatus.RUNNING,
    newStatus: AgentStatus.IDLE,
    timestamp: Date.now(),
  });
}

function createMinimalConfig(
  targetDir: string,
  sessionId = 'sess-mgr',
): Config {
  return {
    getSessionId: () => sessionId,
    getTargetDir: () => targetDir,
    getProjectRoot: () => targetDir,
    getModel: () => 'qwen3-coder-plus',
    getAllConfiguredModels: () => [
      { id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus' },
      { id: 'qwen3-max', label: 'Qwen3 Max' },
    ],
    getCliVersion: () => '0.29.7',
    getGeminiClient: () => ({
      getHistory: () => [
        { role: 'user', parts: [{ text: 'Coordinator root context' }] },
      ],
    }),
  } as unknown as Config;
}

describe('SwarmManager', () => {
  let tmpDir: string;
  let baseDir: string;

  const makeManager = (
    factory: SwarmWorkerFactory,
    sessionId = 'sess-mgr',
    title?: string,
  ) =>
    SwarmManager.create(createMinimalConfig(tmpDir, sessionId), {
      baseDir,
      title,
      workerFactory: factory,
      stallThresholdMs: 0,
    });

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'swarm-mgr-repo-'));
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'swarm-mgr-store-'));
  });

  afterEach(async () => {
    delete process.env['QWEN_CODE_ENABLE_SWARM'];
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it('keeps Config.isSwarmEnabled independent of agentTeamEnabled and agentCollaborationEnabled', () => {
    const base = {
      targetDir: tmpDir,
      cwd: tmpDir,
      debugMode: false,
      model: 'qwen3-coder-plus',
    };
    const cfgDefault = new Config({
      ...base,
      sessionId: 's-flag-1',
      agentTeamEnabled: true,
      agentCollaborationEnabled: true,
    });
    expect(cfgDefault.isSwarmEnabled()).toBe(false);
    cfgDefault.setSwarmEnabled(true);
    expect(cfgDefault.isSwarmEnabled()).toBe(true);
    cfgDefault.setSwarmEnabled(false);
    expect(cfgDefault.isSwarmEnabled()).toBe(false);
    expect(
      new Config({
        ...base,
        sessionId: 's-flag-2',
        swarmEnabled: true,
      }).isSwarmEnabled(),
    ).toBe(true);
    process.env['QWEN_CODE_ENABLE_SWARM'] = '1';
    expect(cfgDefault.isSwarmEnabled()).toBe(true);
  });

  it('supports single, homogeneous n, sharded tasks, fork history, and enforces the 8-worker cap', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await makeManager(factory, 'sess-mgr', 'Feature Swarm');

    const single = await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'research',
      brief: 'Inspect runtime',
      fork: 'coordinator',
    });
    expect(single.added.map((m) => m.name)).toEqual(['research']);
    expect(workers.get('research')?.request.initialHistory).toHaveLength(1);

    const sharded = await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'shard',
      brief: 'Fix packages',
      tasks: ['Fix pkg A', 'Fix pkg B'],
    });
    expect(sharded.added.map((m) => m.name)).toEqual(['shard-1', 'shard-2']);
    expect(sharded.briefPosts[0]?.text).toContain('Fix pkg A');
    expect(sharded.briefPosts[1]?.text).toContain('Fix pkg B');

    const homog = await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'batch',
      brief: 'Audit files',
      n: 5,
    });
    expect(homog.added).toHaveLength(5);

    await expect(
      manager.add(SWARM_COORDINATOR_NAME, {
        name: 'overflow',
        brief: 'Too many',
      }),
    ).rejects.toThrow(/cap exceeded/i);
    await expect(
      manager.add(SWARM_COORDINATOR_NAME, {
        name: 'coordinator-2',
        brief: 'Bad',
      }),
    ).rejects.toThrow(/Invalid swarm member name/i);
    await expect(
      manager.add(SWARM_COORDINATOR_NAME, {
        name: 'alpha-',
        brief: 'Trailing hyphen',
      }),
    ).rejects.toThrow(/Invalid swarm member name/i);

    await manager.dispose();
  });

  it('rolls back roster entries on mid-launch failure so same-name retry succeeds without synthetic conversationId', async () => {
    const { factory, workers } = createMockWorkerFactory();
    let shouldFail = true;
    const manager = await makeManager((req) => {
      if (shouldFail && req.member.name === 'pair-2') {
        throw new Error('launch failed');
      }
      return factory(req);
    }, 'sess-rollback');

    await expect(
      manager.add(SWARM_COORDINATOR_NAME, {
        name: 'pair',
        brief: 'Work',
        n: 2,
      }),
    ).rejects.toThrow(/launch failed/);
    const status = await manager.status();
    expect(
      status.members.find((m) => m.name.startsWith('pair-')),
    ).toBeUndefined();
    expect(workers.get('pair-1')?.aborted).toBe(true);
    expect(workers.has('pair-2')).toBe(false);

    shouldFail = false;
    const retried = await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'pair',
      brief: 'Work',
      n: 2,
    });
    expect(retried.added.map((m) => m.name)).toEqual(['pair-1', 'pair-2']);
    expect(retried.added[0]?.conversationId).toBeUndefined();
    await manager.dispose();
  });

  it('rejects share/branch workspace in non-git dirs and creates + cleans up git worktrees in git repos', async () => {
    const { factory } = createMockWorkerFactory();
    const nonGitMgr = await makeManager(factory, 'sess-nongit');
    await expect(
      nonGitMgr.add(SWARM_COORDINATOR_NAME, {
        name: 'writer',
        brief: 'Edit files',
        workspace: 'share',
      }),
    ).rejects.toThrow(/not a git repository/i);
    await nonGitMgr.dispose();

    const git = (args: string[]) => execFileSync('git', args, { cwd: tmpDir });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(tmpDir, 'README.md'), 'hello\n', 'utf8');
    git(['add', 'README.md']);
    git(['commit', '--no-verify', '-m', 'init']);

    const gitMgr = await makeManager(factory, 'sess-git');
    const added = await gitMgr.add(SWARM_COORDINATOR_NAME, {
      name: 'editor',
      brief: 'Edit README',
      workspace: 'share',
    });
    const worktreePath = added.added[0]!.workspacePath;
    expect(worktreePath).not.toBe(tmpDir);
    expect(added.added[0]!.worktreeBranch).toBeTruthy();
    expect((await fs.stat(worktreePath)).isDirectory()).toBe(true);

    const killed = await gitMgr.kill(SWARM_COORDINATOR_NAME, {
      name: 'editor',
    });
    expect(killed.worktreeRemoved).toBe(true);
    await expect(fs.stat(worktreePath)).rejects.toThrow();
    await gitMgr.dispose();
  });

  it('enforces permissions, in-place model switching (including default runtimeView reset), non-blocking wait, and contiguous readBoard cursor', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await makeManager(factory);

    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'alpha',
      brief: 'Own alpha',
    });
    await manager.add('alpha', { name: 'helper', brief: 'Help alpha' });
    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'beta',
      brief: 'Own beta',
    });

    await expect(
      manager.kill(SWARM_COORDINATOR_NAME, { name: SWARM_COORDINATOR_NAME }),
    ).rejects.toThrow(/coordinator/i);
    await expect(manager.kill('alpha', { name: 'beta' })).rejects.toThrow(
      /cannot kill/i,
    );
    expect((await manager.kill('alpha', { name: 'helper' })).name).toBe(
      'helper',
    );

    await expect(
      manager.updatePlan('alpha', { goal: 'Unauthorized' }),
    ).rejects.toThrow(/coordinator/i);
    const planRes = await manager.updatePlan(SWARM_COORDINATOR_NAME, {
      goal: 'Authorized goal',
      upsertWorkItems: [
        { id: 't1', title: 'Alpha work', owners: ['alpha'], status: 'running' },
      ],
    });
    expect(planRes.totalWorkItems).toBe(1);

    await expect(
      manager.switchModel(SWARM_COORDINATOR_NAME, {
        name: 'alpha',
        model: 'qwen3-max',
      }),
    ).rejects.toThrow(/currently working/i);

    const alphaMock = workers.get('alpha')!;
    setWorkerIdle(alphaMock);
    await new Promise((r) => setTimeout(r, 10));

    const switched = await manager.switchModel(SWARM_COORDINATOR_NAME, {
      name: 'alpha',
      model: 'qwen3-max',
    });
    expect(switched.switched[0]?.newModel).toBe('qwen3-max');
    expect(alphaMock.model).toBe('qwen3-max');

    // Switching back to the default config model explicitly clears stale runtimeView.
    await manager.switchModel(SWARM_COORDINATOR_NAME, {
      name: 'alpha',
      model: 'qwen3-coder-plus',
    });
    expect(alphaMock.switchCalls.at(-1)).toEqual({
      model: 'qwen3-coder-plus',
      hasRuntimeViewKey: true,
      runtimeView: undefined,
    });

    const readRes = await manager.readBoard('alpha');
    const waitParked = await manager.wait('alpha', {
      since: readRes.head,
      mentionsOnly: true,
    });
    expect(waitParked).toMatchObject({ parked: true, messages: [] });

    await manager.postMessage(SWARM_COORDINATOR_NAME, {
      text: '@alpha quick check',
    });
    const waitImmediate = await manager.wait('alpha', {
      since: readRes.head,
      mentionsOnly: true,
    });
    expect(waitImmediate.parked).toBe(false);
    expect(waitImmediate.messages).toHaveLength(1);

    // Default 20-post tail window on >20 posts must NOT mark skipped unread posts read.
    for (let i = 0; i < 24; i++) {
      await manager.postMessage(SWARM_COORDINATOR_NAME, { text: `bulk ${i}` });
    }
    const tailRead = await manager.readBoard('beta', {});
    expect(tailRead.messages).toHaveLength(20);
    expect(tailRead.messages[0]?.seq).toBeGreaterThan(1);
    expect(tailRead.lastReadSeq).toBe(0);
    expect(tailRead.unread).toBe(tailRead.head);

    await manager.dispose();
  });

  it('forwards per-session SWARM_APPROVAL_REQUEST and tracks awaitingApproval in live snapshot', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await makeManager(factory);
    const approvals: SwarmApprovalRequestEvent[] = [];
    manager.on(SwarmEventType.SWARM_APPROVAL_REQUEST, (ev) =>
      approvals.push(ev),
    );

    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'builder',
      brief: 'Run build',
    });
    const respondSpy = vi.fn(async () => {});
    const builder = workers.get('builder')!;
    builder.emitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
      subagentId: builder.request.member.agentId,
      round: 1,
      callId: 'call-1',
      name: 'run_shell_command',
      description: 'Run tests',
      args: { command: 'echo hi' },
      confirmationDetails: {
        type: 'exec',
        title: 'Run shell',
        command: 'echo hi',
        rootCommand: 'echo',
      },
      respond: respondSpy,
      timestamp: Date.now(),
    });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      memberName: 'builder',
      sessionId: 'sess-mgr',
    });

    const snapDuring = await manager.getSnapshot();
    if (snapDuring.state !== 'not_found' && !snapDuring.unchanged) {
      expect(
        snapDuring.members.find((x) => x.name === 'builder')?.awaitingApproval,
      ).toBe(true);
    }

    await approvals[0]!.respond(ToolConfirmationOutcome.ProceedOnce);
    expect(respondSpy).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );

    const snapAfter = await manager.getSnapshot();
    if (snapAfter.state !== 'not_found' && !snapAfter.unchanged) {
      expect(
        snapAfter.members.find((x) => x.name === 'builder')?.awaitingApproval,
      ).toBe(false);
    }
    await manager.dispose();
  });

  it('revives stopped workers on cold restart from transcripts and warns when transcript is missing', async () => {
    const firstRun = createMockWorkerFactory();
    const mgr1 = await makeManager(firstRun.factory, 'sess-revive');
    const added = await mgr1.add(SWARM_COORDINATOR_NAME, {
      name: 'analyst',
      brief: 'Analyze logs',
    });
    await fs.writeFile(
      added.added[0]!.transcriptPath!,
      `${JSON.stringify({
        uuid: 't1',
        parentUuid: null,
        sessionId: 'sess-revive',
        timestamp: new Date().toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Prior work context' }] },
      })}\n`,
      'utf8',
    );
    await mgr1.add(SWARM_COORDINATOR_NAME, {
      name: 'ghost-transcript',
      brief: 'No transcript saved',
    });
    await mgr1.dispose();

    const secondRun = createMockWorkerFactory();
    const mgr2 = await SwarmManager.resumeLatest(
      createMinimalConfig(tmpDir, 'sess-revive'),
      { baseDir, workerFactory: secondRun.factory, stallThresholdMs: 0 },
    );
    expect(mgr2).not.toBeNull();
    expect(
      (await mgr2!.status()).members.find((m) => m.name === 'analyst')?.state,
    ).toBe('stopped');
    expect(secondRun.workers.size).toBe(0);

    await mgr2!.postMessage(SWARM_COORDINATOR_NAME, {
      text: '@analyst continue your analysis',
    });
    expect(
      secondRun.workers.get('analyst')?.request.initialHistory,
    ).toHaveLength(1);

    await mgr2!.postMessage(SWARM_COORDINATOR_NAME, {
      text: '@ghost-transcript continue',
    });
    const messages = await mgr2!.getStore().readBoardMessages();
    expect(
      messages.some(
        (m) =>
          m.kind === 'system' &&
          m.text.includes('Revival warning for @ghost-transcript'),
      ),
    ).toBe(true);
    await mgr2!.dispose();
  });

  it('re-checks unseen qualifying mentions on working->waiting transition', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await makeManager(factory, 'sess-race');
    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'racer',
      brief: 'Initial task',
    });

    const racer = workers.get('racer')!;
    const initialCount = racer.enqueued.length;
    await manager.postMessage(SWARM_COORDINATOR_NAME, {
      text: '@racer arrived during working->waiting window',
    });
    expect(racer.enqueued.length).toBe(initialCount);

    setWorkerIdle(racer);
    await vi.waitFor(() => {
      expect(racer.enqueued.length).toBe(initialCount + 1);
    });
    expect(racer.enqueued[initialCount]).toContain('@racer');
    await manager.dispose();
  });

  it('supports AgentInteractive.switchModel preserving history and setOnTurnSettled DeferPark', async () => {
    const emitter = new AgentEventEmitter();
    const initialHistory: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'world' }] },
    ];
    let currentModel = 'qwen3-coder-plus';
    let switchCallHistory: Content[] | undefined;
    let roundCounter = 0;

    const fakeChat = (hist: Content[]) => ({ getHistory: () => [...hist] });
    const core = {
      subagentId: 'sub-1',
      runInHookFrame: <T>(fn: () => T): T => fn(),
      runtimeContext: { getHookSystem: () => undefined },
      eventEmitter: emitter,
      stats: { start: vi.fn() },
      lastPromptTokenCount: 0,
      getMessages: () => [],
      getPendingApprovals: () => new Map(),
      getLiveOutputs: () => new Map(),
      getShellPids: () => new Map(),
      getExecutionSummary: () => ({}),
      getEventEmitter: () => emitter,
      pushMessage: vi.fn(),
      clearPendingApprovals: vi.fn(),
      setPendingApproval: vi.fn(),
      deletePendingApproval: vi.fn(),
      prepareTools: vi.fn(async () => []),
      createChat: vi.fn(async () => fakeChat(initialHistory)),
      getModel: () => currentModel,
      switchModel: vi.fn(
        async (
          existing: { getHistory: () => Content[] },
          nextModel: string,
        ) => {
          switchCallHistory = existing.getHistory();
          currentModel = nextModel;
          return fakeChat(switchCallHistory);
        },
      ),
      runReasoningLoop: vi.fn(async () => {
        roundCounter++;
        if (roundCounter === 1) {
          emitter.emit(AgentEventType.TOOL_RESULT, {
            subagentId: 'sub-1',
            round: 1,
            callId: 'c1',
            name: 'edit',
            success: false,
            error: 'boom',
            timestamp: Date.now(),
          });
        }
        return { text: 'done', terminateMode: null, turnsUsed: 1 };
      }),
    } as unknown as AgentCore;

    const agent = new AgentInteractive(
      {
        agentId: 'agent-switch-test',
        agentName: 'switcher',
        completeOnIdle: false,
      },
      core,
    );
    const seen: boolean[] = [];
    agent.setOnTurnSettled(async (info) => {
      seen.push(info.hadToolFailure);
      return info.hadToolFailure && seen.length === 1
        ? '[Swarm DeferPark] retry after tool failure'
        : null;
    });

    await agent.start(new ContextState());
    agent.enqueueMessage('start work');
    await agent.waitForCompletion();

    expect(roundCounter).toBe(2);
    expect(seen).toEqual([true, false]);
    expect(agent.getStatus()).toBe(AgentStatus.IDLE);

    await agent.switchModel('qwen3-max');
    expect(agent.getModel()).toBe('qwen3-max');
    expect(switchCallHistory).toEqual(initialHistory);
    expect(agent.getChatHistory()).toEqual(initialHistory);

    agent.abort();
    await expect(agent.switchModel('qwen3-coder-plus')).rejects.toThrow(
      /terminal state/i,
    );
  });

  it('drops a round-error-stopped runtime so a later model switch revives the member', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await makeManager(factory, 'sess-round-error');
    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'flaky',
      brief: 'Initial task',
    });

    const failed = workers.get('flaky')!;
    failed.status = AgentStatus.FAILED;
    failed.emitter.emit(AgentEventType.STATUS_CHANGE, {
      agentId: failed.request.member.agentId,
      previousStatus: AgentStatus.RUNNING,
      newStatus: AgentStatus.FAILED,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(
      (await manager.status()).members.find((m) => m.name === 'flaky')?.state,
    ).toBe('stopped');
    expect(failed.onTurnSettled).toBeNull();

    const switched = await manager.switchModel(SWARM_COORDINATOR_NAME, {
      name: 'flaky',
      model: 'qwen3-max',
      reason: 'retry on another model',
    });
    expect(switched.switched[0]?.newModel).toBe('qwen3-max');
    expect(failed.switchCalls).toHaveLength(0);

    const revived = workers.get('flaky')!;
    expect(revived).not.toBe(failed);
    expect(revived.request.isRevival).toBe(true);
    expect(revived.request.member.model).toBe('qwen3-max');

    await manager.dispose();
  });
});
