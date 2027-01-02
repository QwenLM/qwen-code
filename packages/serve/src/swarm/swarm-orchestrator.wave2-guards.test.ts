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
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { DEFAULT_STALL_WATCHDOG_MS, SwarmOrchestrator } from './index.js';

interface FakeStream {
  push(event: BridgeEvent): void;
  close(): void;
  iterable: AsyncIterable<BridgeEvent>;
}

function createFakeStream(): FakeStream {
  const queue: BridgeEvent[] = [];
  let closed = false;
  let notify: (() => void) | null = null;
  const wake = () => {
    notify?.();
    notify = null;
  };
  return {
    push: (e) => {
      queue.push(e);
      wake();
    },
    close: () => {
      closed = true;
      wake();
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({
        async next() {
          while (queue.length === 0 && !closed) {
            await new Promise<void>((r) => {
              notify = r;
            });
          }
          return queue.length > 0
            ? { value: queue.shift()!, done: false }
            : { value: undefined as unknown as BridgeEvent, done: true };
        },
      }),
    },
  };
}

function createHarness(baseDir: string, workspaceCwd: string) {
  let spawnCounter = 0;
  const streams = new Map<string, FakeStream>();
  const prompts: Array<{
    sessionId: string;
    text: string;
    modelPrompt?: string;
  }> = [];
  const midTurnCalls: Array<{
    sessionId: string;
    message: string;
    options?: { onSettledWithoutDrain?: () => void };
  }> = [];
  const registry = new ClientMcpSenderRegistry();
  const ensureStream = (id: string) => {
    let s = streams.get(id);
    if (!s) {
      s = createFakeStream();
      streams.set(id, s);
    }
    return s;
  };

  const sendPrompt = vi.fn(
    async (
      sessionId: string,
      req: { prompt: Array<{ text?: string }> },
      _ctx?: unknown,
      sendOpts?: { modelPrompt?: string; onPromptAdmitted?: () => void },
    ) => {
      prompts.push({
        sessionId,
        text: req.prompt.map((b) => b.text ?? '').join('\n'),
        modelPrompt: sendOpts?.modelPrompt,
      });
      sendOpts?.onPromptAdmitted?.();
      return { stopReason: 'end_turn' };
    },
  );

  const enqueueMidTurnMessage = vi.fn(
    (
      sessionId: string,
      message: string,
      _ctx?: unknown,
      messageId?: string,
      options?: { onSettledWithoutDrain?: () => void },
    ) => {
      midTurnCalls.push({ sessionId, message, options });
      return { accepted: true, messageId };
    },
  );

  const runtime = {
    workspaceId: 'ws-guards',
    workspaceCwd,
    sessionRuntimeBaseDir: baseDir,
    primary: true,
    trusted: true,
    clientMcpSenderRegistry: registry,
    bridge: {
      spawnOrAttach: vi.fn(async () => {
        const sessionId = `worker-session-${++spawnCounter}`;
        ensureStream(sessionId);
        return { sessionId, currentCwd: workspaceCwd };
      }),
      sendPrompt,
      subscribeEvents: vi.fn((id: string) => ensureStream(id).iterable),
      addSessionRuntimeMcpServer: vi.fn(async () => ({
        added: true,
        toolCount: 10,
      })),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({ removed: true })),
      cancelSession: vi.fn(async () => {}),
      closeSession: vi.fn(async (id: string) => {
        streams.get(id)?.close();
      }),
      updateSessionMetadata: vi.fn(() => ({})),
      enqueueMidTurnMessage,
      getSessionStatsStatus: vi.fn(async () => ({
        v: 1,
        sessionId: 's',
        workspaceCwd,
        sessionStartTimeMs: 1,
        durationMs: 1,
        promptCount: 1,
        models: {},
        sources: [],
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
        skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      })),
    },
  } as unknown as WorkspaceRuntime;

  return {
    runtime,
    streams,
    prompts,
    midTurnCalls,
    sendPrompt,
    enqueueMidTurnMessage,
    ensureStream,
  };
}

