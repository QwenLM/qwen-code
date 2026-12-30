/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { ServeSessionStatsStatus } from '@qwen-code/acp-protocol/child/families/context-status.js';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  SWARM_MCP_SERVER_NAME,
  SwarmOrchestrator,
  type SwarmWorktreeOperations,
} from './index.js';

interface FakeEventStream {
  push(event: BridgeEvent): void;
  close(): void;
  iterable: AsyncIterable<BridgeEvent>;
}

function createFakeEventStream(): FakeEventStream {
  const queue: BridgeEvent[] = [];
  let closed = false;
  let notify: (() => void) | null = null;
  const wake = () => {
    notify?.();
    notify = null;
  };
  return {
    push(event: BridgeEvent) {
      queue.push(event);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                notify = resolve;
              });
            }
            if (queue.length > 0) {
              return { value: queue.shift()!, done: false };
            }
            return { value: undefined as unknown as BridgeEvent, done: true };
          },
        };
      },
    },
  };
}

function createWarmForkFakeRuntime(
  baseDir: string,
  workspaceCwd: string,
  options?: { omitBranchSession?: boolean; failChangeCwd?: boolean },
) {
  let spawnCounter = 0;
  let branchCounter = 0;
  const streams = new Map<string, FakeEventStream>();
  const prompts: Array<{
    sessionId: string;
    text: string;
    modelPrompt?: string;
  }> = [];
  const branchCalls: Array<{
    sourceSessionId: string;
    req: Record<string, unknown>;
  }> = [];
  const spawnCalls: Array<Record<string, unknown>> = [];
  const cwdChanges: Array<{ sessionId: string; path: string }> = [];
  const worktreeAttachments: Array<{
    sessionId: string;
    worktree: Record<string, unknown>;
  }> = [];
  const modelSwitches: Array<{ sessionId: string; modelId: string }> = [];
  const configChanges: Array<{
    sessionId: string;
    configId: string;
    value: string;
  }> = [];
  const closedSessions: string[] = [];
  const cancelledSessions: string[] = [];
  const statsBySession = new Map<string, ServeSessionStatsStatus>();
  const registry = new ClientMcpSenderRegistry();

  const ensureStream = (sessionId: string) => {
    let s = streams.get(sessionId);
    if (!s) {
      s = createFakeEventStream();
      streams.set(sessionId, s);
    }
    return s;
  };

  const bridge: Record<string, unknown> = {
    spawnOrAttach: vi.fn(
      async (req: {
        workspaceCwd: string;
        initialCwd?: { path: string };
        modelServiceId?: string;
        startupConfig?: { modelServiceId?: string; reasoningEffort?: string };
      }) => {
        spawnCalls.push(req as unknown as Record<string, unknown>);
        const sessionId = `fresh-session-${++spawnCounter}`;
        ensureStream(sessionId);
        return {
          sessionId,
          currentCwd: req.initialCwd
            ? await fs.realpath(req.initialCwd.path)
            : workspaceCwd,
          workspaceCwd,
        };
      },
    ),
    ...(options?.omitBranchSession
      ? {}
      : {
          branchSession: vi.fn(
            async (sourceSessionId: string, req: Record<string, unknown>) => {
              branchCalls.push({ sourceSessionId, req });
              const sessionId = `forked-session-${++branchCounter}`;
              ensureStream(sessionId);
              return {
                sessionId,
                displayName: (req['name'] as string) ?? sessionId,
                workspaceCwd,
                currentCwd: workspaceCwd,
                forkedFrom: {
                  sessionId: sourceSessionId,
                  displayName: sourceSessionId,
                },
              };
            },
          ),
        }),
    changeSessionCwd: vi.fn(
      async (sessionId: string, req: { path: string }) => {
        if (options?.failChangeCwd) {
          throw new Error('cd failed');
        }
        const canonical = await fs.realpath(req.path);
        cwdChanges.push({ sessionId, path: canonical });
        return { sessionId, newCwd: canonical };
      },
    ),
    setSessionWorktree: vi.fn(
      (sessionId: string, worktree: Record<string, unknown>) => {
        worktreeAttachments.push({ sessionId, worktree });
      },
    ),
    sendPrompt: vi.fn(
      async (
        sessionId: string,
        req: { prompt: Array<{ text?: string }> },
        _ctx?: unknown,
        opts?: { modelPrompt?: string; onPromptAdmitted?: () => void },
      ) => {
        const text = req.prompt.map((b) => b.text ?? '').join('\n');
        prompts.push({ sessionId, text, modelPrompt: opts?.modelPrompt });
        opts?.onPromptAdmitted?.();
        return { stopReason: 'end_turn' };
      },
    ),
    subscribeEvents: vi.fn(
      (sessionId: string) => ensureStream(sessionId).iterable,
    ),
    addSessionRuntimeMcpServer: vi.fn(async () => ({
      added: true,
      toolCount: 10,
    })),
    removeSessionRuntimeMcpServer: vi.fn(async () => ({ removed: true })),
    cancelSession: vi.fn(async (sessionId: string) => {
      cancelledSessions.push(sessionId);
    }),
    closeSession: vi.fn(async (sessionId: string) => {
      closedSessions.push(sessionId);
      streams.get(sessionId)?.close();
    }),
    updateSessionMetadata: vi.fn(() => ({})),
    setSessionModel: vi.fn(
      async (sessionId: string, req: { modelId: string }) => {
        modelSwitches.push({ sessionId, modelId: req.modelId });
        return { modelId: req.modelId };
      },
    ),
    setSessionConfigOption: vi.fn(
      async (sessionId: string, req: { configId: string; value: string }) => {
        configChanges.push({
          sessionId,
          configId: req.configId,
          value: req.value,
        });
        return { configOptions: [] };
      },
    ),
    getSessionContextStatus: vi.fn(async () => ({
      state: {
        models: {
          currentModelId: 'qwen-main',
          availableModels: [{ modelId: 'qwen-main' }, { modelId: 'qwen-fast' }],
        },
      },
    })),
    getSessionStatsStatus: vi.fn(async (sessionId: string) => {
      const existing = statsBySession.get(sessionId);
      if (existing) return existing;
      return {
        v: 1,
        sessionId,
        workspaceCwd,
        promptCount: 1,
        models: {
          'qwen-main': {
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 50 },
            tokens: {
              prompt: 1000,
              cached: 0,
              candidates: 100,
              thoughts: 0,
              total: 1100,
            },
          },
        },
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          byName: {},
        },
      } as unknown as ServeSessionStatsStatus;
    }),
  };

  const runtime = {
    workspaceId: 'ws-warm-fork',
    workspaceCwd,
    sessionRuntimeBaseDir: baseDir,
    primary: true,
    trusted: true,
    clientMcpSenderRegistry: registry,
    bridge,
  } as unknown as WorkspaceRuntime;

  return {
    runtime,
    registry,
    streams,
    prompts,
    branchCalls,
    spawnCalls,
    cwdChanges,
    worktreeAttachments,
    modelSwitches,
    configChanges,
    closedSessions,
    cancelledSessions,
    statsBySession,
    ensureStream,
  };
}

