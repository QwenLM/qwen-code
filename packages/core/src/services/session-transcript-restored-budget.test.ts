/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { slimToolResultDisplay } from '../utils/tool-result-display-envelope.js';
import {
  resetNativeTranscriptSelectForTest,
  setNativeTranscriptSelectModeHookForTest,
  type NativeTranscriptSelectModeEvent,
} from './session-transcript-native-select.js';
import {
  encodeSessionTranscriptCursor,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  setSessionTranscriptExpandedPageBytesForTest,
} from './session-transcript-reader.js';

const sessionId = '33333333-3333-4333-8333-333333333333';
const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

function toolRecord(
  seq: number,
  parentUuid: string | null,
  cwd: string,
): Record<string, unknown> {
  return {
    uuid: `t${seq}`,
    parentUuid,
    sessionId,
    timestamp: new Date(BASE_MS + seq * 1000).toISOString(),
    type: 'tool_result',
    provenance: 'tool_result',
    cwd,
    version: '1.0.0',
    message: { role: 'user', parts: [{ text: `model output ${seq}` }] },
    toolCallResult: slimToolResultDisplay({
      callId: `call-${seq}`,
      status: 'success' as const,
      resultDisplay: `display-${seq}-` + 'x'.repeat(9000),
    }),
  };
}

function serializedBytes(
  records: ReadonlyArray<{ toolCallResult?: unknown }>,
): number {
  return records.reduce(
    (total, record) =>
      total + Buffer.byteLength(JSON.stringify(record), 'utf8'),
    0,
  );
}

