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
import { SwarmWakeEngine } from './swarm-wake-engine.js';
import {
  SWARM_COORDINATOR_NAME,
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
    const post1 = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@worker-a please inspect module X',
    });
    await engine.flush(post1.message);

    expect(woken.map((w) => w.member).sort()).toEqual(['worker-a', 'worker-b']);

    // Flushing the same message again must NOT duplicate wakes because lastNudgedSeq advanced.
    woken.length = 0;
    await engine.flush(post1.message);
    expect(woken).toEqual([]);

    // Non-mention post does not wake worker-a (mentionsOnly=true) but wakes worker-b (mentionsOnly=false).
    const post2 = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'general note without mention',
    });
    await engine.flush(post2.message);
    expect(woken.map((w) => w.member)).toEqual(['worker-b']);

    // @all wakes both.
    woken.length = 0;
    const post3 = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: '@all stop and sync',
    });
    await engine.flush(post3.message);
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

    const p1 = await store.appendPost({
      agent: 'worker-a',
      text: '@coordinator done part 1',
    });
    const p2 = await store.appendPost({
      agent: 'worker-b',
      text: '@coordinator done part 2',
    });

    await engine.flush(p1.message);
    await engine.flush(p2.message);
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
    const post = await store.appendPost({
      agent: 'worker-a',
      text: 'finished',
    });
    await engine.flush(post.message);
    fakeNow += 20_000;
    expect(await engine.checkStall()).toBe(false);

    engine.dispose();
  });
});
