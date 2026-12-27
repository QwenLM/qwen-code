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
  resetSessionTranscriptAutoCompactForTest,
  setSessionTranscriptMaxIndexBytesForTest,
} from './session-transcript-compactor.js';
import {
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  SessionTranscriptTooLargeError,
} from './session-transcript-reader.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const CAP = 64 * 1024;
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

  async function writeOversizedTranscript(): Promise<{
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
      padding: 'x'.repeat(CAP),
    };
    const records: ChatRecord[] = [
      record('u1', null, 'prompt'),
      snapshotRecord('a1', 'u1', { snapshot }),
      record('u2', 'a1', 'answer'),
    ];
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

  it('readRestoreProjection rejects an over-cap transcript without rewriting it', async () => {
    const { reader, filePath, before, beforeStat } =
      await writeOversizedTranscript();
    await expect(
      reader.readRestoreProjection(SESSION_ID, NONE),
    ).rejects.toBeInstanceOf(SessionTranscriptTooLargeError);
    await expectUnchanged(filePath, before, beforeStat);
  });

  it('readLiveRestoreProjection rejects an over-cap transcript without rewriting it', async () => {
    const { reader, filePath, before, beforeStat } =
      await writeOversizedTranscript();
    await expect(
      reader.readLiveRestoreProjection(SESSION_ID, NONE),
    ).rejects.toBeInstanceOf(SessionTranscriptTooLargeError);
    await expectUnchanged(filePath, before, beforeStat);
  });
});
