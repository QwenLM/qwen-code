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
import { SWARM_COORDINATOR_NAME, type SwarmMemberRecord } from './types.js';

const mkMember = (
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
  createdAt: Date.now(),
  ...o,
});

describe('SwarmStore', () => {
  let tmpDir: string;
  const createStore = (sessionId: string, swarmId: string, title?: string) =>
    SwarmStore.create({
      sessionId,
      swarmId,
      title,
      workspacePath: tmpDir,
      baseDir: tmpDir,
    });

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'swarm-store-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('allocates monotonic seqs concurrently, deduplicates by requestId, and recovers truncated board lines', async () => {
    const store = await createStore('sess-1', 'swarm-a', 'Concurrent Board');
    const results = await Promise.all(
      ['first', 'second', 'third'].map((text) =>
        store.appendPost({ agent: SWARM_COORDINATOR_NAME, text }),
      ),
    );
    expect(results.map((r) => r.message.seq).sort((a, b) => a - b)).toEqual([
      1, 2, 3,
    ]);

    const firstIdem = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'retry',
      requestId: 'req-42',
    });
    const dup = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'retry',
      requestId: 'req-42',
    });
    expect(firstIdem.deduplicated).toBe(false);
    expect(dup).toMatchObject({ deduplicated: true, message: { seq: 4 } });

    await fs.appendFile(
      store.getBoardPath(),
      '{"seq":5,"agent":"coord',
      'utf8',
    );
    await store.mutateRoster((r) => {
      r.head = 0;
    });
    const reopened = await SwarmStore.open('sess-1', 'swarm-a', tmpDir);
    expect((await reopened.readRoster()).head).toBe(4);
    expect(
      (
        await reopened.appendPost({
          agent: SWARM_COORDINATOR_NAME,
          text: 'msg 5',
        })
      ).message.seq,
    ).toBe(5);
  });

  it('parses @mentions (including trailing-hyphen names) and #seq refs with unknown/killed warnings', async () => {
    const store = await createStore('sess-3', 'swarm-mentions');
    await store.mutateRoster((r) => {
      r.members['worker-1'] = mkMember('worker-1', tmpDir);
      r.members['alpha-'] = mkMember('alpha-', tmpDir);
      r.members['old-worker'] = mkMember('old-worker', tmpDir, {
        state: 'killed',
        killedAt: Date.now(),
      });
    });
    await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text: 'Init' });
    const posted = await store.appendPost({
      agent: SWARM_COORDINATOR_NAME,
      text: 'Hey @worker-1 @alpha- @old-worker @ghost @all see #1 and #99',
    });
    expect(posted.message).toMatchObject({
      mentions: ['worker-1', 'alpha-'],
      all: true,
      refs: [1],
    });
    expect(posted.warnings).toHaveLength(2);
    expect(posted.warnings.some((w) => w.includes('@ghost'))).toBe(true);
    expect(posted.warnings.some((w) => w.includes('@old-worker'))).toBe(true);
  });

  it('keeps cursors monotonic, invalidates ETag on cursor changes, and never mutates cursors on snapshot reads', async () => {
    const store = await createStore('sess-4', 'swarm-ro', 'Read Only');
    for (const text of ['post 1', 'post 2', 'post 3']) {
      await store.appendPost({ agent: SWARM_COORDINATOR_NAME, text });
    }
    await store.markNudged(SWARM_COORDINATOR_NAME, 2);
    await store.markRead(SWARM_COORDINATOR_NAME, 1);
    await store.markRead(SWARM_COORDINATOR_NAME, 0);

    const full = await readSwarmSnapshot('sess-4', {}, { baseDir: tmpDir });
    expect(full).toMatchObject({ state: 'persisted', unchanged: false });
    if (full.state !== 'not_found' && !full.unchanged) {
      expect(full.posts.map((p) => p.seq)).toEqual([1, 2, 3]);
      expect(full.incremental).toBe(false);
      expect(full.plan).toBeNull();
      expect(
        (
          await readSwarmSnapshot(
            'sess-4',
            { swarmId: 'swarm-ro', etag: full.etag },
            { baseDir: tmpDir },
          )
        ).unchanged,
      ).toBe(true);

      const inc = await readSwarmSnapshot(
        'sess-4',
        { swarmId: 'swarm-ro', sinceSeq: 1, rosterKey: full.rosterKey },
        { baseDir: tmpDir },
      );
      if (inc.state !== 'not_found' && !inc.unchanged) {
        expect(inc.incremental).toBe(true);
        expect(inc.posts.map((p) => p.seq)).toEqual([2, 3]);
      }

      const mismatch = await readSwarmSnapshot(
        'sess-4',
        { swarmId: 'swarm-ro', sinceSeq: 2, rosterKey: 'stale-key' },
        { baseDir: tmpDir },
      );
      if (mismatch.state !== 'not_found' && !mismatch.unchanged) {
        expect(mismatch.incremental).toBe(false);
        expect(mismatch.posts.map((p) => p.seq)).toEqual([1, 2, 3]);
      }

      await store.markRead(SWARM_COORDINATOR_NAME, 2);
      const afterRead = await readSwarmSnapshot(
        'sess-4',
        { swarmId: 'swarm-ro', etag: full.etag },
        { baseDir: tmpDir },
      );
      expect(afterRead.unchanged).toBe(false);
      if (afterRead.state !== 'not_found' && !afterRead.unchanged) {
        await store.markNudged(SWARM_COORDINATOR_NAME, 3);
        const afterNudge = await readSwarmSnapshot(
          'sess-4',
          { swarmId: 'swarm-ro', etag: afterRead.etag },
          { baseDir: tmpDir },
        );
        expect(afterNudge.unchanged).toBe(false);
      }
    }

    const after = await store.readRoster();
    expect(after.members[SWARM_COORDINATOR_NAME]).toMatchObject({
      lastReadSeq: 2,
      lastNudgedSeq: 3,
    });
    expect(after.members[SWARM_COORDINATOR_NAME]?.waitSince).toBeUndefined();
    expect(
      await readSwarmSnapshot('nonexistent-session', {}, { baseDir: tmpDir }),
    ).toEqual({ state: 'not_found', unchanged: false, swarm: null });
  });

  it('performs partial plan upserts keeping submission/verification independent and recovers transcripts', async () => {
    const store = await createStore('sess-5', 'swarm-plan');
    await store.updatePlan({
      goal: 'Ship Swarm Phase 1',
      threads: [{ id: 't1', title: 'Core', workItemIds: ['w1', 'w2', 'w1'] }],
      upsertWorkItems: [
        {
          id: 'w1',
          title: 'Store',
          owners: ['core'],
          status: 'running',
          submissionState: 'submitted',
        },
        { id: 'w2', title: 'Wake', owners: ['core'], status: 'queued' },
      ],
    });
    const plan1 = await store.readPlan();
    expect(plan1?.threads[0]?.workItemIds).toEqual(['w1', 'w2']);
    expect(plan1?.workItems['w1']?.verificationState).toBeUndefined();

    await store.updatePlan({
      upsertWorkItems: [
        {
          id: 'w1',
          title: 'Store',
          owners: ['core'],
          status: 'done',
          verificationState: 'passed',
        },
      ],
      removeWorkItemIds: ['w2'],
    });
    const plan2 = await store.readPlan();
    expect(plan2?.workItems['w1']).toMatchObject({
      submissionState: 'submitted',
      verificationState: 'passed',
    });
    expect(plan2?.workItems['w2']).toBeUndefined();
    expect(plan2?.threads[0]?.workItemIds).toEqual(['w1']);

    const missing = await readSwarmTranscriptHistory(
      path.join(tmpDir, 'missing.jsonl'),
    );
    expect(missing).toMatchObject({ found: false, history: [] });
    expect(missing.warning).toContain('not found');

    const transcriptPath = path.join(tmpDir, 'worker-1.jsonl');
    const ts = new Date().toISOString();
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: 'sess-5',
          timestamp: ts,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Investigate' }] },
        }),
        JSON.stringify({
          uuid: 'u2',
          parentUuid: 'u1',
          sessionId: 'sess-5',
          timestamp: ts,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'Checking' }] },
        }),
        '{"truncated": true',
      ].join('\n'),
      'utf8',
    );
    const recovered = await readSwarmTranscriptHistory(transcriptPath);
    expect(recovered.found).toBe(true);
    expect(recovered.history.map((h) => h.role)).toEqual(['user', 'model']);
    expect(recovered.warning).toContain('truncated trailing line');
    expect(await hasPersistedSwarm('sess-5', tmpDir)).toBe(true);
    expect(await listSessionSwarms('sess-5', tmpDir)).toHaveLength(1);
  });
});
