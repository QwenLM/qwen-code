/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isManagedSessionFile,
  parseJsonLineTolerant,
  readLegacySession,
} from './legacy-reader.js';

describe('legacy-reader', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-legacy-reader-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('recovers concatenated }{ JSON objects and skips malformed tail fragments', () => {
    const line =
      '{"uuid":"1","type":"user"}{"uuid":"2","type":"assistant"}{"uuid":"broken';
    const objs = parseJsonLineTolerant(line);
    expect(objs).toHaveLength(2);
    expect(objs[0]['uuid']).toBe('1');
    expect(objs[1]['uuid']).toBe('2');
  });

  it('detects and skips managed session journal files', () => {
    const filePath = path.join(tmpDir, 'managed.jsonl');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'managed',
        type: 'system',
        subtype: 'managed_session_header_v1',
      }) + '\n',
      'utf8',
    );
    expect(isManagedSessionFile(filePath)).toBe(true);
    expect(readLegacySession(filePath, { sessionId: 'managed' })).toBeNull();
  });

  it('aggregates fragmented UUID lines and drops abandoned /rewind branches', () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const filePath = path.join(tmpDir, `${sessionId}.jsonl`);
    const records = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        type: 'user',
        cwd: '/Users/dev/app',
        timestamp: '2026-11-30T10:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      },
      // Fragmented assistant message split across 2 lines
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId,
        type: 'assistant',
        timestamp: '2026-11-30T10:00:01.000Z',
        message: { role: 'model', parts: [{ thought: true, text: 'think' }] },
      },
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId,
        type: 'assistant',
        timestamp: '2026-11-30T10:00:02.000Z',
        message: { role: 'model', parts: [{ text: 'hi there' }] },
      },
      // Abandoned branch (u2 -> a2)
      {
        uuid: 'u2',
        parentUuid: 'a1',
        sessionId,
        type: 'user',
        timestamp: '2026-11-30T10:00:03.000Z',
        message: { role: 'user', parts: [{ text: 'wrong direction' }] },
      },
      {
        uuid: 'a2',
        parentUuid: 'u2',
        sessionId,
        type: 'assistant',
        timestamp: '2026-11-30T10:00:04.000Z',
        message: { role: 'model', parts: [{ text: 'wrong reply' }] },
      },
      // Rewind back to a1, then new turn u3
      {
        uuid: 'rw1',
        parentUuid: 'a1',
        sessionId,
        type: 'system',
        subtype: 'rewind',
        timestamp: '2026-11-30T10:00:05.000Z',
      },
      {
        uuid: 'u3',
        parentUuid: 'rw1',
        sessionId,
        type: 'user',
        timestamp: '2026-11-30T10:00:06.000Z',
        message: { role: 'user', parts: [{ text: 'right direction' }] },
      },
    ];
    fs.writeFileSync(
      filePath,
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
    // Title sidecar fallback
    fs.writeFileSync(
      path.join(tmpDir, `${sessionId}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'Sidecar Title',
        source: 'auto',
      }),
      'utf8',
    );

    const parsed = readLegacySession(filePath, {
      sessionId,
      sidecarDir: tmpDir,
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.activeChain.map((r) => r.uuid)).toEqual([
      'u1',
      'a1',
      'rw1',
      'u3',
    ]);
    // Fragment parts merged
    expect(parsed!.activeChain[1].message?.parts).toHaveLength(2);
    expect(parsed!.endedAtRewind).toBe(false);
    expect(parsed!.title).toEqual({ text: 'Sidecar Title', source: 'auto' });
  });

  it('detects sessions that end directly on a rewind record', () => {
    const sessionId = '22222222-2222-2222-2222-222222222222';
    const filePath = path.join(tmpDir, `${sessionId}.jsonl`);
    const records = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        type: 'user',
        timestamp: '2026-11-30T10:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      },
      {
        uuid: 'rw1',
        parentUuid: null,
        sessionId,
        type: 'system',
        subtype: 'rewind',
        timestamp: '2026-11-30T10:00:05.000Z',
      },
    ];
    fs.writeFileSync(
      filePath,
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    const parsed = readLegacySession(filePath, { sessionId });
    expect(parsed).not.toBeNull();
    expect(parsed!.endedAtRewind).toBe(true);
    expect(parsed!.activeChain.map((r) => r.uuid)).toEqual(['rw1']);
  });
});
