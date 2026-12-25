/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SwarmStore } from './swarm-store.js';
import {
  formatWorkerWakePrompt,
  SwarmWakeEngine,
} from './swarm-wake-engine.js';
import {
  SWARM_COORDINATOR_NAME,
  type SwarmCoordinatorWakeEvent,
  type SwarmMemberRecord,
} from './types.js';

const mkWorker = (
  name: string,
  cwd: string,
  o: Partial<SwarmMemberRecord> = {},
): SwarmMemberRecord => ({
  name,
  role: 'worker',
  addedBy: SWARM_COORDINATOR_NAME,
  agentId: `agent-${name}`,
  workspaceMode: 'inherit',
  workspacePath: cwd,
  state: 'waiting',
  postsCount: 0,
  lastPostSeq: 0,
  lastReadSeq: 0,
  lastNudgedSeq: 0,
  waitMentionsOnly: true,
  createdAt: Date.now(),
  ...o,
});

describe('SwarmWakeEngine', () => {
  let tmpDir: string;
  let store: SwarmStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'swarm-wake-test-'));
    store = await SwarmStore.create({
      sessionId: 'sess-wake',
      swarmId: 'swarm-wake',
      title: 'Wake Test',
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });
    await store.mutateRoster((r) => {
      r.members['worker-a'] = mkWorker('worker-a', tmpDir);
      r.members['worker-b'] = mkWorker('worker-b', tmpDir, {
        waitMentionsOnly: false,
      });
    });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('wakes qualifying workers, deduplicates wakes, and preserves earliest unread seq on gaps & revival', async () => {
    const gapPrompt = formatWorkerWakePrompt(
      'worker-a',
      [
        {
          seq: 2,
          agent: 'coordinator',
          text: '@worker-a a',
          mentions: ['worker-a'],
          all: false,
          refs: [],
          ts: 1,
        },
        {
          seq: 4,
          agent: 'coordinator',
          text: '@worker-a b',
          mentions: ['worker-a'],
          all: false,
          refs: [],
          ts: 2,
        },
      ],
      4,
    );
    expect(gapPrompt).toContain('read_board(since=1)');

    const woken: Array<{ member: string; prompt: string }> = [];
    const coordWakes: SwarmCoordinatorWakeEvent[] = [];
    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async (member, prompt) => {
        woken.push({ member, prompt });
      },
      onWakeCoordinator: (ev) => coordWakes.push(ev),
      stallThresholdMs: 0,
    });

    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a inspect X',
    });
    await engine.flush();
    expect(woken.map((w) => w.member).sort()).toEqual(['worker-a', 'worker-b']);

    woken.length = 0;
    await engine.flush();
    expect(woken).toEqual([]);

    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'general note',
    });
    await engine.flush();
    expect(woken.map((w) => w.member)).toEqual(['worker-b']);

    await store.mutateRoster((r) => {
      r.members['sleeper'] = mkWorker('sleeper', tmpDir, { state: 'stopped' });
    });
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@sleeper first',
    }); // #3
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'unrelated',
    }); // #4
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@sleeper second',
    }); // #5
    woken.length = 0;
    await engine.flush();
    const sleeperWake = woken.find((w) => w.member === 'sleeper');
    expect(sleeperWake?.prompt).toContain('#3, #5');
    expect(sleeperWake?.prompt).toContain('read_board(since=2)');

    woken.length = 0;
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@all sync',
    });
    await engine.flush();
    expect(woken.map((w) => w.member).sort()).toEqual([
      'sleeper',
      'worker-a',
      'worker-b',
    ]);

    // Coalesces rapid Coordinator wakes in the same tick
    await store.appendPost({
      agent: 'worker-a',
      text: '@coordinator part 1',
    });
    const c2 = await store.appendPost({
      agent: 'worker-b',
      text: '@coordinator part 2',
    });
    await engine.flush();
    await engine.flush();
    await new Promise((r) => setTimeout(r, 0));
    expect(coordWakes).toHaveLength(1);
    expect(coordWakes[0]?.latestSeq).toBe(c2.message.seq);
    expect(coordWakes[0]?.fromAgents.sort()).toEqual(['worker-a', 'worker-b']);
    engine.dispose();
  });

  it('handles DeferPark, zero-LLM stall watchdog, approval pause, and working->waiting race', async () => {
    let fakeNow = 1_000;
    let approvalPending = true;
    let liveState: 'working' | 'waiting' = 'working';
    const coordWakes: SwarmCoordinatorWakeEvent[] = [];
    const woken: string[] = [];

    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async (m) => {
        woken.push(m);
      },
      onWakeCoordinator: (ev) => coordWakes.push(ev),
      hasAwaitingApproval: () => approvalPending,
      getLiveMemberState: (n) => (n === 'worker-a' ? liveState : 'waiting'),
      stallThresholdMs: 5_000,
      now: () => fakeNow,
    });

    engine.requestPark('worker-a', 0, true);
    expect(
      await engine.checkStop('worker-a', {
        cancelled: false,
        hadToolFailure: true,
      }),
    ).toMatchObject({ action: 'defer_park', reason: 'tool_failure' });

    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a missed in window',
    });
    await engine.flush();
    expect(woken).not.toContain('worker-a');

    fakeNow += 4_000;
    liveState = 'waiting';
    expect(await engine.flushMemberOnIdle('worker-a')).toBe(true);
    expect(woken).toContain('worker-a');
    expect(await engine.flushMemberOnIdle('worker-a')).toBe(false);

    engine.requestPark('worker-a', 0, true);
    expect(
      await engine.checkStop('worker-a', {
        cancelled: false,
        hadToolFailure: false,
      }),
    ).toMatchObject({ action: 'defer_park', reason: 'unseen_messages' });

    await store.markRead('worker-a', 1);
    engine.requestPark('worker-a', 1, true);
    expect(
      await engine.checkStop('worker-a', {
        cancelled: false,
        hadToolFailure: false,
      }),
    ).toEqual({ action: 'park' });

    fakeNow += 10_000;
    expect(await engine.checkStall()).toBe(false);
    approvalPending = false;
    fakeNow += 6_000;
    expect(await engine.checkStall()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(coordWakes).toHaveLength(1);
    expect(coordWakes[0]?.reason).toBe('stall');
    fakeNow += 20_000;
    expect(await engine.checkStall()).toBe(false);

    await store.updatePlan({
      goal: 'Done',
      upsertWorkItems: [
        { id: 'item-1', title: 'Task 1', owners: ['worker-a'], status: 'done' },
      ],
    });
    await store.appendPost({
      agent: 'worker-a',
      text: 'finished',
    });
    await engine.flush();
    fakeNow += 20_000;
    expect(await engine.checkStall()).toBe(false);
    engine.dispose();
  });

  it('keeps an undelivered mention retryable when the wake rejects', async () => {
    const delivered: string[] = [];
    let failWorkerA = true;
    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async (member) => {
        if (member === 'worker-a' && failWorkerA) {
          failWorkerA = false;
          throw new Error('revival failed');
        }
        delivered.push(member);
      },
      stallThresholdMs: 0,
    });

    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a inspect X',
    });

    await engine.flush();
    expect(delivered).toEqual(['worker-b']);

    await engine.flush();
    expect(delivered).toEqual(['worker-b', 'worker-a']);

    // Once delivered, the advanced cursor keeps the same mention from re-waking.
    await engine.flush();
    expect(delivered).toEqual(['worker-b', 'worker-a']);

    failWorkerA = true;
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a inspect Y',
    });
    expect(await engine.flushMemberOnIdle('worker-a')).toBe(false);
    expect(await engine.flushMemberOnIdle('worker-a')).toBe(true);
    engine.dispose();
  });
});
