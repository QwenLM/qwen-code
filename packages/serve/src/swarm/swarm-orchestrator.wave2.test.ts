/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { ServeSessionStatsStatus } from '@qwen-code/acp-protocol/child/families/context-status.js';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  DEFAULT_STALL_WATCHDOG_MS,
  SWARM_MCP_SERVER_NAME,
  SwarmOrchestrator,
  type SwarmWorktreeOperations,
} from './index.js';

const execFileAsync = promisify(execFile);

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

interface MidTurnCall {
  sessionId: string;
  message: string;
  messageId?: string;
  options?: {
    rejectIfIdle?: boolean;
    queueOnly?: boolean;
    onSettledWithoutDrain?: () => void;
  };
}

function makeStats(opts: {
  sessionId: string;
  promptCount?: number;
  promptTokens?: number;
  cachedTokens?: number;
  candidateTokens?: number;
  toolCounts?: Record<string, number>;
}): ServeSessionStatsStatus {
  const prompt = opts.promptTokens ?? 0;
  const cached = opts.cachedTokens ?? 0;
  const candidates = opts.candidateTokens ?? 0;
  const byName: ServeSessionStatsStatus['tools']['byName'] = {};
  let totalCalls = 0;
  for (const [name, count] of Object.entries(opts.toolCounts ?? {})) {
    totalCalls += count;
    byName[name] = {
      count,
      success: count,
      fail: 0,
      durationMs: 10,
      decisions: { accept: 0, reject: 0, modify: 0, auto_accept: count },
    };
  }
  return {
    v: 1,
    sessionId: opts.sessionId,
    workspaceCwd: '/tmp/ws',
    sessionStartTimeMs: 1_700_000_000_000,
    durationMs: 1_000,
    promptCount: opts.promptCount ?? 1,
    models: {
      'qwen-coder': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 50 },
        tokens: {
          prompt,
          cached,
          candidates,
          thoughts: 0,
          total: prompt + candidates,
        },
      },
    },
    sources: [],
    tools: {
      totalCalls,
      totalSuccess: totalCalls,
      totalFail: 0,
      totalDurationMs: 10,
      byName,
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
  };
}

