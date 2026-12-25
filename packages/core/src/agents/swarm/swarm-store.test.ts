/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hasPersistedSwarm,
  listSessionSwarms,
  readSwarmSnapshot,
  readSwarmTranscriptHistory,
  SwarmStore,
} from './swarm-store.js';
import { SWARM_COORDINATOR_NAME } from './types.js';

describe('SwarmStore', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'swarm-store-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('allocates strictly monotonic seqs under concurrent posts and enforces requestId idempotency', async () => {
    const store = await SwarmStore.create({
      sessionId: 'sess-1',
      swarmId: 'swarm-a',
      title: 'Concurrent Board',
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });

    const results = await Promise.all([
      store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'first' }),
      store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'second' }),
      store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'third' }),
    ]);

    const seqs = results.map((r) => r.message.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3]);

    const firstIdem = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'retryable post',
      requestId: 'req-42',
    });
    expect(firstIdem.deduplicated).toBe(false);
    expect(firstIdem.message.seq).toBe(4);

    const dup = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'retryable post',
      requestId: 'req-42',
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.message.seq).toBe(4);
    expect(dup.head).toBe(4);

    const roster = await store.readRoster();
    expect(roster.head).toBe(4);
    expect(roster.members[SWARM_COORDINATOR_NAME]?.postsCount).toBe(4);
  });

  it('recovers from malformed trailing board.jsonl lines and reconciles roster head', async () => {
    const store = await SwarmStore.create({
      sessionId: 'sess-2',
      swarmId: 'swarm-recover',
      title: 'Recovery Test',
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });

    await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'msg 1' });
    await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'msg 2' });

    // Simulate a crash mid-write leaving a truncated trailing JSON line and stale head.
    await fs.appendFile(
      store.getBoardPath(),
      '{"seq":3,"agent":"coord',
      'utf8',
    );
    await store.mutateRoster((r) => {
      r.head = 0;
    });

    const reopened = await SwarmStore.open('sess-2', 'swarm-recover', tmpDir);
    const roster = await reopened.readRoster();
    expect(roster.head).toBe(2);

    const messages = await reopened.readBoardMessages();
    expect(messages.map((m) => m.seq)).toEqual([1, 2]);

    // Subsequent append continues cleanly at seq 3.
    const next = await reopened.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'msg 3 after recovery',
    });
    expect(next.message.seq).toBe(3);
  });

  it('parses @mentions and #seq refs and emits warnings for unknown or killed targets', async () => {
    const store = await SwarmStore.create({
      sessionId: 'sess-3',
      swarmId: 'swarm-mentions',
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });

    await store.mutateRoster((r) => {
      r.members['worker-1'] = {
        name: 'worker-1',
        role: 'worker',
        addedBy: SWARM_COORDINATOR_NAME,
        agentId: 'agent-w1',
        workspaceMode: 'inherit',
        workspacePath: tmpDir,
        state: 'waiting',
        postsCount: 0,
        lastPostSeq: 0,
        lastReadSeq: 0,
        lastNudgedSeq: 0,
        createdAt: Date.now(),
      };
      r.members['old-worker'] = {
        name: 'old-worker',
        role: 'worker',
        addedBy: SWARM_COORDINATOR_NAME,
        agentId: 'agent-old',
        workspaceMode: 'inherit',
        workspacePath: tmpDir,
        state: 'killed',
        postsCount: 0,
        lastPostSeq: 0,
        lastReadSeq: 0,
        lastNudgedSeq: 0,
        createdAt: Date.now(),
        killedAt: Date.now(),
      };
    });

    await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'Initial context',
    });

    const posted = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'Hey @worker-1 @old-worker @ghost @all see #1 and #99',
    });

    expect(posted.message.mentions).toEqual(['worker-1']);
    expect(posted.message.all).toBe(true);
    expect(posted.message.refs).toEqual([1]);
    expect(posted.warnings).toHaveLength(2);
    expect(posted.warnings.some((w) => w.includes('@ghost'))).toBe(true);
    expect(posted.warnings.some((w) => w.includes('@old-worker'))).toBe(true);
  });

  it('keeps lastReadSeq and lastNudgedSeq strictly separate and monotonic, and readSwarmSnapshot never mutates them', async () => {
    const store = await SwarmStore.create({
      sessionId: 'sess-4',
      swarmId: 'swarm-ro',
      title: 'Read Only Check',
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });

    await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'post 1' });
    await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'post 2' });
    await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'post 3' });

    await store.markNudged(SWARM_COORDINATOR_NAME, 3);
    await store.markRead(SWARM_COORDINATOR_NAME, 1);
    await store.markRead(SWARM_COORDINATOR_NAME, 0); // monotonic: must not regress

    const before = await store.readRoster();
    expect(before.members[SWARM_COORDINATOR_NAME]?.lastReadSeq).toBe(1);
    expect(before.members[SWARM_COORDINATOR_NAME]?.lastNudgedSeq).toBe(3);

    // Full snapshot
    const full = await readSwarmSnapshot('sess-4', {}, { baseDir: tmpDir });
    expect(full.state).toBe('persisted');
    expect(full.unchanged).toBe(false);
    if (full.state !== 'not_found' && !full.unchanged) {
      expect(full.posts.map((p) => p.seq)).toEqual([1, 2, 3]);
      expect(full.incremental).toBe(false);
      expect(full.plan).toBeNull();

      // ETag unchanged hit
      const same = await readSwarmSnapshot(
        'sess-4',
        { swarmId: 'swarm-ro', etag: full.etag },
        { baseDir: tmpDir },
      );
      expect(same.unchanged).toBe(true);

      // Incremental sinceSeq with matching rosterKey
      const inc = await readSwarmSnapshot(
        'sess-4',
        { swarmId: 'swarm-ro', sinceSeq: 1, rosterKey: full.rosterKey },
        { baseDir: tmpDir },
      );
      expect(inc.unchanged).toBe(false);
      if (inc.state !== 'not_found' && !inc.unchanged) {
        expect(inc.incremental).toBe(true);
        expect(inc.posts.map((p) => p.seq)).toEqual([2, 3]);
      }

      // Mismatched rosterKey forces full snapshot
      const mismatch = await readSwarmSnapshot(
        'sess-4',
        { swarmId: 'swarm-ro', sinceSeq: 2, rosterKey: 'stale-key' },
        { baseDir: tmpDir },
      );
      if (mismatch.state !== 'not_found' && !mismatch.unchanged) {
        expect(mismatch.incremental).toBe(false);
        expect(mismatch.posts.map((p) => p.seq)).toEqual([1, 2, 3]);
      }
    }

    // Verify cursors were NEVER mutated by any snapshot read.
    const after = await store.readRoster();
    expect(after.members[SWARM_COORDINATOR_NAME]?.lastReadSeq).toBe(1);
    expect(after.members[SWARM_COORDINATOR_NAME]?.lastNudgedSeq).toBe(3);
    expect(after.members[SWARM_COORDINATOR_NAME]?.waitSince).toBeUndefined();

    // Missing session returns not_found
    const missing = await readSwarmSnapshot(
      'nonexistent-session',
      {},
      { baseDir: tmpDir },
    );
    expect(missing).toEqual({
      state: 'not_found',
      unchanged: false,
      swarm: null,
    });
  });

  it('invalidates the snapshot etag when only read cursors move', async () => {
    const store = await SwarmStore.create({
      sessionId: 'sess-etag',
      swarmId: 'swarm-etag',
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });
    await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'post 1' });

    const before = await readSwarmSnapshot(
      'sess-etag',
      {},
      { baseDir: tmpDir },
    );
    expect(before.state).toBe('persisted');
    expect(before.unchanged).toBe(false);
    // Guard is for narrowing only; both branches are already asserted above.
    if (before.state === 'not_found' || before.unchanged) return;
    const etag = before.etag;

    // markRead/markNudged persist with `bumpRevision: false`, so the digest is
    // the only thing that can tell a cached client the cursors moved.
    await store.markRead(SWARM_COORDINATOR_NAME, 1);
    const afterRead = await readSwarmSnapshot(
      'sess-etag',
      { swarmId: 'swarm-etag', etag },
      { baseDir: tmpDir },
    );
    expect(afterRead.unchanged).toBe(false);

    await store.markNudged(SWARM_COORDINATOR_NAME, 1);
    const afterNudge = await readSwarmSnapshot(
      'sess-etag',
      { swarmId: 'swarm-etag', etag },
      { baseDir: tmpDir },
    );
    expect(afterNudge.unchanged).toBe(false);
  });

  it('performs atomic partial plan upserts keeping submissionState and verificationState independent', async () => {
    const store = await SwarmStore.create({
      sessionId: 'sess-5',
      swarmId: 'swarm-plan',
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });

    await store.updatePlan({
      goal: 'Ship Swarm Phase 1',
      threads: [{ id: 't1', title: 'Core', workItemIds: ['w1', 'w2', 'w1'] }],
      upsertWorkItems: [
        {
          id: 'w1',
          title: 'Implement store',
          owners: ['core-runtime'],
          status: 'running',
          submissionState: 'submitted',
        },
        {
          id: 'w2',
          title: 'Implement wake engine',
          owners: ['core-runtime'],
          status: 'queued',
        },
      ],
    });

    const plan1 = await store.readPlan();
    expect(plan1?.threads[0]?.workItemIds).toEqual(['w1', 'w2']);
    expect(plan1?.workItems['w1']?.submissionState).toBe('submitted');
    // Must NEVER infer verificationState from submissionState.
    expect(plan1?.workItems['w1']?.verificationState).toBeUndefined();

    await store.updatePlan({
      upsertWorkItems: [
        {
          id: 'w1',
          title: 'Implement store',
          owners: ['core-runtime'],
          status: 'done',
          verificationState: 'passed',
        },
      ],
      removeWorkItemIds: ['w2'],
    });

    const plan2 = await store.readPlan();
    expect(plan2?.workItems['w1']?.submissionState).toBe('submitted');
    expect(plan2?.workItems['w1']?.verificationState).toBe('passed');
    expect(plan2?.workItems['w2']).toBeUndefined();
    expect(plan2?.threads[0]?.workItemIds).toEqual(['w1']);
  });

  it('recovers persisted worker transcript history and warns clearly when missing', async () => {
    const missing = await readSwarmTranscriptHistory(
      path.join(tmpDir, 'missing.jsonl'),
    );
    expect(missing.found).toBe(false);
    expect(missing.history).toEqual([]);
    expect(missing.warning).toContain('not found');

    const transcriptPath = path.join(tmpDir, 'worker-1.jsonl');
    const lines = [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'sess-1',
        timestamp: new Date().toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Investigate bug' }] },
      }),
      JSON.stringify({
        uuid: 'u2',
        parentUuid: 'u1',
        sessionId: 'sess-1',
        timestamp: new Date().toISOString(),
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Checking files now' }] },
      }),
      '{"truncated": true',
    ].join('\n');
    await fs.writeFile(transcriptPath, lines, 'utf8');

    const recovered = await readSwarmTranscriptHistory(transcriptPath);
    expect(recovered.found).toBe(true);
    expect(recovered.history).toHaveLength(2);
    expect(recovered.history[0]?.role).toBe('user');
    expect(recovered.history[1]?.role).toBe('model');
    expect(recovered.warning).toContain('truncated trailing line');

    // Also verify listSessionSwarms & hasPersistedSwarm
    await SwarmStore.create({
      sessionId: 'sess-list',
      swarmId: 's1',
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });
    expect(await hasPersistedSwarm('sess-list', tmpDir)).toBe(true);
    expect((await listSessionSwarms('sess-list', tmpDir)).length).toBe(1);
  });
});