describe('Swarm Wave 2 mid-turn steering & race guards', () => {
  let tmpDir: string;
  let workspaceCwd: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-guards-'));
    workspaceCwd = path.join(tmpDir, 'repo');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('excludes already-steered posts from wait() and prunes steeredBoardSeqs on cursor advance', async () => {
    const h = createHarness(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(h.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'g1' });
    await swarm.addWorkers('g1', 'coordinator', {
      name: 'alice',
      brief: 'own auth',
    });

    // #2 is non-urgent @all (stays below cursor); #3 is urgent @alice (steered mid-turn).
    await swarm.postMessage('g1', 'coordinator', { text: '@all freeze API' });
    await swarm.postMessage('g1', 'coordinator', {
      text: '@alice stop and patch bug',
    });
    expect(h.midTurnCalls).toHaveLength(1);

    // alice calls swarm_wait(since: 1) after draining #3 -> receives ONLY #2, never double-delivering #3.
    const waitRes = await swarm.wait('g1', 'alice', { since: 1 });
    expect(waitRes.parked).toBe(false);
    expect(waitRes.messages.map((m) => m.seq)).toEqual([2]);

    // Cursor advanced past #3 and steered set pruned -> subsequent wait parks cleanly.
    const secondWait = await swarm.wait('g1', 'alice', {});
    expect(secondWait.parked).toBe(true);
    await swarm.stopSwarm('coord');
  });

  it('preserves steeredBoardSeqs across sendSessionPrompt errors so retry does not double-deliver', async () => {
    const h = createHarness(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(h.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'g2' });
    await swarm.addWorkers('g2', 'coordinator', {
      name: 'alice',
      brief: 'own auth',
    });

    // #2 non-urgent @all, #3 steered @alice -> lastDeliveredSeq remains 1 while steeredBoardSeqs has {3}.
    await swarm.postMessage('g2', 'coordinator', { text: '@all queued note' });
    await swarm.postMessage('g2', 'coordinator', {
      text: '@alice already steered',
    });
    expect(h.midTurnCalls).toHaveLength(1);

    // First turn_complete delivery fails in sendSessionPrompt -> must NOT discard steeredBoardSeqs.
    h.sendPrompt.mockRejectedValueOnce(new Error('transient queue full'));
    h.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as BridgeEvent);
    await new Promise((r) => setTimeout(r, 40));

    // Retry on next turn_complete delivers ONLY #2, still excluding already-steered #3!
    const beforeRetry = h.prompts.filter(
      (p) => p.sessionId === 'worker-session-1',
    ).length;
    h.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as BridgeEvent);
    await vi.waitFor(() => {
      expect(
        h.prompts.filter((p) => p.sessionId === 'worker-session-1').length,
      ).toBe(beforeRetry + 1);
    });
    const delivered = h.prompts
      .filter((p) => p.sessionId === 'worker-session-1')
      .at(-1)!;
    expect(delivered.text).toContain('queued note');
    expect(delivered.text).not.toContain('already steered');
    await swarm.stopSwarm('coord');
  });

  it('rolls back waitSince alongside lastDeliveredSeq when onSettledWithoutDrain fires after swarm_wait()', async () => {
    const h = createHarness(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(h.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'g3' });
    await swarm.addWorkers('g3', 'coordinator', {
      name: 'alice',
      brief: 'own auth',
    });

    // Steer #2 speculatively advances lastDeliveredSeq = 2.
    await swarm.postMessage('g3', 'coordinator', {
      text: '@alice undrained urgent steer',
    });
    expect(h.midTurnCalls).toHaveLength(1);

    // Before settling, alice calls swarm_wait() omitting since -> sets waitSince = 2.
    const parked = await swarm.wait('g3', 'alice', {});
    expect(parked.parked).toBe(true);

    const beforeSettle = h.prompts.filter(
      (p) => p.sessionId === 'worker-session-1',
    ).length;
    h.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as BridgeEvent);
    await vi.waitFor(async () => {
      const roster = await swarm
        .getActiveSwarmForSession('coord')!
        .store.readRoster();
      expect(roster.find((m) => m.name === 'alice')?.state).toBe('waiting');
    });

    // Now onSettledWithoutDrain fires -> rolls back BOTH lastDeliveredSeq and waitSince and delivers #2!
    h.midTurnCalls[0]!.options?.onSettledWithoutDrain?.();
    await vi.waitFor(() => {
      expect(
        h.prompts.filter((p) => p.sessionId === 'worker-session-1').length,
      ).toBe(beforeSettle + 1);
    });
    expect(
      h.prompts.filter((p) => p.sessionId === 'worker-session-1').at(-1)!.text,
    ).toContain('undrained urgent steer');
    await swarm.stopSwarm('coord');
  });

  it('re-checks fresh target state in sendAgentDirectMessage before mid-turn steering', async () => {
    const h = createHarness(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(h.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord', { swarmId: 'g4' });
    await swarm.addWorkers('g4', 'coordinator', {
      name: 'alice',
      brief: 'work',
    });

    // Move alice to waiting first.
    h.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as BridgeEvent);
    await vi.waitFor(async () => {
      const roster = await swarm
        .getActiveSwarmForSession('coord')!
        .store.readRoster();
      expect(roster.find((m) => m.name === 'alice')?.state).toBe('waiting');
    });

    // While refreshBudgetAndEmitNotices awaits getSessionStatsStatus, alice transitions to working!
    const active = swarm.getActiveSwarmForSession('coord')!;
    const statsMock = h.runtime.bridge.getSessionStatsStatus as ReturnType<
      typeof vi.fn
    >;
    statsMock.mockImplementationOnce(async () => {
      await active.store.updateRoster((members) => {
        const m = members.find((x) => x.name === 'alice');
        if (m) m.state = 'working';
      });
      return {
        v: 1,
        sessionId: 'coord',
        workspaceCwd,
        sessionStartTimeMs: 1,
        durationMs: 1,
        promptCount: 1,
        models: {},
        sources: [],
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
        skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      };
    });

    const res = await swarm.sendAgentDirectMessage('g4', 'coordinator', {
      to: 'alice',
      text: 'urgent steer after state race',
      urgent: true,
    });
    expect(res.delivered).toBe(true);
    expect(h.midTurnCalls).toHaveLength(1);
    expect(h.midTurnCalls[0]!.message).toContain(
      'urgent steer after state race',
    );
    await swarm.stopSwarm('coord');
  });

  it('uses 45s default watchdog and injects per-member promptCount deltas and unfinished items', async () => {
    expect(DEFAULT_STALL_WATCHDOG_MS).toBe(45_000);
    const h = createHarness(tmpDir, workspaceCwd);
    const statsMock = h.runtime.bridge.getSessionStatsStatus as ReturnType<
      typeof vi.fn
    >;
    statsMock.mockImplementation(async (sessionId: string) => ({
      v: 1,
      sessionId,
      workspaceCwd,
      sessionStartTimeMs: 1,
      durationMs: 1,
      promptCount: sessionId === 'worker-session-1' ? 5 : 2,
      models: {},
      sources: [],
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    }));

    const swarm = new SwarmOrchestrator(h.runtime, { stallWatchdogMs: 25 });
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
    h.ensureStream('worker-session-1').push({
      type: 'turn_complete',
    } as BridgeEvent);

    await vi.waitFor(() => {
      const stallPrompt = h.prompts.find(
        (p) =>
          p.sessionId === 'coord' &&
          p.modelPrompt?.includes('[Swarm Stall Watchdog'),
      );
      expect(stallPrompt?.modelPrompt).toContain(
        'Prompt deltas since last watchdog check:',
      );
      expect(stallPrompt?.modelPrompt).toContain('@alice=+5');
      expect(stallPrompt?.modelPrompt).toContain('item-1: Pending integration');
    });
    await swarm.stopSwarm('coord');
  });
});
