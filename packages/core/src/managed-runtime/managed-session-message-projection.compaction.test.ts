/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { MANAGED_MESSAGE_INLINE_BYTES } from './managed-message-chunks.js';
import { openManagedSession } from './managed-session-assembly.js';
import {
  ManagedMessageBodyCache,
  ManagedSessionMessageProjection,
} from './managed-session-message-projection.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';

const sessionId = '550e8400-e29b-41d4-a716-446655440098';
const sessionKey = { tenantId: 't1', workspaceId: 'w1', sessionId };
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

async function createSinkHarness() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-proj-compaction-'),
  );
  temporaryDirectories.add(root);
  const projectRoot = path.join(root, 'project');
  const runtimeBaseDir = path.join(root, 'runtime');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  const transcriptPath = path.join(
    new Storage(projectRoot, runtimeBaseDir).getProjectDir(),
    'chats',
    `${sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });

  const store = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const managed = await openManagedSession({
    runtimeBaseDir,
    sessionId,
    transcriptPath,
    sessionKey,
    cwd: projectRoot,
    version: 'test',
    workerId: 'worker-1',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await store.publish(
        'managed-session-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await store.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}'),
      ),
      createdBy: 'daemon',
    },
  });
  return {
    authority: managed.authority,
    store: managed.resources,
    sink: managed.sink,
    actor: managed.activation,
    projectRoot,
    close: () => managed.close(),
  };
}

function chatRecord(
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant',
  text: string,
  cwd: string,
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId,
    timestamp: '2026-12-19T00:00:00.000Z',
    type,
    cwd,
    version: 'test',
    message: {
      role: type === 'user' ? 'user' : 'model',
      parts: [{ text }],
    },
  };
}

function compressionRecord(
  uuid: string,
  summaryText: string,
  cwd: string,
): ChatRecord {
  return {
    uuid,
    parentUuid: null,
    sessionId,
    timestamp: '2026-12-19T00:00:01.000Z',
    type: 'system',
    subtype: 'chat_compression',
    cwd,
    version: 'test',
    systemPayload: {
      info: {
        originalTokenCount: 500,
        newTokenCount: 120,
        compressionStatus: 1,
      },
      compressedHistory: [
        { role: 'user', parts: [{ text: summaryText }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ],
    },
  };
}

describe('ManagedSessionMessageProjection compaction-aware scanning', () => {
  it('skips pre-compaction message and earlier compaction body reads when fromLastCompaction is enabled', async () => {
    const harness = await createSinkHarness();
    try {
      const m1 = chatRecord(
        '11111111-1111-4111-8111-111111111111',
        null,
        'user',
        'old inline',
        harness.projectRoot,
      );
      const m2 = chatRecord(
        '22222222-2222-4222-8222-222222222222',
        m1.uuid,
        'assistant',
        'x'.repeat(MANAGED_MESSAGE_INLINE_BYTES + 2048),
        harness.projectRoot,
      );
      const c1 = compressionRecord(
        '33333333-3333-4333-8333-333333333333',
        'first summary',
        harness.projectRoot,
      );
      const m3 = chatRecord(
        '44444444-4444-4444-8444-444444444444',
        m2.uuid,
        'user',
        'middle turn',
        harness.projectRoot,
      );
      const c2 = compressionRecord(
        '55555555-5555-4555-8555-555555555555',
        'second summary',
        harness.projectRoot,
      );
      const m4 = chatRecord(
        '66666666-6666-4666-8666-666666666666',
        m3.uuid,
        'user',
        'latest user',
        harness.projectRoot,
      );
      const m5 = chatRecord(
        '77777777-7777-4777-8777-777777777777',
        m4.uuid,
        'assistant',
        'latest assistant',
        harness.projectRoot,
      );

      await harness.sink.write(m1);
      await harness.sink.write(m2);
      const beforeFirstCompaction = harness.authority.committedSequence;
      await harness.sink.write(c1);
      await harness.sink.write(m3);
      const betweenCompactions = harness.authority.committedSequence;
      await harness.sink.write(c2);
      await harness.sink.write(m4);
      await harness.sink.write(m5);

      const read = vi.fn((ref: ManagedSessionDurableRef) =>
        harness.store.read(ref),
      );
      const readMessageBodies = vi.fn(
        (refs: readonly ManagedSessionDurableRef[]) =>
          Promise.all(refs.map((ref) => harness.store.read(ref))),
      );
      const projection = new ManagedSessionMessageProjection(
        harness.authority,
        {
          publish: harness.store.publish.bind(harness.store),
          read,
          readMessageBodies,
        },
        new ManagedMessageBodyCache(1024 * 1024),
      );

      const hotRecords = await projection.projectModelRecords(undefined, {
        fromLastCompaction: true,
      });
      expect(hotRecords).toEqual([c2, m4, m5]);
      // Only c2 summary was read via `read` (m1, chunked m2, c1, m3 skipped).
      expect(read).toHaveBeenCalledTimes(1);
      expect(read.mock.calls[0]![0].kind).toBe('managed-compaction-summary');
      // Only post-c2 inline bodies m4 and m5 were fetched in the batch call.
      expect(readMessageBodies).toHaveBeenCalledTimes(1);
      expect(readMessageBodies.mock.calls[0]![0]).toHaveLength(2);

      // Default projectModelRecords without fromLastCompaction still returns all records.
      const fullRecords = await projection.projectModelRecords();
      expect(fullRecords).toEqual([m1, m2, c1, m3, c2, m4, m5]);

      // throughSequence between c1 and c2 anchors at c1 instead of c2.
      const readCut = vi.fn((ref: ManagedSessionDurableRef) =>
        harness.store.read(ref),
      );
      const cutProjection = new ManagedSessionMessageProjection(
        harness.authority,
        {
          publish: harness.store.publish.bind(harness.store),
          read: readCut,
        },
        new ManagedMessageBodyCache(1024 * 1024),
      );
      await expect(
        cutProjection.projectModelRecords(betweenCompactions, {
          fromLastCompaction: true,
        }),
      ).resolves.toEqual([c1, m3]);
      expect(readCut).toHaveBeenCalledTimes(2);

      // throughSequence before any compaction reads from sequence 1.
      readCut.mockClear();
      await expect(
        cutProjection.projectModelRecords(beforeFirstCompaction, {
          fromLastCompaction: true,
        }),
      ).resolves.toEqual([m1, m2]);
    } finally {
      await harness.close();
    }
  });

  it('projectModelHistory skips pre-compaction body reads while returning exact apiHistory', async () => {
    const harness = await createSinkHarness();
    try {
      const m1 = chatRecord(
        '11111111-1111-4111-8111-111111111112',
        null,
        'user',
        'old prompt',
        harness.projectRoot,
      );
      const m2 = chatRecord(
        '22222222-2222-4222-8222-222222222223',
        m1.uuid,
        'assistant',
        'old reply',
        harness.projectRoot,
      );
      const c1 = compressionRecord(
        '33333333-3333-4333-8333-333333333334',
        'compact summary',
        harness.projectRoot,
      );
      const m3 = chatRecord(
        '44444444-4444-4444-8444-444444444445',
        m2.uuid,
        'user',
        'after compaction',
        harness.projectRoot,
      );

      await harness.sink.write(m1);
      await harness.sink.write(m2);
      await harness.sink.write(c1);
      await harness.sink.write(m3);

      const readSpy = vi.spyOn(harness.store, 'read');
      const history = await harness.sink.projectModelHistory();
      expect(history.apiHistory).toMatchObject([
        { role: 'user', parts: [{ text: 'compact summary' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
        { role: 'user', parts: [{ text: 'after compaction' }] },
      ]);
      // Only c1 summary + m3 were read; m1 and m2 were skipped.
      expect(readSpy).toHaveBeenCalledTimes(2);
    } finally {
      await harness.close();
    }
  });

  it('falls back to a full scan without re-reading the summary when the predicate returns false', async () => {
    const harness = await createSinkHarness();
    try {
      const m1 = chatRecord(
        '11111111-1111-4111-8111-111111111113',
        null,
        'user',
        'before',
        harness.projectRoot,
      );
      const c1 = compressionRecord(
        '22222222-2222-4222-8222-222222222224',
        'summary',
        harness.projectRoot,
      );
      const m2 = chatRecord(
        '33333333-3333-4333-8333-333333333335',
        m1.uuid,
        'user',
        'after',
        harness.projectRoot,
      );

      await harness.sink.write(m1);
      await harness.sink.write(c1);
      await harness.sink.write(m2);

      const read = vi.fn((ref: ManagedSessionDurableRef) =>
        harness.store.read(ref),
      );
      const projection = new ManagedSessionMessageProjection(
        harness.authority,
        {
          publish: harness.store.publish.bind(harness.store),
          read,
        },
        new ManagedMessageBodyCache(1024 * 1024),
      );
      const predicate = vi.fn(
        (_summary: ChatRecord, _sequence: number) => false,
      );
      const parseSpy = vi.spyOn(JSON, 'parse');

      const result = await projection.projectTurnRecords(undefined, undefined, {
        fromLastCompaction: predicate,
      });
      expect(predicate).toHaveBeenCalledTimes(1);
      expect(predicate.mock.calls[0]?.[0]).toEqual(c1);
      expect(result.records).toEqual([m1, m2]);
      expect(result.modelRecords).toEqual([m1, c1, m2]);
      // Each of the 3 records is read and decoded exactly once even on fallback.
      expect(read).toHaveBeenCalledTimes(3);
      expect(parseSpy).toHaveBeenCalledTimes(3);
    } finally {
      await harness.close();
    }
  });

  it('preserves checkpoint predecessor validation across a skipped pre-compaction prefix', async () => {
    const harness = await createSinkHarness();
    try {
      const m1 = chatRecord(
        '11111111-1111-4111-8111-111111111114',
        null,
        'user',
        'pre-checkpoint',
        harness.projectRoot,
      );
      await harness.sink.write(m1);
      const state1 = Buffer.from('state-1');
      const firstCheckpoint = await harness.authority.commitCheckpoint(
        {
          operation: 'commitCheckpoint',
          commandId: 'ckpt-before',
          sessionKey,
          contentDigest: createHash('sha256').update(state1).digest('hex'),
        },
        { state: state1, boundary: null },
        { class: 'harness', activation: harness.actor },
      );
      const c1 = compressionRecord(
        '22222222-2222-4222-8222-222222222225',
        'summary',
        harness.projectRoot,
      );
      await harness.sink.write(c1);
      const state2 = Buffer.from('state-2');
      const secondCheckpoint = await harness.authority.commitCheckpoint(
        {
          operation: 'commitCheckpoint',
          commandId: 'ckpt-after',
          sessionKey,
          contentDigest: createHash('sha256').update(state2).digest('hex'),
        },
        {
          state: state2,
          boundary: null,
        },
        { class: 'harness', activation: harness.actor },
      );
      expect(secondCheckpoint.checkpoint.previousCheckpointId).toBe(
        firstCheckpoint.checkpoint.checkpointId,
      );
      const m2 = chatRecord(
        '33333333-3333-4333-8333-333333333336',
        m1.uuid,
        'user',
        'post-checkpoint',
        harness.projectRoot,
      );
      await harness.sink.write(m2);

      const read = vi.fn((ref: ManagedSessionDurableRef) =>
        harness.store.read(ref),
      );
      const projection = new ManagedSessionMessageProjection(
        harness.authority,
        {
          publish: harness.store.publish.bind(harness.store),
          read,
        },
        new ManagedMessageBodyCache(1024 * 1024),
      );

      await expect(
        projection.projectModelRecords(undefined, { fromLastCompaction: true }),
      ).resolves.toEqual([c1, m2]);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await harness.close();
    }
  });
});