function createFakeRuntime(
  baseDir: string,
  workspaceCwd: string,
  opts: {
    withMidTurn?: boolean;
    withStats?: boolean;
    midTurnBehavior?: (call: MidTurnCall) => {
      accepted: boolean;
      messageId?: string;
      reason?: 'session_idle';
      duplicate?: boolean;
    };
  } = {},
) {
  let spawnCounter = 0;
  const streams = new Map<string, FakeEventStream>();
  const prompts: Array<{
    sessionId: string;
    text: string;
    modelPrompt?: string;
  }> = [];
  const midTurnCalls: MidTurnCall[] = [];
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
      async (req: { workspaceCwd: string; initialCwd?: { path: string } }) => {
        const sessionId = `worker-session-${++spawnCounter}`;
        ensureStream(sessionId);
        return {
          sessionId,
          currentCwd: req.initialCwd
            ? await fs.realpath(req.initialCwd.path)
            : workspaceCwd,
        };
      },
    ),
    sendPrompt: vi.fn(
      async (
        sessionId: string,
        req: { prompt: Array<{ text?: string }> },
        _ctx?: unknown,
        sendOpts?: { modelPrompt?: string; onPromptAdmitted?: () => void },
      ) => {
        const text = req.prompt.map((b) => b.text ?? '').join('\n');
        prompts.push({ sessionId, text, modelPrompt: sendOpts?.modelPrompt });
        sendOpts?.onPromptAdmitted?.();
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
    cancelSession: vi.fn(async () => {}),
    closeSession: vi.fn(async (sessionId: string) => {
      streams.get(sessionId)?.close();
    }),
    updateSessionMetadata: vi.fn(() => ({})),
    getSessionContextStatus: vi.fn(async () => ({
      state: {
        models: {
          currentModelId: 'qwen-test',
          availableModels: [{ modelId: 'qwen-test' }],
        },
      },
    })),
  };

  if (opts.withMidTurn !== false) {
    bridge['enqueueMidTurnMessage'] = vi.fn(
      (
        sessionId: string,
        message: string,
        _context?: unknown,
        messageId?: string,
        options?: MidTurnCall['options'],
      ) => {
        const call: MidTurnCall = { sessionId, message, messageId, options };
        midTurnCalls.push(call);
        if (opts.midTurnBehavior) return opts.midTurnBehavior(call);
        return { accepted: true, messageId };
      },
    );
  }

  if (opts.withStats !== false) {
    bridge['getSessionStatsStatus'] = vi.fn(async (sessionId: string) => {
      const stats = statsBySession.get(sessionId);
      if (!stats) {
        return makeStats({ sessionId, promptCount: 0 });
      }
      return stats;
    });
  }

  const runtime = {
    workspaceId: 'ws-wave2',
    workspaceCwd,
    sessionRuntimeBaseDir: baseDir,
    primary: true,
    trusted: true,
    clientMcpSenderRegistry: registry,
    bridge,
  } as unknown as WorkspaceRuntime;

  const callTool = async (
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const dispatch = registry.lookup(SWARM_MCP_SERVER_NAME)!;
    const resp = (await dispatch(
      {
        jsonrpc: '2.0',
        id: Math.floor(Math.random() * 100_000),
        method: 'tools/call',
        params: { name, arguments: args },
      },
      { sessionId },
    )) as {
      result: {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent?: Record<string, unknown>;
      };
    };
    return resp.result;
  };

  const promptsFor = (sessionId: string) =>
    prompts.filter((p) => p.sessionId === sessionId);

  return {
    runtime,
    registry,
    streams,
    prompts,
    promptsFor,
    midTurnCalls,
    statsBySession,
    ensureStream,
    callTool,
  };
}

