/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { MANAGED_MESSAGE_INLINE_BYTES } from './managed-message-chunks.js';
import { openManagedSession } from './managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';

const sessionId = '550e8400-e29b-41d4-a716-446655440099';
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
    path.join(os.tmpdir(), 'qwen-managed-proj-perf-'),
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

describe('ManagedSessionMessageProjection.projectTurnRecords', () => {
  it('matches project() and projectModelRecords() with compactions and chunked bodies while decoding once', async () => {
    const harness = await createSinkHarness();
    try {
      const r1 = chatRecord(
        '11111111-1111-4111-8111-111111111111',
        null,
        'user',
        'hello',
        harness.projectRoot,
      );
      const r2 = chatRecord(
        '22222222-2222-4222-8222-222222222222',
        r1.uuid,
        'assistant',
        'x'.repeat(MANAGED_MESSAGE_INLINE_BYTES + 1024),
        harness.projectRoot,
      );
      const compression: ChatRecord = {
        uuid: '33333333-3333-4333-8333-333333333333',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-19T00:00:01.000Z',
        type: 'system',
        subtype: 'chat_compression',
        cwd: harness.projectRoot,
        version: 'test',
        systemPayload: {
          info: {
            originalTokenCount: 500,
            newTokenCount: 120,
            compressionStatus: 1,
          },
          compressedHistory: [
            { role: 'user', parts: [{ text: 'summary' }] },
            { role: 'model', parts: [{ text: 'ack' }] },
          ],
        },
      };
      const r3 = chatRecord(
        '44444444-4444-4444-8444-444444444444',
        r2.uuid,
        'user',
        'follow-up',
        harness.projectRoot,
      );

      await harness.sink.write(r1);
      await harness.sink.write(r2);
      const beforeCompression = harness.authority.committedSequence;
      await harness.sink.write(compression);
      await harness.sink.write(r3);

      const expectedRecords = await harness.sink.project();
      const expectedModelRecords = await harness.sink.projectModelRecords();
      expect(expectedRecords).toHaveLength(3);
      expect(expectedModelRecords).toHaveLength(4);

      const committedSequence = harness.authority.committedSequence;
      const preSlicedEvents = harness.authority.eventsInSequenceRange(
        1,
        committedSequence,
      );
      const rangeSpy = vi.spyOn(harness.authority, 'eventsInSequenceRange');
      const parseSpy = vi.spyOn(JSON, 'parse');

      const dual = await harness.sink.projectTurnRecords(
        committedSequence,
        preSlicedEvents,
      );

      expect(dual.records).toEqual(expectedRecords);
      expect(dual.modelRecords).toEqual(expectedModelRecords);
      // Passing pre-sliced events avoids a redundant full-journal scan.
      expect(rangeSpy).not.toHaveBeenCalled();
      // Exactly 4 records exist (3 messages + 1 compaction), decoded once each
      // instead of decoding the 3 messages twice (3 + 4 = 7).
      expect(parseSpy).toHaveBeenCalledTimes(4);

      // Cutoff sequence respects throughSequence on both views.
      const cut = await harness.sink.projectTurnRecords(beforeCompression);
      expect(cut.records).toEqual([r1, r2]);
      expect(cut.modelRecords).toEqual([r1, r2]);
    } finally {
      await harness.close();
    }
  });
});
