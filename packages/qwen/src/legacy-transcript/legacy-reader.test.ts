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

  it('restores Plan from a user message when no mode was recorded separately', () => {
    const sessionId = 'plan';
    const filePath = path.join(tmpDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        uuid: 'user',
        parentUuid: null,
        sessionId,
        type: 'user',
        executionContext: { approvalMode: 'plan' },
        message: { role: 'user', parts: [{ text: 'Plan the change' }] },
      }) + '\n',
    );

    expect(readLegacySession(filePath, { sessionId })?.approvalMode).toEqual({
      mode: 'plan',
    });

    fs.appendFileSync(
      filePath,
      JSON.stringify({
        uuid: 'mode',
        parentUuid: 'user',
        sessionId,
        type: 'system',
        subtype: 'session_approval_mode',
        systemPayload: { mode: 'default' },
      }) + '\n',
    );
    expect(readLegacySession(filePath, { sessionId })?.approvalMode).toEqual({
      mode: 'default',
    });
  });

  it('skips managed session journals but reads IDE/ACP legacy session_execution_engine records (R1-3)', () => {
    const managedPath = path.join(tmpDir, 'managed.jsonl');
    fs.writeFileSync(
      managedPath,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'managed',
        type: 'system',
        subtype: 'managed_session_header_v1',
      }) + '\n',
      'utf8',
    );
    expect(isManagedSessionFile(managedPath)).toBe(true);
    expect(readLegacySession(managedPath, { sessionId: 'managed' })).toBeNull();

    const managedEnginePath = path.join(tmpDir, 'managed-engine.jsonl');
    fs.writeFileSync(
      managedEnginePath,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'managed-engine',
        type: 'system',
        subtype: 'session_execution_engine',
        systemPayload: { version: 1, engine: 'managed' },
      }) + '\n',
      'utf8',
    );
    expect(isManagedSessionFile(managedEnginePath)).toBe(true);
    expect(
      readLegacySession(managedEnginePath, { sessionId: 'managed-engine' }),
    ).toBeNull();

    // IDE/ACP host writes `engine: 'legacy'` — MUST NOT be skipped!
    const ideLegacyPath = path.join(tmpDir, 'ide-legacy.jsonl');
    fs.writeFileSync(
      ideLegacyPath,
      [
        {
          uuid: 'eng1',
          parentUuid: null,
          sessionId: 'ide-legacy',
          type: 'system',
          subtype: 'session_execution_engine',
          systemPayload: { version: 1, engine: 'legacy' },
        },
        {
          uuid: 'u1',
          parentUuid: 'eng1',
          sessionId: 'ide-legacy',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'from IDE' }] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    );
    expect(isManagedSessionFile(ideLegacyPath)).toBe(false);
    const parsed = readLegacySession(ideLegacyPath, {
      sessionId: 'ide-legacy',
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.activeChain.map((r) => r.uuid)).toEqual(['eng1', 'u1']);
  });

  it('accumulates multiple file_history_snapshot records in order by promptId (R1-4)', () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const filePath = path.join(tmpDir, `${sessionId}.jsonl`);
    const records = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        promptId: 'p1',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'turn 1' }] },
      },
      {
        uuid: 'fh1',
        parentUuid: 'u1',
        sessionId,
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: {
          snapshots: [
            {
              promptId: 'p1',
              timestamp: '2026-11-30T10:00:00Z',
              trackedFileBackups: {
                'a.ts': {
                  backupFileName: 'hash1@v1',
                  version: 1,
                  backupTime: '2026-11-30T10:00:00Z',
                },
              },
            },
          ],
        },
      },
      {
        uuid: 'u2',
        parentUuid: 'fh1',
        sessionId,
        promptId: 'p2',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'turn 2' }] },
      },
      {
        uuid: 'fh2',
        parentUuid: 'u2',
        sessionId,
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: {
          snapshots: [
            {
              promptId: 'p2',
              timestamp: '2026-11-30T10:01:00Z',
              trackedFileBackups: {
                'b.ts': {
                  backupFileName: 'hash2@v1',
                  version: 1,
                  backupTime: '2026-11-30T10:01:00Z',
                },
              },
            },
          ],
        },
      },
    ];
    fs.writeFileSync(
      filePath,
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    const parsed = readLegacySession(filePath, { sessionId });
    expect(parsed).not.toBeNull();
    expect(parsed!.fileHistorySnapshots.map((s) => s.promptId)).toEqual([
      'p1',
      'p2',
    ]);
  });

  it('aggregates fragmented UUID lines, drops abandoned /rewind branches, and maps prompt sidecar source to auto (R1-21)', () => {
    const sessionId = '11111111-1111-1111-1111-111111111112';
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
      {
        uuid: 'u2',
        parentUuid: 'a1',
        sessionId,
        type: 'user',
        timestamp: '2026-11-30T10:00:03.000Z',
        message: { role: 'user', parts: [{ text: 'wrong direction' }] },
      },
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
    // Title sidecar with source: 'prompt' must NOT become 'manual'
    fs.writeFileSync(
      path.join(tmpDir, `${sessionId}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'please fix the parser bug',
        source: 'prompt',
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
    expect(parsed!.activeChain[1].message?.parts).toHaveLength(2);
    expect(parsed!.endedAtRewind).toBe(false);
    expect(parsed!.title).toEqual({
      text: 'please fix the parser bug',
      source: 'auto',
    });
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

  it('does not falsely classify normal sessions mentioning managed marker strings in prompts or tool args', () => {
    const sessionId = '33333333-3333-3333-3333-333333333333';
    const filePath = path.join(tmpDir, `${sessionId}.jsonl`);
    const records = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        type: 'user',
        timestamp: '2026-11-30T10:00:00.000Z',
        message: {
          role: 'user',
          parts: [
            {
              text: 'Please grep for "managed_session_header_v1" and "managed_session_event_v1" in src/',
            },
          ],
        },
      },
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId,
        type: 'assistant',
        timestamp: '2026-11-30T10:00:01.000Z',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call_grep',
                name: 'grep_search',
                args: { pattern: '"managed_session_header_v1"' },
              },
            },
          ],
        },
      },
    ];
    fs.writeFileSync(
      filePath,
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    expect(isManagedSessionFile(filePath)).toBe(false);
    const parsed = readLegacySession(filePath, { sessionId });
    expect(parsed).not.toBeNull();
    expect(parsed!.activeChain.map((r) => r.uuid)).toEqual(['u1', 'a1']);
  });
});
