/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  inspectSessionTranscriptCompaction,
  resetSessionTranscriptAutoCompactForTest,
  setSessionTranscriptMaxIndexBytesForTest,
} from './session-transcript-compactor.js';
import {
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  SessionTranscriptPageTooLargeError,
} from './session-transcript-reader.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const CAP = 8 * 1024;
const NONE = { replay: { kind: 'none' } } as const;

describe('restore reads never auto-compact', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-restore-no-heal-'),
    );
    workspaceDir = path.join(runtimeDir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    Storage.setRuntimeBaseDir(runtimeDir, workspaceDir);
    setSessionTranscriptMaxIndexBytesForTest(CAP);
  });

  afterEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    resetSessionTranscriptAutoCompactForTest();
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  function record(
    uuid: string,
    parentUuid: string | null,
    text: string,
  ): ChatRecord {
    return {
      uuid,
      parentUuid,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      provenance: 'real_user',
      cwd: workspaceDir,
      version: '1.0.0',
      message: {
        role: 'user',
        parts: [{ text }],
      },
    };
  }

  function snapshotRecord(
    uuid: string,
    parentUuid: string | null,
    systemPayload: unknown,
  ): ChatRecord {
    return {
      ...record(uuid, parentUuid, ''),
      type: 'system',
      provenance: 'system',
      subtype: 'attribution_snapshot',
      message: undefined,
      systemPayload,
    } as ChatRecord;
  }

  async function writeOversizedTranscript(paddingSizes: number[]): Promise<{
    reader: SessionTranscriptReader;
    filePath: string;
    before: Buffer;
    beforeStat: Awaited<ReturnType<typeof fs.stat>>;
  }> {
    const reader = new SessionTranscriptReader(workspaceDir);
    const filePath = reader.getSessionFilePath(SESSION_ID);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const snapshot = {
      type: 'attribution-snapshot',
      version: 1,
      surface: 'cli',
      fileStates: {},
      promptCount: 1,
      promptCountAtLastCommit: 0,
    };
    const records = [record('u1', null, 'prompt')];
    let parent = 'u1';
    for (const [i, size] of paddingSizes.entries()) {
      const uuid = `a${i + 1}`;
      records.push(
        snapshotRecord(uuid, parent, {
          snapshot: { ...snapshot, padding: 'x'.repeat(size) },
        }),
      );
      parent = uuid;
    }
    records.push(record('u2', parent, 'recent prompt'));
    const before = Buffer.from(
      `${records.map((item) => JSON.stringify(item)).join('\n')}\n`,
      'utf8',
    );
    await fs.writeFile(filePath, before);
    const beforeStat = await fs.stat(filePath);
    expect(beforeStat.size).toBeGreaterThan(CAP);
    return { reader, filePath, before, beforeStat };
  }

  async function expectUnchanged(
    filePath: string,
    before: Buffer,
    beforeStat: Awaited<ReturnType<typeof fs.stat>>,
  ): Promise<void> {
    const after = await fs.stat(filePath);
    expect(after.size).toBe(beforeStat.size);
    expect(after.ino).toBe(beforeStat.ino);
    expect(await fs.readFile(filePath)).toEqual(before);
    await expect(
      fs.access(`${filePath.slice(0, -'.jsonl'.length)}.attribution.json`),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  }

  describe.each([
    'readRestoreProjection',
    'readLiveRestoreProjection',
  ] as const)('%s', (restore) => {
    it('returns recent history without compacting an eligible transcript', async () => {
      const { reader, filePath, before, beforeStat } =
        await writeOversizedTranscript([CAP / 2, CAP / 2]);
      const plan = await inspectSessionTranscriptCompaction(filePath);
      expect(plan.canCompact).toBe(true);
      expect(plan.estimatedAfterBytes).toBeLessThan(CAP);

      const restored = await reader[restore](SESSION_ID, {
        replay: { kind: 'recent', limit: 10, hideInheritedHistory: false },
      });
      expect(restored?.replay?.records.map((item) => item.uuid)).toEqual([
        'a2',
        'u2',
      ]);
      expect(restored?.replay?.gaps).toEqual([
        {
          childUuid: 'a2',
          missingParentUuid: 'a1',
          reason: 'transcript_window',
        },
      ]);
      await expectUnchanged(filePath, before, beforeStat);
    });

    it('rejects an oversized line without rewriting the transcript', async () => {
      const { reader, filePath, before, beforeStat } =
        await writeOversizedTranscript([CAP]);
      await expect(reader[restore](SESSION_ID, NONE)).rejects.toBeInstanceOf(
        SessionTranscriptPageTooLargeError,
      );
      await expectUnchanged(filePath, before, beforeStat);
    });
  });
});