async function callSwarmMcp(
  registry: ClientMcpSenderRegistry,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  content?: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}> {
  const sender = registry.lookup(SWARM_MCP_SERVER_NAME);
  if (!sender) {
    throw new Error(`No Swarm MCP sender registered for ${sessionId}`);
  }
  const rpc = (await sender(
    {
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 100000),
      method: 'tools/call',
      params: { name, arguments: args },
    },
    { sessionId },
  )) as {
    result?: {
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
  };
  return rpc.result ?? {};
}

describe('Swarm Warm Context Forking and fork_reset', () => {
  let tmpDir: string;
  let workspaceCwd: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-warm-fork-'));
    workspaceCwd = path.join(tmpDir, 'repo');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('spawns a warm-forked worker from coordinator via ACP branchSession and surfaces prefix cache reuse', async () => {
    const fake = createWarmForkFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord-1', { swarmId: 'wf-1', goal: 'Ship 3b' });

    const addRes = await callSwarmMcp(fake.registry, 'coord-1', 'swarm', {
      action: 'add',
      name: 'coder',
      brief: 'Implement the parser change',
      fork: 'coordinator',
    });
    expect(addRes.isError).toBeUndefined();
    expect(addRes.content?.[0]?.text).toContain(
      'warm-forked worker(s) from @coordinator: coder',
    );
    expect(addRes.structuredContent).toMatchObject({
      action: 'add',
      forkedFrom: 'coordinator',
    });

    // Uses side_task branchSession (safe during active coordinator prompt) rather than cold spawnOrAttach
    expect(fake.spawnCalls).toHaveLength(0);
    expect(fake.branchCalls).toEqual([
      {
        sourceSessionId: 'coord-1',
        req: {
          name: '@coder',
          sourceType: 'side_task',
          sourceId: 'coord-1',
          replayInheritedHistory: false,
        },
      },
    ]);

    // Brief prompt informs worker to reuse inherited context
    const workerPrompt = fake.prompts.find(
      (p) => p.sessionId === 'forked-session-1',
    );
    expect(workerPrompt?.modelPrompt).toContain(
      'Context forked from @coordinator',
    );

    // Simulate prefix cache hit on forked worker turn completion
    fake.statsBySession.set('forked-session-1', {
      v: 1,
      sessionId: 'forked-session-1',
      workspaceCwd,
      promptCount: 1,
      models: {
        'qwen-main': {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 80 },
          tokens: {
            prompt: 40_000,
            cached: 36_000,
            candidates: 500,
            thoughts: 0,
            total: 40_500,
          },
        },
      },
      tools: {
        totalCalls: 2,
        totalSuccess: 2,
        totalFail: 0,
        totalDurationMs: 20,
        byName: {},
      },
    } as unknown as ServeSessionStatsStatus);
    fake.streams.get('forked-session-1')?.push({
      type: 'turn_complete',
      sessionId: 'forked-session-1',
    } as unknown as BridgeEvent);

    await vi.waitFor(async () => {
      const status = await swarm.getStatus('wf-1', 'coordinator');
      expect(status.members.find((m) => m.name === 'coder')?.state).toBe(
        'waiting',
      );
      expect(status.members.find((m) => m.name === 'coder')?.forkedFrom).toBe(
        'coordinator',
      );
      expect(status.budgetSummary.cachedTokens).toBe(36_000);
      expect(status.budgetSummary.cacheHitRate).toBeGreaterThan(0.8);
    });

    const statusRes = await callSwarmMcp(fake.registry, 'coord-1', 'swarm', {
      action: 'status',
    });
    expect(statusRes.content?.[0]?.text).toContain('fork=coordinator');

    await swarm.stopSwarm('coord-1');
  });

  it('forks from another active worker with model, reasoning_effort, and isolated branch worktree', async () => {
    const fake = createWarmForkFakeRuntime(tmpDir, workspaceCwd);
    const createdWorktrees: string[] = [];
    const removedWorktrees: string[] = [];
    const worktreeOps: SwarmWorktreeOperations = {
      async createWorktree(opts) {
        createdWorktrees.push(opts.worktreePath);
        await fs.mkdir(opts.worktreePath, { recursive: true });
      },
      async removeWorktree(opts) {
        removedWorktrees.push(opts.worktreePath);
        await fs.rm(opts.worktreePath, { recursive: true, force: true });
      },
    };
    const swarm = new SwarmOrchestrator(fake.runtime, {
      stallWatchdogMs: 0,
      worktreeOps,
    });
    await swarm.activateSwarm('coord-2', { swarmId: 'wf-2' });
    await swarm.addWorkers('wf-2', 'coordinator', {
      name: 'scout',
      brief: 'Explore auth module',
    });

    const res = await swarm.addWorkers('wf-2', 'coordinator', {
      name: 'coder',
      brief: 'Edit auth module',
      fork: '@scout',
      workspace: 'branch',
      model: 'qwen-fast',
      reasoningEffort: 'high',
    });

    expect(res.added).toHaveLength(1);
    expect(res.added[0]).toMatchObject({
      name: 'coder',
      sessionId: 'forked-session-1',
      forkedFrom: 'scout',
      worktreeBranch: 'swarm/wf-2/coder',
    });
    expect(fake.branchCalls[0]?.sourceSessionId).toBe('fresh-session-1');
    expect(fake.modelSwitches).toEqual([
      { sessionId: 'forked-session-1', modelId: 'qwen-fast' },
    ]);
    expect(fake.configChanges).toEqual([
      {
        sessionId: 'forked-session-1',
        configId: 'reasoning_effort',
        value: 'high',
      },
    ]);
    expect(createdWorktrees).toHaveLength(1);
    expect(fake.cwdChanges).toHaveLength(1);
    expect(fake.worktreeAttachments).toHaveLength(1);
    expect(removedWorktrees).toHaveLength(0);

    await swarm.stopSwarm('coord-2');
  });

  it('rolls back forked session and newly created worktree when worktree relocation fails', async () => {
    const fake = createWarmForkFakeRuntime(tmpDir, workspaceCwd, {
      failChangeCwd: true,
    });
    const removedWorktrees: string[] = [];
    const worktreeOps: SwarmWorktreeOperations = {
      async createWorktree(opts) {
        await fs.mkdir(opts.worktreePath, { recursive: true });
      },
      async removeWorktree(opts) {
        removedWorktrees.push(opts.worktreePath);
        await fs.rm(opts.worktreePath, { recursive: true, force: true });
      },
    };
    const swarm = new SwarmOrchestrator(fake.runtime, {
      stallWatchdogMs: 0,
      worktreeOps,
    });
    await swarm.activateSwarm('coord-rb', { swarmId: 'wf-rb' });

    await expect(
      swarm.addWorkers('wf-rb', 'coordinator', {
        name: 'coder',
        brief: 'Should roll back',
        fork: 'coordinator',
        workspace: 'branch',
      }),
    ).rejects.toThrow('cd failed');

    expect(fake.closedSessions).toContain('forked-session-1');
    expect(removedWorktrees).toHaveLength(1);
    const status = await swarm.getStatus('wf-rb', 'coordinator');
    expect(status.members.find((m) => m.name === 'coder')).toBeUndefined();

    await swarm.stopSwarm('coord-rb');
  });

  it('rejects invalid fork sources, fork+resume combination, and unsupported bridges', async () => {
    const fake = createWarmForkFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord-val', { swarmId: 'wf-val' });

    const comboErr = await callSwarmMcp(fake.registry, 'coord-val', 'swarm', {
      action: 'add',
      name: 'w1',
      resume: true,
      fork: 'coordinator',
    });
    expect(comboErr.isError).toBe(true);
    expect(comboErr.content?.[0]?.text).toContain('Cannot combine `fork`');

    const unknownErr = await callSwarmMcp(fake.registry, 'coord-val', 'swarm', {
      action: 'add',
      name: 'w1',
      brief: 'hi',
      fork: 'ghost',
    });
    expect(unknownErr.isError).toBe(true);
    expect(unknownErr.content?.[0]?.text).toContain('Unknown swarm member');

    const protoErr = await callSwarmMcp(fake.registry, 'coord-val', 'swarm', {
      action: 'add',
      name: 'w1',
      brief: 'hi',
      fork: '__proto__',
    });
    expect(protoErr.isError).toBe(true);

    // Bridge without branchSession
    const noBranchFake = createWarmForkFakeRuntime(tmpDir, workspaceCwd, {
      omitBranchSession: true,
    });
    const noBranchSwarm = new SwarmOrchestrator(noBranchFake.runtime, {
      stallWatchdogMs: 0,
    });
    await noBranchSwarm.activateSwarm('coord-nb', { swarmId: 'wf-nb' });
    await expect(
      noBranchSwarm.addWorkers('wf-nb', 'coordinator', {
        name: 'w1',
        brief: 'hi',
        fork: 'coordinator',
      }),
    ).rejects.toThrow('not supported by the active ACP bridge');

    await swarm.stopSwarm('coord-val');
    await noBranchSwarm.stopSwarm('coord-nb');
  });

  it('fork_reset flushes worker trajectory into a fresh session while preserving worktree, roster slot, and board history', async () => {
    const fake = createWarmForkFakeRuntime(tmpDir, workspaceCwd);
    const createdWorktrees: string[] = [];
    const removedWorktrees: string[] = [];
    const worktreeOps: SwarmWorktreeOperations = {
      async createWorktree(opts) {
        createdWorktrees.push(opts.worktreePath);
        await fs.mkdir(opts.worktreePath, { recursive: true });
      },
      async removeWorktree(opts) {
        removedWorktrees.push(opts.worktreePath);
        await fs.rm(opts.worktreePath, { recursive: true, force: true });
      },
    };
    const swarm = new SwarmOrchestrator(fake.runtime, {
      stallWatchdogMs: 0,
      worktreeOps,
    });
    await swarm.activateSwarm('coord-fr', {
      swarmId: 'wf-fr',
      goal: 'Stabilize parser',
    });

    await swarm.addWorkers('wf-fr', 'coordinator', {
      name: 'coder',
      brief: 'Fix parser edge cases',
      workspace: 'branch',
      fork: 'coordinator',
    });
    const oldSessionId = 'forked-session-1';
    expect(createdWorktrees).toHaveLength(1);

    // Seed plan item, FACT, and open FAIL on the board before reset
    await swarm.updatePlan('wf-fr', 'coordinator', {
      goal: 'Stabilize parser',
      upsertWorkItems: [
        {
          id: 'wi-1',
          title: 'Fix tokenizer escape handling',
          owners: ['coder'],
          status: 'running',
        },
      ],
    });
    await swarm.postMessage('wf-fr', 'coder', {
      text: 'Verified lexer token boundaries in lexer.ts',
      messageType: 'fact',
      scope: 'lexer',
      basis: 'lexer.test.ts:42 passed',
    });
    await swarm.postMessage('wf-fr', 'coordinator', {
      text: 'Escape sequences inside template literals still fail',
      messageType: 'fail',
      scope: 'parser',
      basis: 'parser.test.ts:88 failed',
    });

    const resetRes = await callSwarmMcp(fake.registry, 'coord-fr', 'swarm', {
      action: 'fork_reset',
      name: 'coder',
      summary:
        'Lexer fix is verified; discard old backtracking attempt and implement iterative state machine in parser.ts.',
    });
    expect(resetRes.isError).toBeUndefined();
    expect(resetRes.structuredContent).toMatchObject({
      action: 'fork_reset',
      name: 'coder',
      resetCount: 1,
    });
    const newSessionId = String(resetRes.structuredContent?.['sessionId']);
    expect(newSessionId).toBe('fresh-session-1');
    expect(newSessionId).not.toBe(oldSessionId);

    // Worktree was NEVER recreated or deleted
    expect(createdWorktrees).toHaveLength(1);
    expect(removedWorktrees).toHaveLength(0);

    // Old session retired, new session attached with preserved worktree & roster slot
    expect(fake.cancelledSessions).toContain(oldSessionId);
    expect(fake.closedSessions).toContain(oldSessionId);
    expect(fake.registry.hasSession(SWARM_MCP_SERVER_NAME, oldSessionId)).toBe(
      false,
    );
    expect(fake.registry.hasSession(SWARM_MCP_SERVER_NAME, newSessionId)).toBe(
      true,
    );

    // Late close/turn events on old session cannot corrupt the reset member's live state
    fake.streams.get(oldSessionId)?.push({
      type: 'turn_error',
      sessionId: oldSessionId,
    } as unknown as BridgeEvent);

    const status = await swarm.getStatus('wf-fr', 'coordinator');
    const coder = status.members.find((m) => m.name === 'coder');
    expect(coder).toMatchObject({
      name: 'coder',
      state: 'working',
      sessionId: newSessionId,
      worktreePath: createdWorktrees[0],
      worktreeBranch: 'swarm/wf-fr/coder',
      resetCount: 1,
      postsCount: 1,
    });
    expect(coder?.forkedFrom).toBeUndefined();

    // Board history preserved + audit post added
    const board = await swarm.readBoard('wf-fr', 'coordinator', { limit: 20 });
    expect(board.messages.some((m) => m.text.includes('lexer.ts'))).toBe(true);
    expect(
      board.messages.some(
        (m) => m.kind === 'system' && m.text.includes('[fork_reset #1] @coder'),
      ),
    ).toBe(true);

    // Fresh prompt contains compact summary + active board pointers (goal, work item, FAIL, FACT)
    const seededPrompt = fake.prompts.find((p) => p.sessionId === newSessionId);
    expect(seededPrompt?.modelPrompt).toContain('iterative state machine');
    expect(seededPrompt?.modelPrompt).toContain('wi-1');
    expect(seededPrompt?.modelPrompt).toContain('Open FAIL posts:');
    expect(seededPrompt?.modelPrompt).toContain('Recent evidence posts:');
    expect(seededPrompt?.modelPrompt).toContain(createdWorktrees[0]!);

    await swarm.stopSwarm('coord-fr');
  });

  it('allows a worker to self-reset via fork_reset and blocks coordinator or unauthorized peer resets', async () => {
    const fake = createWarmForkFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord-sr', { swarmId: 'wf-sr' });

    await swarm.addWorkers('wf-sr', 'coordinator', {
      name: 'alice',
      brief: 'Task A',
    });
    await swarm.addWorkers('wf-sr', 'coordinator', {
      name: 'bob',
      brief: 'Task B',
    });

    // Reject coordinator target
    const coordErr = await callSwarmMcp(fake.registry, 'coord-sr', 'swarm', {
      action: 'fork_reset',
      name: 'coordinator',
      summary: 'Cannot reset coordinator',
    });
    expect(coordErr.isError).toBe(true);

    // Reject unauthorized peer reset (alice cannot reset bob)
    const peerErr = await callSwarmMcp(
      fake.registry,
      'fresh-session-1',
      'swarm',
      {
        action: 'fork_reset',
        name: 'bob',
        summary: 'Unauthorized',
      },
    );
    expect(peerErr.isError).toBe(true);
    expect(peerErr.content?.[0]?.text).toContain('may only fork_reset');

    // Allow self-reset (alice resets alice)
    const selfRes = await callSwarmMcp(
      fake.registry,
      'fresh-session-1',
      'swarm',
      {
        action: 'fork_reset',
        name: 'alice',
        summary: 'Self-flushing long trajectory; next step is writing tests.',
      },
    );
    expect(selfRes.isError).toBeUndefined();
    expect(selfRes.structuredContent).toMatchObject({
      action: 'fork_reset',
      name: 'alice',
      sessionId: 'fresh-session-3',
      resetCount: 1,
    });

    // Deferred self-teardown runs on setImmediate after MCP reply returns
    await vi.waitFor(() => {
      expect(fake.closedSessions).toContain('fresh-session-1');
    });
    expect(
      fake.registry.hasSession(SWARM_MCP_SERVER_NAME, 'fresh-session-3'),
    ).toBe(true);

    await swarm.stopSwarm('coord-sr');
  });

  it('restores the pending approval when fork_reset fails after the roster swap', async () => {
    const fake = createWarmForkFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord-rba', { swarmId: 'wf-rba' });
    await swarm.addWorkers('wf-rba', 'coordinator', {
      name: 'alice',
      brief: 'Task A',
    });
    const oldSessionId = 'fresh-session-1';

    fake.streams.get(oldSessionId)?.push({
      type: 'permission_request',
      sessionId: oldSessionId,
    } as unknown as BridgeEvent);
    await vi.waitFor(async () => {
      const before = await swarm.getStatus('wf-rba', 'coordinator');
      expect(
        before.members.find((m) => m.name === 'alice')?.awaitingApproval,
      ).toBe(true);
    });

    // The seed prompt is sent only after the roster already points at the
    // fresh session, so rejecting it exercises the post-swap rollback.
    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('prompt rejected'),
    );
    const resetErr = await callSwarmMcp(fake.registry, 'coord-rba', 'swarm', {
      action: 'fork_reset',
      name: 'alice',
      summary: 'Rollback must keep the pending permission visible',
    });
    expect(resetErr.isError).toBe(true);
    expect(resetErr.content?.[0]?.text).toContain('prompt rejected');
    expect(fake.closedSessions).toContain('fresh-session-2');

    const status = await swarm.getStatus('wf-rba', 'coordinator');
    const alice = status.members.find((m) => m.name === 'alice');
    expect(alice?.sessionId).toBe(oldSessionId);
    expect(alice?.awaitingApproval).toBe(true);
    expect(alice?.resetCount).toBeUndefined();

    await swarm.stopSwarm('coord-rba');
  });

  it('keeps a parked board wake when fork_reset fails after the roster swap', async () => {
    const fake = createWarmForkFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord-rbw', { swarmId: 'wf-rbw' });
    await swarm.addWorkers('wf-rbw', 'coordinator', {
      name: 'alice',
      brief: 'Task A',
    });
    const oldSessionId = 'fresh-session-1';
    const wakePrompts = () =>
      fake.prompts.filter((p) => p.sessionId === oldSessionId);

    // alice is still working, so the mention parks instead of delivering.
    const parked = wakePrompts().length;
    await swarm.postMessage('wf-rbw', 'coordinator', {
      text: 'ping @alice summarize the parser failures',
    });
    expect(wakePrompts()).toHaveLength(parked);

    vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
      new Error('prompt rejected'),
    );
    const resetErr = await callSwarmMcp(fake.registry, 'coord-rbw', 'swarm', {
      action: 'fork_reset',
      name: 'alice',
      summary: 'Rollback must keep the parked board wake',
    });
    expect(resetErr.isError).toBe(true);

    fake
      .ensureStream(oldSessionId)
      .push({ type: 'turn_complete' } as unknown as BridgeEvent);
    await vi.waitFor(() => {
      expect(wakePrompts()).toHaveLength(parked + 1);
    });
    expect(wakePrompts().at(-1)?.text).toContain(
      'summarize the parser failures',
    );

    await swarm.stopSwarm('coord-rbw');
  });
});
