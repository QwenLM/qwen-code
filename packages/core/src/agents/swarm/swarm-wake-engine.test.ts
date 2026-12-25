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
  type SwarmBoardMessage,
  type SwarmCoordinatorWakeEvent,
} from './types.js';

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
      r.members['worker-a'] = {
        name: 'worker-a',
        role: 'worker',
        addedBy: SWARM_COORDINATOR_NAME,
        agentId: 'agent-a',
        workspaceMode: 'inherit',
        workspacePath: tmpDir,
        state: 'waiting',
        postsCount: 0,
        lastPostSeq: 0,
        lastReadSeq: 0,
        lastNudgedSeq: 0,
        waitMentionsOnly: true,
        createdAt: Date.now(),
      };
      r.members['worker-b'] = {
        name: 'worker-b',
        role: 'worker',
        addedBy: SWARM_COORDINATOR_NAME,
        agentId: 'agent-b',
        workspaceMode: 'inherit',
        workspacePath: tmpDir,
        state: 'waiting',
        postsCount: 0,
        lastPostSeq: 0,
        lastReadSeq: 0,
        lastNudgedSeq: 0,
        waitMentionsOnly: false,
        createdAt: Date.now(),
      };
    });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('wakes qualifying idle workers on @mention/@all and prevents duplicate wakes for already-nudged seqs', async () => {
    const woken: Array<{ member: string; prompt: string }> = [];
    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async (member, prompt) => {
        woken.push({ member, prompt });
      },
      stallThresholdMs: 0,
    });

    // Mention only worker-a; worker-b has waitMentionsOnly=false so it wakes too.
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a please inspect module X',
    });
    await engine.flush();

    expect(woken.map((w) => w.member).sort()).toEqual(['worker-a', 'worker-b']);

    // Flushing again must NOT duplicate wakes because lastNudgedSeq advanced.
    woken.length = 0;
    await engine.flush();
    expect(woken).toEqual([]);

    // Non-mention post does not wake worker-a (mentionsOnly=true) but wakes worker-b (mentionsOnly=false).
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'general note without mention',
    });
    await engine.flush();
    expect(woken.map((w) => w.member)).toEqual(['worker-b']);

    // @all wakes both.
    woken.length = 0;
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@all stop and sync',
    });
    await engine.flush();
    expect(woken.map((w) => w.member).sort()).toEqual(['worker-a', 'worker-b']);

    engine.dispose();
  });

  it('coalesces rapid Coordinator wakes within the same tick', async () => {
    const coordWakes: SwarmCoordinatorWakeEvent[] = [];
    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async () => {},
      onWakeCoordinator: (ev) => coordWakes.push(ev),
      stallThresholdMs: 0,
    });

    await store.appendPost({
      agent: 'worker-a',
      text: '@coordinator done part 1',
    });
    const p2 = await store.appendPost({
      agent: 'worker-b',
      text: '@coordinator done part 2',
    });

    await engine.flush();
    await engine.flush();
    // Let microtask coalescer fire.
    await new Promise((r) => setTimeout(r, 0));

    expect(coordWakes).toHaveLength(1);
    expect(coordWakes[0]?.latestSeq).toBe(p2.message.seq);
    expect(coordWakes[0]?.fromAgents.sort()).toEqual(['worker-a', 'worker-b']);

    engine.dispose();
  });

  it('cancels parking (DeferPark) when a sibling tool failed or unseen messages arrived before turn end', async () => {
    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async () => {},
      stallThresholdMs: 0,
    });

    // Case 1: sibling tool failed in same turn as swarm_wait
    engine.requestPark('worker-a', 0, true);
    const resFail = await engine.checkStop('worker-a', {
      cancelled: false,
      hadToolFailure: true,
    });
    expect(resFail.action).toBe('defer_park');
    if (resFail.action === 'defer_park') {
      expect(resFail.reason).toBe('tool_failure');
    }

    // Case 2: qualifying post arrived before turn ended
    engine.requestPark('worker-a', 0, true);
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a urgent update before you park',
    });
    const resMsg = await engine.checkStop('worker-a', {
      cancelled: false,
      hadToolFailure: false,
    });
    expect(resMsg.action).toBe('defer_park');
    if (resMsg.action === 'defer_park') {
      expect(resMsg.reason).toBe('unseen_messages');
    }

    // Case 3: clean turn with no unseen messages parks cleanly
    await store.markRead('worker-a', 1);
    engine.requestPark('worker-a', 1, true);
    const resClean = await engine.checkStop('worker-a', {
      cancelled: false,
      hadToolFailure: false,
    });
    expect(resClean).toEqual({ action: 'park' });

    engine.dispose();
  });

  it('runs zero-LLM stall watchdog once per stall episode and pauses while awaitingApproval is true', async () => {
    let fakeNow = 1000;
    let approvalPending = true;
    const coordWakes: SwarmCoordinatorWakeEvent[] = [];

    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async () => {},
      onWakeCoordinator: (ev) => coordWakes.push(ev),
      hasAwaitingApproval: () => approvalPending,
      stallThresholdMs: 5_000,
      now: () => fakeNow,
    });

    // Advance past threshold while approval is pending -> watchdog MUST pause.
    fakeNow += 10_000;
    expect(await engine.checkStall()).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(coordWakes).toHaveLength(0);

    // Clear approval and advance past threshold -> fires once.
    approvalPending = false;
    fakeNow += 6_000;
    expect(await engine.checkStall()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(coordWakes).toHaveLength(1);
    expect(coordWakes[0]?.reason).toBe('stall');

    // Must NOT spam repeatedly on subsequent ticks while head hasn't moved.
    fakeNow += 20_000;
    expect(await engine.checkStall()).toBe(false);

    // When all plan items are done, watchdog stays silent even after new activity.
    await store.updatePlan({
      goal: 'Done goal',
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

  it('flushMemberOnIdle catches unseen mentions missed while working without resetting stall timer', async () => {
    let fakeNow = 1_000;
    let liveState: 'working' | 'waiting' = 'working';
    const woken: string[] = [];

    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async (member) => {
        woken.push(member);
      },
      getLiveMemberState: (name) =>
        name === 'worker-a' ? liveState : 'waiting',
      stallThresholdMs: 5_000,
      now: () => fakeNow,
    });

    // Mention arrives while worker-a is still 'working'; flush skips worker-a.
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a missed during working->waiting race',
    });
    await engine.flush();
    expect(woken).not.toContain('worker-a');

    // Advance time without resetting board activity, then settle worker-a to waiting.
    fakeNow += 4_000;
    liveState = 'waiting';
    expect(await engine.flushMemberOnIdle('worker-a')).toBe(true);
    expect(woken).toContain('worker-a');

    // Calling flushMemberOnIdle again is a no-op (lastNudgedSeq already caught up)
    // and does NOT reset lastBoardActivityAt, so advancing 1_500ms more crosses 5_000ms.
    expect(await engine.flushMemberOnIdle('worker-a')).toBe(false);
    fakeNow += 1_500;
    expect(await engine.checkStall()).toBe(true);

    engine.dispose();
  });

  it('points read_board below the oldest announced post even when seqs have gaps', () => {
    const msg = (seq: number): SwarmBoardMessage => ({
      seq,
      agent: SWARM_COORDINATOR_NAME,
      text: `post ${seq}`,
      mentions: ['worker-a'],
      all: false,
      refs: [],
      ts: 0,
    });

    const prompt = formatWorkerWakePrompt('worker-a', [msg(2), msg(4)], 4);

    expect(prompt).toContain('#2, #4');
    expect(prompt).toContain('read_board(since=1)');
  });

  it('delivers every unseen mention when a busy worker becomes wakeable again', async () => {
    let workerAState: 'working' | 'waiting' = 'working';
    const woken: Array<{ member: string; prompt: string }> = [];
    const engine = new SwarmWakeEngine({
      store,
      onWakeWorker: async (member, prompt) => {
        woken.push({ member, prompt });
      },
      getLiveMemberState: (name) =>
        name === 'worker-a' ? workerAState : 'working',
      stallThresholdMs: 0,
    });

    for (const text of ['@worker-a first', '@worker-a second']) {
      await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text });
      await engine.flush();
      expect(woken).toEqual([]);
    }

    workerAState = 'waiting';
    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a third',
    });
    await engine.flush();

    expect(woken.map((w) => w.member)).toEqual(['worker-a']);
    expect(woken[0]?.prompt).toContain('#1, #2, #3');
    expect(woken[0]?.prompt).toContain('read_board(since=0)');

    engine.dispose();
  });
});
