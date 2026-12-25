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
import { AgentStatus } from '../runtime/agent-types.js';
import { ToolConfirmationOutcome } from '../../tools/tools.js';
import {
  SwarmManager,
  validateSwarmMemberName,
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
  lastSwitchOpts?: { notice?: string; runtimeView?: unknown };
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
        record.model = newModel;
        record.lastSwitchOpts = opts;
        if (opts?.notice) {
          record.enqueued.push(opts.notice);
        }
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

    return {
      agent: mockAgent,
      cleanup: () => {},
    };
  };

  return { factory, workers };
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
    const cfgDefault = new Config({
      sessionId: 's-flag-1',
      targetDir: tmpDir,
      cwd: tmpDir,
      debugMode: false,
      model: 'qwen3-coder-plus',
      agentTeamEnabled: true,
      agentCollaborationEnabled: true,
    });
    expect(cfgDefault.isSwarmEnabled()).toBe(false);

    const cfgEnabled = new Config({
      sessionId: 's-flag-2',
      targetDir: tmpDir,
      cwd: tmpDir,
      debugMode: false,
      model: 'qwen3-coder-plus',
      swarmEnabled: true,
    });
    expect(cfgEnabled.isSwarmEnabled()).toBe(true);

    process.env['QWEN_CODE_ENABLE_SWARM'] = '1';
    expect(cfgDefault.isSwarmEnabled()).toBe(true);
  });

  it('supports single, homogeneous n, sharded tasks, fork history, and enforces the 8-worker cap', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await SwarmManager.create(createMinimalConfig(tmpDir), {
      baseDir,
      title: 'Feature Swarm',
      workerFactory: factory,
      stallThresholdMs: 0,
    });

    // Single worker forked from coordinator
    const single = await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'research',
      brief: 'Inspect runtime',
      fork: 'coordinator',
    });
    expect(single.added.map((m) => m.name)).toEqual(['research']);
    expect(workers.get('research')?.request.initialHistory).toHaveLength(1);

    // Sharded tasks (2 workers)
    const sharded = await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'shard',
      brief: 'Fix packages',
      tasks: ['Fix pkg A', 'Fix pkg B'],
    });
    expect(sharded.added.map((m) => m.name)).toEqual(['shard-1', 'shard-2']);
    expect(sharded.briefPosts[0]?.text).toContain('Fix pkg A');
    expect(sharded.briefPosts[1]?.text).toContain('Fix pkg B');

    // Homogeneous n=5 brings total to 8 (exact cap)
    const homog = await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'batch',
      brief: 'Audit files',
      n: 5,
    });
    expect(homog.added).toHaveLength(5);

    // Adding a 9th live worker must fail cleanly
    await expect(
      manager.add(SWARM_COORDINATOR_NAME, {
        name: 'overflow',
        brief: 'Too many',
      }),
    ).rejects.toThrow(/cap exceeded/i);

    // Reserved names are rejected
    await expect(
      manager.add(SWARM_COORDINATOR_NAME, {
        name: 'coordinator-2',
        brief: 'Invalid name',
      }),
    ).rejects.toThrow(/Invalid swarm member name/i);

    await manager.dispose();
  });

  it('rolls back roster entries when a multi-worker add fails mid-launch', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const failingFactory: SwarmWorkerFactory = (request) => {
      if (request.member.name === 'pair-2') {
        throw new Error('launch failed');
      }
      return factory(request);
    };
    const manager = await SwarmManager.create(createMinimalConfig(tmpDir), {
      baseDir,
      title: 'Rollback Swarm',
      workerFactory: failingFactory,
      stallThresholdMs: 0,
    });
    await expect(
      manager.add(SWARM_COORDINATOR_NAME, {
        name: 'pair',
        brief: 'Split work',
        n: 2,
      }),
    ).rejects.toThrow(/launch failed/);
    const status = await manager.status();
    for (const name of ['pair-1', 'pair-2']) {
      expect(status.members.find((m) => m.name === name)?.state).toBe('killed');
    }
    expect(workers.get('pair-1')?.aborted).toBe(true);
    expect(workers.has('pair-2')).toBe(false);
    await manager.dispose();
  });

  it('rejects share/branch workspace in non-git dirs and creates + cleans up git worktrees in git repos', async () => {
    const { factory } = createMockWorkerFactory();

    // Non-git tmpDir must reject share/branch explicitly (no silent inherit fallback)
    const nonGitMgr = await SwarmManager.create(
      createMinimalConfig(tmpDir, 'sess-nongit'),
      { baseDir, workerFactory: factory, stallThresholdMs: 0 },
    );
    await expect(
      nonGitMgr.add(SWARM_COORDINATOR_NAME, {
        name: 'writer',
        brief: 'Edit files',
        workspace: 'share',
      }),
    ).rejects.toThrow(/not a git repository/i);
    await nonGitMgr.dispose();

    // Initialize a real git repo in tmpDir
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: tmpDir,
    });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpDir });
    await fs.writeFile(path.join(tmpDir, 'README.md'), 'hello\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpDir });
    execFileSync('git', ['commit', '--no-verify', '-m', 'init'], {
      cwd: tmpDir,
    });

    const gitMgr = await SwarmManager.create(
      createMinimalConfig(tmpDir, 'sess-git'),
      { baseDir, workerFactory: factory, stallThresholdMs: 0 },
    );

    const added = await gitMgr.add(SWARM_COORDINATOR_NAME, {
      name: 'editor',
      brief: 'Edit README',
      workspace: 'share',
    });
    const worktreePath = added.added[0]!.workspacePath;
    expect(worktreePath).not.toBe(tmpDir);
    expect(added.added[0]!.worktreeBranch).toBeTruthy();
    const stat = await fs.stat(worktreePath);
    expect(stat.isDirectory()).toBe(true);

    // Kill removes the isolated worktree cleanly
    const killed = await gitMgr.kill(SWARM_COORDINATOR_NAME, {
      name: 'editor',
    });
    expect(killed.worktreeRemoved).toBe(true);
    await expect(fs.stat(worktreePath)).rejects.toThrow();

    await gitMgr.dispose();
  });

  it('enforces kill/plan/model permissions, supports in-place model switch only when idle, and keeps wait non-blocking', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await SwarmManager.create(createMinimalConfig(tmpDir), {
      baseDir,
      workerFactory: factory,
      stallThresholdMs: 0,
    });

    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'alpha',
      brief: 'Own alpha',
    });
    // Worker alpha spawns its own helper
    await manager.add('alpha', {
      name: 'helper',
      brief: 'Assist alpha',
    });
    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'beta',
      brief: 'Own beta',
    });

    // Cannot kill coordinator
    await expect(
      manager.kill(SWARM_COORDINATOR_NAME, { name: SWARM_COORDINATOR_NAME }),
    ).rejects.toThrow(/coordinator/i);

    // Worker alpha cannot kill beta (not added by alpha)
    await expect(manager.kill('alpha', { name: 'beta' })).rejects.toThrow(
      /cannot kill/i,
    );

    // Worker alpha CAN kill its own helper
    const killedHelper = await manager.kill('alpha', { name: 'helper' });
    expect(killedHelper.name).toBe('helper');

    // swarm_plan is Coordinator-only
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

    // Model switch rejected while worker is actively working
    await expect(
      manager.switchModel(SWARM_COORDINATOR_NAME, {
        name: 'alpha',
        model: 'qwen3-max',
      }),
    ).rejects.toThrow(/currently working/i);

    // Transition alpha to IDLE (waiting) -> switchModel succeeds in place!
    const alphaMock = workers.get('alpha')!;
    alphaMock.status = AgentStatus.IDLE;
    alphaMock.emitter.emit(AgentEventType.STATUS_CHANGE, {
      agentId: alphaMock.request.member.agentId,
      previousStatus: AgentStatus.RUNNING,
      newStatus: AgentStatus.IDLE,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 10));

    const switched = await manager.switchModel(SWARM_COORDINATOR_NAME, {
      name: 'alpha',
      model: 'qwen3-max',
    });
    expect(switched.switched[0]?.newModel).toBe('qwen3-max');
    expect(alphaMock.model).toBe('qwen3-max');

    // Non-blocking wait: returns immediately with parked=true when caught up
    const readRes = await manager.readBoard('alpha');
    const waitParked = await manager.wait('alpha', {
      since: readRes.head,
      mentionsOnly: true,
    });
    expect(waitParked.parked).toBe(true);
    expect(waitParked.messages).toEqual([]);

    // Post a mention for alpha, then wait(since: earlier) returns immediately with parked=false
    await manager.postMessage(SWARM_COORDINATOR_NAME, {
      text: '@alpha quick check',
    });
    const waitImmediate = await manager.wait('alpha', {
      since: readRes.head,
      mentionsOnly: true,
    });
    expect(waitImmediate.parked).toBe(false);
    expect(waitImmediate.messages).toHaveLength(1);

    await manager.dispose();
  });

  it('forwards per-session SWARM_APPROVAL_REQUEST and tracks awaitingApproval in live snapshot', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await SwarmManager.create(createMinimalConfig(tmpDir), {
      baseDir,
      workerFactory: factory,
      stallThresholdMs: 0,
    });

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
    expect(approvals[0]?.memberName).toBe('builder');
    expect(approvals[0]?.sessionId).toBe('sess-mgr');

    const snapDuring = await manager.getSnapshot();
    expect(snapDuring.unchanged).toBe(false);
    if (snapDuring.state !== 'not_found' && !snapDuring.unchanged) {
      const m = snapDuring.members.find((x) => x.name === 'builder');
      expect(m?.awaitingApproval).toBe(true);
    }

    await approvals[0]!.respond(ToolConfirmationOutcome.ProceedOnce);
    expect(respondSpy).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );

    const snapAfter = await manager.getSnapshot();
    if (snapAfter.state !== 'not_found' && !snapAfter.unchanged) {
      const m = snapAfter.members.find((x) => x.name === 'builder');
      expect(m?.awaitingApproval).toBe(false);
    }

    await manager.dispose();
  });

  it('revives stopped workers on cold restart from persisted transcripts and warns when transcript is missing', async () => {
    const firstRun = createMockWorkerFactory();
    const mgr1 = await SwarmManager.create(
      createMinimalConfig(tmpDir, 'sess-revive'),
      {
        baseDir,
        workerFactory: firstRun.factory,
        stallThresholdMs: 0,
      },
    );

    const added = await mgr1.add(SWARM_COORDINATOR_NAME, {
      name: 'analyst',
      brief: 'Analyze logs',
    });
    const transcriptPath = added.added[0]!.transcriptPath!;
    await fs.writeFile(
      transcriptPath,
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

    // Cold restart: resumeLatest marks active workers as stopped without eager spawn.
    const secondRun = createMockWorkerFactory();
    const mgr2 = await SwarmManager.resumeLatest(
      createMinimalConfig(tmpDir, 'sess-revive'),
      {
        baseDir,
        workerFactory: secondRun.factory,
        stallThresholdMs: 0,
      },
    );
    expect(mgr2).not.toBeNull();
    const status = await mgr2!.status();
    expect(status.members.find((m) => m.name === 'analyst')?.state).toBe(
      'stopped',
    );
    expect(secondRun.workers.size).toBe(0);

    // Mentioning @analyst revives it with prior transcript history intact!
    await mgr2!.postMessage(SWARM_COORDINATOR_NAME, {
      text: '@analyst continue your analysis',
    });
    expect(secondRun.workers.has('analyst')).toBe(true);
    expect(
      secondRun.workers.get('analyst')?.request.initialHistory,
    ).toHaveLength(1);

    // Mentioning @ghost-transcript revives it AND posts an explicit warning on the board.
    await mgr2!.postMessage(SWARM_COORDINATOR_NAME, {
      text: '@ghost-transcript continue',
    });
    expect(secondRun.workers.has('ghost-transcript')).toBe(true);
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

  it('re-checks unseen qualifying mentions when transitioning from working to waiting (async race regression)', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await SwarmManager.create(
      createMinimalConfig(tmpDir, 'sess-race'),
      {
        baseDir,
        workerFactory: factory,
        stallThresholdMs: 0,
      },
    );

    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'racer',
      brief: 'Initial task',
    });

    const racer = workers.get('racer')!;
    const initialCount = racer.enqueued.length;
    expect(initialCount).toBe(1);

    // Post a qualifying @racer mention WHILE racer's live state is still 'working'
    // (simulating arrival in the window after checkStop read disk and before IDLE).
    await manager.postMessage(SWARM_COORDINATOR_NAME, {
      text: '@racer arrived during working->waiting window',
    });
    // Flush skipped racer because live state was 'working'.
    expect(racer.enqueued.length).toBe(initialCount);

    // Now racer emits IDLE -> transitionWorkerState('racer', 'waiting') MUST
    // catch the stranded mention and wake racer immediately.
    racer.status = AgentStatus.IDLE;
    racer.emitter.emit(AgentEventType.STATUS_CHANGE, {
      agentId: racer.request.member.agentId,
      previousStatus: AgentStatus.RUNNING,
      newStatus: AgentStatus.IDLE,
      timestamp: Date.now(),
    });

    await vi.waitFor(() => {
      expect(racer.enqueued.length).toBe(initialCount + 1);
    });
    expect(racer.enqueued[initialCount]).toContain('@racer');

    await manager.dispose();
  });

  it('supports AgentInteractive.switchModel preserving chat history when idle and rejecting busy turns, plus setOnTurnSettled DeferPark', async () => {
    const emitter = new AgentEventEmitter();
    const initialHistory: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'world' }] },
    ];
    let currentModel = 'qwen3-coder-plus';
    let switchCallHistory: Content[] | undefined;
    let roundCounter = 0;

    const fakeChat = (hist: Content[]) => ({
      getHistory: () => [...hist],
    });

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
        roundCounter += 1;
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

    const seenTurnChecks: Array<{ hadToolFailure: boolean }> = [];
    agent.setOnTurnSettled(async (info) => {
      seenTurnChecks.push({ hadToolFailure: info.hadToolFailure });
      if (info.hadToolFailure && seenTurnChecks.length === 1) {
        return '[Swarm DeferPark] retry after tool failure';
      }
      return null;
    });

    await agent.start(new ContextState());
    agent.enqueueMessage('start work');
    await agent.waitForCompletion();

    // Turn 1 had a tool failure -> DeferPark triggered round 2 automatically!
    expect(roundCounter).toBe(2);
    expect(seenTurnChecks).toEqual([
      { hadToolFailure: true },
      { hadToolFailure: false },
    ]);
    expect(agent.getStatus()).toBe(AgentStatus.IDLE);

    // In-place model switch succeeds when IDLE and preserves chat history
    await agent.switchModel('qwen3-max');
    expect(agent.getModel()).toBe('qwen3-max');
    expect(switchCallHistory).toEqual(initialHistory);
    expect(agent.getChatHistory()).toEqual(initialHistory);

    // Switching after abort (terminal state) is rejected
    agent.abort();
    await expect(agent.switchModel('qwen3-coder-plus')).rejects.toThrow(
      /terminal state/i,
    );
  });

  it('keeps posts the default board window skipped unread and does not publish a synthetic worker session', async () => {
    const { factory } = createMockWorkerFactory();
    const manager = await SwarmManager.create(createMinimalConfig(tmpDir), {
      baseDir,
      workerFactory: factory,
      stallThresholdMs: 0,
    });
    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'dev',
      brief: 'Own dev',
    });

    // `agentId` is a synthetic swarm identifier, not a daemon session, so it
    // must not be published as a conversation that UIs would try to open.
    const dev = (await manager.status()).members.find((m) => m.name === 'dev');
    expect(dev?.agentId).toMatch(/^swarm-/);
    expect(dev).not.toHaveProperty('conversationId');

    for (let i = 1; i <= 25; i += 1) {
      await manager.postMessage(SWARM_COORDINATOR_NAME, { text: `post ${i}` });
    }

    // The default window is the latest 20 posts. The six it skipped were never
    // returned, so the cursor must not claim them as read.
    const latest = await manager.readBoard(SWARM_COORDINATOR_NAME);
    expect(latest.messages).toHaveLength(20);
    expect(latest.messages[0]?.seq).toBeGreaterThan(1);
    expect(latest.lastReadSeq).toBe(0);
    expect(latest.unread).toBe(latest.head);

    const paged = await manager.readBoard(SWARM_COORDINATOR_NAME, { since: 0 });
    expect(paged.messages[0]?.seq).toBe(1);
    expect(paged.lastReadSeq).toBe(20);

    await manager.dispose();
  });

  it('clears a worker runtime view when switching back to the config model', async () => {
    const { factory, workers } = createMockWorkerFactory();
    const manager = await SwarmManager.create(createMinimalConfig(tmpDir), {
      baseDir,
      workerFactory: factory,
      stallThresholdMs: 0,
    });
    await manager.add(SWARM_COORDINATOR_NAME, {
      name: 'dev',
      brief: 'Own dev',
      model: 'qwen3-max',
    });

    const dev = workers.get('dev')!;
    dev.status = AgentStatus.IDLE;
    dev.emitter.emit(AgentEventType.STATUS_CHANGE, {
      agentId: dev.request.member.agentId,
      previousStatus: AgentStatus.RUNNING,
      newStatus: AgentStatus.IDLE,
      timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 10));

    const switched = await manager.switchModel(SWARM_COORDINATOR_NAME, {
      name: 'dev',
      model: 'qwen3-coder-plus',
    });
    expect(switched.switched[0]?.newModel).toBe('qwen3-coder-plus');
    // AgentCore and AgentInteractive only replace the runtime view when the key
    // is present, so omitting it would leave the previous model's view behind.
    expect(dev.lastSwitchOpts).toHaveProperty('runtimeView');
    expect(dev.lastSwitchOpts?.runtimeView).toBeUndefined();

    await manager.dispose();
  });

  it('rejects member names the board mention syntax cannot address', () => {
    // `-` and `_` are not word characters, so a name ending in one could never
    // be parsed back out of an `@name-` mention.
    expect(() => validateSwarmMemberName('alpha-')).toThrow(
      /Invalid swarm member name/i,
    );
    expect(() => validateSwarmMemberName('alpha_')).toThrow(
      /Invalid swarm member name/i,
    );
    expect(() => validateSwarmMemberName('pair-1')).not.toThrow();
    expect(() => validateSwarmMemberName('a'.repeat(24))).not.toThrow();
    expect(() => validateSwarmMemberName('a'.repeat(25))).toThrow(
      /Invalid swarm member name/i,
    );
  });
});