describe('restored-byte transcript page budget', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let reader: SessionTranscriptReader;
  let displays: Map<string, string>;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'restored-budget-'));
    workspaceDir = path.join(tmpRoot, 'ws');
    runtimeDir = path.join(tmpRoot, 'rt');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    Storage.setRuntimeBaseDir(runtimeDir);
    reader = new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: false,
    });
    displays = new Map();
    const records: Array<Record<string, unknown>> = [
      {
        uuid: 'u0',
        parentUuid: null,
        sessionId,
        timestamp: new Date(BASE_MS).toISOString(),
        type: 'user',
        provenance: 'real_user',
        cwd: workspaceDir,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'prompt' }] },
      },
    ];
    let parent: string | null = 'u0';
    for (let i = 1; i <= 5; i++) {
      displays.set(`t${i}`, `display-${i}-` + 'x'.repeat(9000));
      records.push(toolRecord(i, parent, workspaceDir));
      parent = `t${i}`;
    }
    const filePath = reader.getSessionFilePath(sessionId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    // Each restored record is ~9.3 KiB of JSON, while its on-disk envelope is
    // a few hundred bytes. Budget restored pages at 20 KiB so only two records
    // fit even though all five fit the compressed byte budget.
    setSessionTranscriptExpandedPageBytesForTest(20_000);
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetSessionTranscriptIndexCacheForTest();
    resetNativeTranscriptSelectForTest();
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('stops a backward page on restored bytes and advances without dead-ending', async () => {
    const page = await reader.readPage(sessionId, {
      direction: 'backward',
      limit: 250,
      maxBytes: 10_000,
      includeCurrentCursor: true,
    });
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(20_000);
    expect(page.records.map((record) => record.uuid)).toEqual(['t4', 't5']);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursorState?.position).toBe(4);

    const seen = new Set(page.records.map((record) => record.uuid));
    let cursorState = page.nextCursorState;
    while (cursorState) {
      const next = await reader.readPage(sessionId, {
        limit: 250,
        maxBytes: 10_000,
        cursor: encodeSessionTranscriptCursor(cursorState, workspaceDir),
      });
      expect(serializedBytes(next.records)).toBeLessThanOrEqual(20_000);
      for (const record of next.records) {
        const expected = displays.get(record.uuid);
        if (expected) {
          expect(record.toolCallResult?.resultDisplay).toBe(expected);
        }
        seen.add(record.uuid);
      }
      if (!next.hasMore) break;
      cursorState = next.nextCursorState;
    }
    expect([...seen].sort()).toEqual(['t1', 't2', 't3', 't4', 't5', 'u0']);
  });

  it('falls back from native page selection and still budgets restored bytes', async () => {
    resetSessionTranscriptIndexCacheForTest();
    vi.unstubAllEnvs();
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    const events: NativeTranscriptSelectModeEvent[] = [];
    setNativeTranscriptSelectModeHookForTest((event) => events.push(event));
    const page = await reader.readPage(sessionId, {
      direction: 'backward',
      limit: 250,
      maxBytes: 10_000,
    });
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(20_000);
    expect(page.records.map((record) => record.uuid)).toEqual(['t4', 't5']);
    expect(
      events.some(
        (event) =>
          event.op === 'page' &&
          event.mode === 'fallback' &&
          event.reason === 'restored_page_budget',
      ),
    ).toBe(true);
  });

  it('trims an anchored restored prefix without dropping records after the target', async () => {
    resetSessionTranscriptIndexCacheForTest();
    const timestamp = (seq: number) =>
      new Date(BASE_MS + seq * 1000).toISOString();
    const records = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: timestamp(0),
        type: 'user',
        provenance: 'real_user',
        cwd: workspaceDir,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'prompt' }] },
      },
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId,
        timestamp: timestamp(1),
        type: 'assistant',
        provenance: 'assistant_output',
        cwd: workspaceDir,
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'run_shell_command',
                id: 'call-1',
                args: {},
              },
            },
          ],
        },
        toolCallResult: slimToolResultDisplay({
          callId: 'call-prefix',
          status: 'success' as const,
          resultDisplay: 'prefix-'.repeat(4000),
        }),
      },
      {
        uuid: 'uc1',
        parentUuid: 'a1',
        sessionId,
        timestamp: timestamp(2),
        type: 'user',
        subtype: 'cron',
        provenance: 'real_user',
        cwd: workspaceDir,
        version: '1.0.0',
        systemPayload: { displayText: 'Scheduled review' },
        message: {
          role: 'user',
          parts: [{ text: 'model schedule payload' }],
        },
      },
      {
        uuid: 'r1',
        parentUuid: 'uc1',
        sessionId,
        timestamp: timestamp(3),
        type: 'tool_result',
        provenance: 'tool_result',
        cwd: workspaceDir,
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'run_shell_command',
                id: 'call-1',
                response: { output: 'ok' },
              },
            },
          ],
        },
        toolCallResult: slimToolResultDisplay({
          callId: 'call-1',
          status: 'success' as const,
          resultDisplay: 'result-'.repeat(1600),
        }),
      },
    ];
    await fs.writeFile(
      reader.getSessionFilePath(sessionId),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    setSessionTranscriptExpandedPageBytesForTest(100_000);

    const index = await reader.readTurnIndexPage(sessionId);
    const page = await reader.readPage(sessionId, {
      atRecordId: 'uc1',
      snapshot: index.snapshot,
      limit: 2,
      maxBytes: 10_000,
    });
    expect(page.records.map((record) => record.uuid)).toEqual(['uc1', 'r1']);
    expect(page.targetRecordId).toBe('uc1');
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(20_000);
    expect(page.hasOlder).toBe(true);
  });

  it('stops a forward page on restored bytes while returning the oldest prefix', async () => {
    const page = await reader.readPage(sessionId, {
      limit: 250,
      maxBytes: 10_000,
    });
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(20_000);
    expect(page.records.map((record) => record.uuid)).toEqual([
      'u0',
      't1',
      't2',
    ]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursorState?.position).toBe(3);

    const nextPage = await reader.readPage(sessionId, {
      limit: 250,
      maxBytes: 10_000,
      cursor: encodeSessionTranscriptCursor(
        page.nextCursorState!,
        workspaceDir,
      ),
    });
    expect(nextPage.records[0]?.uuid).toBe('t3');
  });
});