describe('Swarm Wave 2: steering, evidence, autonomous claim, diff, budget, watchdog', () => {
  let tmpDir: string;
  let workspaceCwd: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-wave2-'));
    workspaceCwd = path.join(tmpDir, 'repo');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('1. mid-turn live steering', () => {
    it('steers working members ONLY on high-priority fail/@mention/urgent-DM and avoids double delivery', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, {
        stallWatchdogMs: 0,
        midTurnSteerDedupMs: 5_000,
      });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'alice',
        brief: 'implement auth',
      });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'bob',
        brief: 'verify auth',
      });

      // Normal @all broadcast does NOT mid-turn interrupt working alice.
      await swarm.postMessage('demo', 'coordinator', {
        text: '@all general status sync',
      });
      expect(fake.midTurnCalls).toHaveLength(0);

      // Normal non-urgent DM does NOT mid-turn interrupt working alice.
      const normalDm = await swarm.sendAgentDirectMessage('demo', 'bob', {
        to: 'alice',
        text: 'Non-urgent style note',
      });
      expect(normalDm.queued).toBe(true);
      expect(fake.midTurnCalls).toHaveLength(0);

      // High-priority FAIL post mentioning @alice steers mid-turn with rejectIfIdle + queueOnly + onSettledWithoutDrain.
      await swarm.postMessage('demo', 'bob', {
        text: '@alice stop and fix null deref in auth.ts',
        messageType: 'fail',
        scope: 'auth',
        basis: 'auth.test.ts:44 TypeError',
      });
      expect(fake.midTurnCalls).toHaveLength(1);
      expect(fake.midTurnCalls[0]).toMatchObject({
        sessionId: 'worker-session-1',
        options: {
          rejectIfIdle: true,
          queueOnly: true,
          onSettledWithoutDrain: expect.any(Function),
        },
      });
      expect(fake.midTurnCalls[0]!.message).toContain('[FAIL]');
      expect(fake.midTurnCalls[0]!.message).toContain('auth.test.ts:44');

      // Short-window dedup prevents burst spam on rapid second @alice post.
      await swarm.postMessage('demo', 'bob', {
        text: '@alice follow-up within dedup window',
      });
      expect(fake.midTurnCalls).toHaveLength(1);

      // Urgent DM steers working alice mid-turn immediately.
      const urgentDm = await swarm.sendAgentDirectMessage('demo', 'bob', {
        to: 'alice',
        text: 'Abort benchmark immediately',
        urgent: true,
      });
      expect(urgentDm.delivered).toBe(true);
      expect(urgentDm.queued).toBe(false);
      expect(fake.midTurnCalls).toHaveLength(2);
      expect(fake.midTurnCalls[1]!.message).toContain(
        'Abort benchmark immediately',
      );

      // When turn_complete arrives: queued normal DM delivers first; next turn_complete delivers
      // the non-urgent @all and deduped post WITHOUT double-delivering the already-steered FAIL post!
      const promptsBefore = fake.promptsFor('worker-session-1').length;
      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(() => {
        expect(fake.promptsFor('worker-session-1').length).toBe(
          promptsBefore + 1,
        );
      });
      expect(fake.promptsFor('worker-session-1').at(-1)!.text).toContain(
        'Non-urgent style note',
      );

      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(() => {
        expect(fake.promptsFor('worker-session-1').length).toBe(
          promptsBefore + 2,
        );
      });
      const boardWake = fake.promptsFor('worker-session-1').at(-1)!;
      expect(boardWake.text).toContain('general status sync');
      expect(boardWake.text).toContain('follow-up within dedup window');
      expect(boardWake.text).not.toContain('stop and fix null deref');

      await swarm.stopSwarm('coord');
    });

    it('falls back cleanly on session_idle, onSettledWithoutDrain, and missing bridge method', async () => {
      // 1) session_idle fallback delivers immediately via sendSessionPrompt.
      const fakeIdle = createFakeRuntime(tmpDir, workspaceCwd, {
        midTurnBehavior: () => ({ accepted: false, reason: 'session_idle' }),
      });
      const swarmIdle = new SwarmOrchestrator(fakeIdle.runtime, {
        stallWatchdogMs: 0,
      });
      await swarmIdle.activateSwarm('coord-idle', { swarmId: 'idle-demo' });
      await swarmIdle.addWorkers('idle-demo', 'coordinator', {
        name: 'alice',
        brief: 'work',
      });
      const promptsBefore = fakeIdle.promptsFor('worker-session-1').length;
      await swarmIdle.postMessage('idle-demo', 'coordinator', {
        text: '@alice direct steer when bridge is already idle',
      });
      expect(fakeIdle.midTurnCalls).toHaveLength(1);
      expect(fakeIdle.promptsFor('worker-session-1').length).toBe(
        promptsBefore + 1,
      );
      expect(fakeIdle.promptsFor('worker-session-1').at(-1)!.text).toContain(
        'direct steer when bridge is already idle',
      );

      // Urgent DM session_idle fallback also sends immediately.
      const dmIdle = await swarmIdle.sendAgentDirectMessage(
        'idle-demo',
        'coordinator',
        { to: 'alice', text: 'urgent dm idle fallback', urgent: true },
      );
      expect(dmIdle.delivered).toBe(true);
      expect(fakeIdle.promptsFor('worker-session-1').at(-1)!.text).toContain(
        'urgent dm idle fallback',
      );
      await swarmIdle.stopSwarm('coord-idle');

      // 2) onSettledWithoutDrain rolls back cursor and delivers undrained post.
      const fakeUndrained = createFakeRuntime(tmpDir, workspaceCwd);
      const swarmUndrained = new SwarmOrchestrator(fakeUndrained.runtime, {
        stallWatchdogMs: 0,
      });
      await swarmUndrained.activateSwarm('coord-u', { swarmId: 'u-demo' });
      await swarmUndrained.addWorkers('u-demo', 'coordinator', {
        name: 'alice',
        brief: 'work',
      });
      await swarmUndrained.postMessage('u-demo', 'coordinator', {
        text: '@alice critical correction before settle',
      });
      expect(fakeUndrained.midTurnCalls).toHaveLength(1);
      const promptsBeforeSettle =
        fakeUndrained.promptsFor('worker-session-1').length;
      fakeUndrained.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(async () => {
        const roster = await swarmUndrained
          .getActiveSwarmForSession('coord-u')!
          .store.readRoster();
        expect(roster.find((m) => m.name === 'alice')?.state).toBe('waiting');
      });
      fakeUndrained.midTurnCalls[0]!.options?.onSettledWithoutDrain?.();
      await vi.waitFor(() => {
        expect(fakeUndrained.promptsFor('worker-session-1').length).toBe(
          promptsBeforeSettle + 1,
        );
      });
      expect(
        fakeUndrained.promptsFor('worker-session-1').at(-1)!.text,
      ).toContain('critical correction before settle');
      await swarmUndrained.stopSwarm('coord-u');

      // 3) Missing enqueueMidTurnMessage on mock/older bridge falls back to pendingWakeMembers.
      const fakeOld = createFakeRuntime(tmpDir, workspaceCwd, {
        withMidTurn: false,
        withStats: false,
      });
      const swarmOld = new SwarmOrchestrator(fakeOld.runtime, {
        stallWatchdogMs: 0,
      });
      await swarmOld.activateSwarm('coord-old', { swarmId: 'old-demo' });
      await swarmOld.addWorkers('old-demo', 'coordinator', {
        name: 'alice',
        brief: 'work',
      });
      await swarmOld.postMessage('old-demo', 'coordinator', {
        text: '@alice fallback without bridge steer',
      });
      const oldBefore = fakeOld.promptsFor('worker-session-1').length;
      fakeOld.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(() => {
        expect(fakeOld.promptsFor('worker-session-1').length).toBe(
          oldBefore + 1,
        );
      });
      await swarmOld.stopSwarm('coord-old');
    });
  });

  describe('2. typed evidence posts, grounding, Open FAILs, and search_board', () => {
    it('validates basis/refs, closes Open FAILs via resolves_fail_seqs, and ranks via search_board', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'ev-demo' });
      await swarm.addWorkers('ev-demo', 'coordinator', {
        name: 'verifier',
        brief: 'verify auth module',
        role: 'verifier',
      });

      // Missing basis on fact / fail is rejected.
      const badFact = await fake.callTool('worker-session-1', 'post_message', {
        text: 'Auth uses cookies',
        message_type: 'fact',
      });
      expect(badFact.isError).toBe(true);
      expect(badFact.content[0]!.text).toContain('basis');

      const badFail = await fake.callTool('worker-session-1', 'post_message', {
        text: 'Login crashes on empty token',
        message_type: 'fail',
        basis: '   ',
      });
      expect(badFail.isError).toBe(true);

      // Out-of-range #seq reference on typed evidence post is rejected.
      const badRef = await fake.callTool('worker-session-1', 'post_message', {
        text: 'Based on #999 login crashes',
        message_type: 'fail',
        basis: 'auth.test.ts:12',
      });
      expect(badRef.isError).toBe(true);
      expect(badRef.content[0]!.text).toContain('#999');

      // Valid FAIL post referencing #1 succeeds and appears in Open FAILs.
      const failPost = await fake.callTool('worker-session-1', 'post_message', {
        text: 'Null token crashes middleware (see #1)',
        message_type: 'fail',
        scope: 'auth',
        basis: 'vitest auth.test.ts:12 -> TypeError',
      });
      expect(failPost.isError).toBeUndefined();

      // Valid FACT post referencing #2 boosts #2 citation weight.
      const factPost = await fake.callTool('worker-session-1', 'post_message', {
        text: 'Confirmed root cause of #2 in parseToken',
        message_type: 'fact',
        scope: 'auth',
        basis: 'packages/serve/src/auth.ts:58',
      });
      expect(factPost.isError).toBeUndefined();

      const statusBefore = await fake.callTool('coord', 'swarm', {
        action: 'status',
      });
      expect(statusBefore.content[0]!.text).toContain('Open FAILs (1): #2');

      // Invalid resolves_fail_seqs (pointing at non-FAIL #3) is rejected.
      const badResolve = await fake.callTool('coord', 'post_message', {
        text: 'Resolved #3',
        message_type: 'patch_summary',
        resolves_fail_seqs: [3],
      });
      expect(badResolve.isError).toBe(true);

      // Valid patch_summary resolving #2 closes Open FAILs.
      const goodResolve = await fake.callTool('coord', 'post_message', {
        text: 'Guarded empty token in parseToken, fixing #2',
        message_type: 'patch_summary',
        scope: 'auth',
        resolves_fail_seqs: [2],
      });
      expect(goodResolve.isError).toBeUndefined();

      const statusAfter = await fake.callTool('coord', 'swarm', {
        action: 'status',
      });
      expect(statusAfter.content[0]!.text).toContain('Open FAILs: none');

      // search_board returns ranked results with referenced_by and respects message_types & Rel > 0.
      const searchHits = await fake.callTool(
        'worker-session-1',
        'search_board',
        {
          query: 'token middleware',
          message_types: ['fail'],
        },
      );
      expect(searchHits.isError).toBeUndefined();
      expect(searchHits.content[0]!.text).toContain('#2 [FAIL]');
      expect(searchHits.content[0]!.text).toContain('referenced_by: [#3, #4]');

      const irrelevant = await fake.callTool(
        'worker-session-1',
        'search_board',
        {
          query: 'kubernetes ingress helm',
        },
      );
      expect(irrelevant.content[0]!.text).toContain('no matching posts');

      await swarm.stopSwarm('coord');
    });
  });

  describe('3. read_plan, atomic claim_work_item, and wake-on-completion', () => {
    it('enforces atomic claiming, 1-running-item cap, and wakes at most 1 idle worker on completion', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'plan-demo' });
      await swarm.addWorkers('plan-demo', 'coordinator', {
        name: 'w',
        brief: 'help with queue',
        n: 3,
      });

      // Mark all 3 workers waiting.
      for (const sid of [
        'worker-session-1',
        'worker-session-2',
        'worker-session-3',
      ]) {
        fake.ensureStream(sid).push({ type: 'turn_complete' } as BridgeEvent);
      }
      await vi.waitFor(async () => {
        const roster = await swarm
          .getActiveSwarmForSession('coord')!
          .store.readRoster();
        expect(
          roster
            .filter((m) => m.role === 'worker')
            .every((m) => m.state === 'waiting'),
        ).toBe(true);
      });

      await swarm.updatePlan('plan-demo', 'coordinator', {
        goal: 'Ship Wave 2',
        upsertWorkItems: [
          { id: 't1', title: 'Task 1', owners: ['w-1'], status: 'running' },
          { id: 't2', title: 'Task 2', owners: [], status: 'queued' },
          { id: 't3', title: 'Task 3', owners: [], status: 'queued' },
        ],
      });

      // Worker read_plan works (read-only).
      const planRead = await fake.callTool('worker-session-2', 'read_plan', {});
      expect(planRead.isError).toBeUndefined();
      expect(planRead.content[0]!.text).toContain('Ship Wave 2');
      expect(planRead.content[0]!.text).toContain('t2: Task 2');

      // Coordinator cannot call claim_work_item.
      const coordClaim = await fake.callTool('coord', 'claim_work_item', {
        work_item_id: 't2',
      });
      expect(coordClaim.isError).toBe(true);

      // Worker w-1 already owns running item t1 -> 1-running-item cap rejects claiming t2.
      const busyClaim = await fake.callTool(
        'worker-session-1',
        'claim_work_item',
        { work_item_id: 't2' },
      );
      expect(busyClaim.isError).toBe(true);
      expect(busyClaim.content[0]!.text).toContain('already owns running');

      // Concurrent claims on t2 from w-2 and w-3 -> atomic: exactly ONE succeeds!
      const [c2, c3] = await Promise.all([
        fake.callTool('worker-session-2', 'claim_work_item', {
          work_item_id: 't2',
        }),
        fake.callTool('worker-session-3', 'claim_work_item', {
          work_item_id: 't2',
        }),
      ]);
      const successes = [c2, c3].filter((r) => !r.isError);
      const failures = [c2, c3].filter((r) => r.isError);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);

      // Release w-2 & w-3 to waiting, keep w-1 running t1, mark t1 done -> t3 is still queued.
      // Only 1 idle worker without a running item (the loser of t2 claim) should wake — NOT thundering herd!
      const winnerIdx = !c2.isError ? 2 : 3;
      const idleSession =
        winnerIdx === 2 ? 'worker-session-3' : 'worker-session-2';
      const busySession =
        winnerIdx === 2 ? 'worker-session-2' : 'worker-session-3';
      const idleBefore = fake.promptsFor(idleSession).length;
      const busyBefore = fake.promptsFor(busySession).length;
      const w1Before = fake.promptsFor('worker-session-1').length;

      // Also mark t1 done (2 eligible idle workers -> wakes strictly 1, no thundering herd).
      await swarm.updatePlan('plan-demo', 'coordinator', {
        upsertWorkItems: [
          {
            id: 't1',
            title: 'Task 1',
            owners: ['w-1'],
            status: 'done',
            submissionState: 'submitted',
          },
        ],
      });

      const totalWoken =
        fake.promptsFor(idleSession).length -
        idleBefore +
        (fake.promptsFor('worker-session-1').length - w1Before);
      expect(totalWoken).toBe(1);
      expect(fake.promptsFor(busySession).length).toBe(busyBefore);

      await swarm.stopSwarm('coord');
    });
  });

  describe('4. inspect_worker_diff and apply_worker_patch via MCP', () => {
    it('inspects scoped diffs and applies clean patches safely across branch worktrees', async () => {
      const git = (cwd: string, ...args: string[]) =>
        execFileAsync('git', args, { cwd });
      await fs.mkdir(path.join(workspaceCwd, 'src'), { recursive: true });
      await git(workspaceCwd, 'init', '-b', 'main');
      await git(workspaceCwd, 'config', 'user.email', 'test@example.com');
      await git(workspaceCwd, 'config', 'user.name', 'Test');
      await fs.writeFile(
        path.join(workspaceCwd, 'src', 'x.ts'),
        'export const x = 1;\n',
      );
      await git(workspaceCwd, 'add', '.');
      await git(workspaceCwd, 'commit', '-m', 'init');

      const realOps: SwarmWorktreeOperations = {
        async createWorktree({ worktreePath, branchName }) {
          await fs.mkdir(path.dirname(worktreePath), { recursive: true });
          await git(
            workspaceCwd,
            'worktree',
            'add',
            worktreePath,
            '-b',
            branchName,
          );
        },
        async removeWorktree({ worktreePath, branchName }) {
          await git(
            workspaceCwd,
            'worktree',
            'remove',
            '--force',
            worktreePath,
          );
          await git(workspaceCwd, 'branch', '-D', branchName);
        },
      };

      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, {
        stallWatchdogMs: 0,
        worktreeOps: realOps,
      });
      await swarm.activateSwarm('coord', { swarmId: 'diff-demo' });
      await swarm.addWorkers('diff-demo', 'coordinator', {
        name: 'alice',
        brief: 'edit x',
        workspace: 'branch',
      });
      await swarm.addWorkers('diff-demo', 'coordinator', {
        name: 'bob',
        brief: 'consume x',
        workspace: 'branch',
      });

      const roster = await swarm
        .getActiveSwarmForSession('coord')!
        .store.readRoster();
      const aliceWt = roster.find((m) => m.name === 'alice')!.worktreePath!;
      const bobWt = roster.find((m) => m.name === 'bob')!.worktreePath!;

      await fs.writeFile(
        path.join(aliceWt, 'src', 'x.ts'),
        'export const x = 99;\n',
      );
      await git(aliceWt, 'add', 'src/x.ts');
      await git(aliceWt, 'commit', '-m', 'update x');

      const inspected = await fake.callTool('coord', 'inspect_worker_diff', {
        member: 'alice',
        paths: ['src/x.ts'],
      });
      expect(inspected.isError).toBeUndefined();
      expect(inspected.content[0]!.text).toContain('export const x = 99;');

      // Path traversal rejected via MCP.
      const badInspect = await fake.callTool('coord', 'inspect_worker_diff', {
        member: 'alice',
        paths: ['../outside.ts'],
      });
      expect(badInspect.isError).toBe(true);

      // Coordinator (inherit mode) cannot apply_worker_patch.
      const coordApply = await fake.callTool('coord', 'apply_worker_patch', {
        member: 'alice',
        paths: ['src/x.ts'],
      });
      expect(coordApply.isError).toBe(true);

      // Dirty local file in bob's worktree blocks apply.
      await fs.writeFile(
        path.join(bobWt, 'src', 'x.ts'),
        'export const x = 7;\n',
      );
      const dirtyApply = await fake.callTool(
        'worker-session-2',
        'apply_worker_patch',
        { member: 'alice', paths: ['src/x.ts'] },
      );
      expect(dirtyApply.isError).toBe(true);
      expect(dirtyApply.content[0]!.text).toContain('uncommitted local');

      // Clean bob worktree applies cleanly.
      await git(bobWt, 'checkout', '--', 'src/x.ts');
      const okApply = await fake.callTool(
        'worker-session-2',
        'apply_worker_patch',
        { member: 'alice', paths: ['src/x.ts'] },
      );
      expect(okApply.isError).toBeUndefined();
      await expect(
        fs.readFile(path.join(bobWt, 'src', 'x.ts'), 'utf8'),
      ).resolves.toBe('export const x = 99;\n');

      await swarm.stopSwarm('coord');
    });
  });

  describe('5. budget circuit-breaker, ping-pong guard, and 45s watchdog deltas', () => {
    it('enforces one-shot 80% warning, 100% hard block on addWorkers, KPIs in status, and ping-pong detection', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', {
        swarmId: 'budget-demo',
        budget: { maxTokens: 100_000 },
      });
      await swarm.addWorkers('budget-demo', 'coordinator', {
        name: 'alice',
        brief: 'work A',
      });
      await swarm.addWorkers('budget-demo', 'coordinator', {
        name: 'bob',
        brief: 'work B',
      });

      // Push 85% token usage and complete alice's turn -> one-shot soft warning posted.
      const setStats = (
        sessionId: string,
        promptCount: number,
        promptTokens: number,
        cachedTokens: number,
        candidateTokens: number,
        toolCounts?: Record<string, number>,
      ) =>
        fake.statsBySession.set(
          sessionId,
          makeStats({
            sessionId,
            promptCount,
            promptTokens,
            cachedTokens,
            candidateTokens,
            toolCounts,
          }),
        );
      setStats('coord', 2, 20_000, 16_000, 5_000, {
        mcp__swarm__swarm: 2,
        read_file: 6,
      });
      setStats('worker-session-1', 4, 55_000, 44_000, 5_000, {
        mcp__swarm__post_message: 2,
        edit_file: 10,
      });

      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(async () => {
        const posts = await swarm
          .getActiveSwarmForSession('coord')!
          .store.readBoard();
        expect(posts.some((p) => p.text.includes('soft warning'))).toBe(true);
      });

      // Status surfaces Team KPIs and Budget utilization.
      const status = await fake.callTool('coord', 'swarm', {
        action: 'status',
      });
      expect(status.content[0]!.text).toContain('Team KPIs: totalTokens=85000');
      expect(status.content[0]!.text).toContain('Budget: 85.0%');

      // Further turn at 90% does NOT emit a second soft warning.
      setStats('worker-session-1', 5, 60_000, 48_000, 5_000, {
        mcp__swarm__post_message: 2,
        edit_file: 10,
      });
      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await new Promise((r) => setTimeout(r, 30));
      const postsAfter90 = await swarm
        .getActiveSwarmForSession('coord')!
        .store.readBoard();
      expect(
        postsAfter90.filter((p) => p.text.includes('soft warning')),
      ).toHaveLength(1);

      // Ping-pong detector triggers at 4 consecutive Swarm-only exchanges with 0 non-Swarm tool growth.
      await swarm.sendAgentDirectMessage('budget-demo', 'alice', {
        to: 'bob',
        text: 'ping 1',
      });
      await swarm.sendAgentDirectMessage('budget-demo', 'bob', {
        to: 'alice',
        text: 'pong 2',
      });
      const r3 = await swarm.sendAgentDirectMessage('budget-demo', 'alice', {
        to: 'bob',
        text: 'ping 3',
      });
      expect(r3.warning).toBeUndefined();
      const r4 = await swarm.sendAgentDirectMessage('budget-demo', 'bob', {
        to: 'alice',
        text: 'pong 4',
      });
      expect(r4.warning).toContain('Ping-pong chatter detected');

      // Cross 100% -> addWorkers is hard-blocked with "Budget exceeded".
      setStats('worker-session-1', 6, 80_000, 48_000, 5_000);
      await expect(
        swarm.addWorkers('budget-demo', 'coordinator', {
          name: 'carol',
          brief: 'should be blocked',
        }),
      ).rejects.toThrow(/Budget exceeded/i);

      await swarm.stopSwarm('coord');
    });

    it('includes per-member promptCount deltas and unfinished work items in stall watchdog prompt', async () => {
      expect(DEFAULT_STALL_WATCHDOG_MS).toBe(45_000);
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, {
        stallWatchdogMs: 25,
      });
      await swarm.activateSwarm('coord', { swarmId: 'wd-demo' });
      await swarm.addWorkers('wd-demo', 'coordinator', {
        name: 'alice',
        brief: 'finish item',
      });
      await swarm.updatePlan('wd-demo', 'coordinator', {
        goal: 'Watchdog goal',
        upsertWorkItems: [
          {
            id: 'item-1',
            title: 'Pending integration',
            owners: ['alice'],
            status: 'running',
          },
        ],
      });

      fake.statsBySession.set(
        'coord',
        makeStats({ sessionId: 'coord', promptCount: 2 }),
      );
      fake.statsBySession.set(
        'worker-session-1',
        makeStats({ sessionId: 'worker-session-1', promptCount: 5 }),
      );

      // Worker finishes turn while work item remains unfinished -> watchdog fires.
      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);

      await vi.waitFor(() => {
        const stallPrompt = fake.prompts.find(
          (p) =>
            p.sessionId === 'coord' &&
            p.modelPrompt?.includes('[Swarm Stall Watchdog'),
        );
        expect(stallPrompt).toBeDefined();
        expect(stallPrompt!.modelPrompt).toContain(
          'Prompt deltas since last watchdog check:',
        );
        expect(stallPrompt!.modelPrompt).toContain('@alice=+5');
        expect(stallPrompt!.modelPrompt).toContain(
          'item-1: Pending integration',
        );
      });

      await swarm.stopSwarm('coord');
    });
  });
});
