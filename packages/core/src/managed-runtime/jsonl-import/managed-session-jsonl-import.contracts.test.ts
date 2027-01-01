/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isTurnResultRecordPayload,
  TURN_RESULT_ERROR_MESSAGE_MAX_CHARS,
  TURN_RESULT_IDENTIFIER_MAX_CHARS,
} from '../../services/chatRecordingService.js';
import {
  createBufferJsonlSource,
  createFileJsonlSource,
  planManagedSessionJsonlImport,
  type ImportedHotJournalRecord,
  type ImportedPublicBatch,
  type ManagedSessionJsonlImportPlan,
} from './managed-session-jsonl-import.js';

const TARGET_SESSION_ID = 'sess_target_contracts_01';
const tempDirs = new Set<string>();

afterEach(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

function rawRec(
  overrides: Record<string, unknown> & {
    uuid: string;
    parentUuid: string | null;
    type: string;
  },
): Record<string, unknown> {
  return {
    sessionId: 'src_contracts_sess',
    timestamp: '2026-12-20T00:00:00.000Z',
    cwd: '/src/workspace',
    version: '0.12.0',
    ...overrides,
  };
}

function userRec(
  uuid: string,
  parentUuid: string | null,
  text: string,
): Record<string, unknown> {
  return rawRec({
    uuid,
    parentUuid,
    type: 'user',
    message: { role: 'user', parts: [{ text }] },
  });
}

function assistantRec(
  uuid: string,
  parentUuid: string | null,
  text: string,
): Record<string, unknown> {
  return rawRec({
    uuid,
    parentUuid,
    type: 'assistant',
    message: { role: 'model', parts: [{ text }] },
  });
}

function toJsonl(records: ReadonlyArray<Record<string, unknown>>): string {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

async function collectPublicBatches(
  plan: ManagedSessionJsonlImportPlan,
): Promise<ImportedPublicBatch[]> {
  const out: ImportedPublicBatch[] = [];
  for await (const batch of plan.streamPublicBatches()) out.push(batch);
  return out;
}

async function collectHotRecords(
  plan: ManagedSessionJsonlImportPlan,
): Promise<ImportedHotJournalRecord[]> {
  const out: ImportedHotJournalRecord[] = [];
  for await (const entry of plan.streamHotJournalRecords()) out.push(entry);
  return out;
}

describe('managed-session-jsonl-import record contracts', () => {
  it('validates error/cancelled turn_result payloads with bounded error and stopReason fields', async () => {
    const statusJsonl = toJsonl([
      userRec('u-err', null, 'Run failing turn'),
      assistantRec('a-err', 'u-err', 'Failed halfway'),
      rawRec({
        uuid: 'tr-err',
        parentUuid: 'a-err',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'src-p1',
          state: 'error',
          stopReason: 's'.repeat(TURN_RESULT_IDENTIFIER_MAX_CHARS + 50),
          error: {
            message: 'm'.repeat(TURN_RESULT_ERROR_MESSAGE_MAX_CHARS + 100),
            code: 'E_STREAM',
          },
          startedAt: 1000,
          endedAt: 2000,
        },
      }),
      userRec('u-can', 'tr-err', 'Run cancelled turn'),
      assistantRec('a-can', 'u-can', 'Stopping'),
      rawRec({
        uuid: 'tr-can',
        parentUuid: 'a-can',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'src-p2',
          state: 'cancelled',
          cancelReason: 'user',
          endedAt: 3000,
        },
      }),
      userRec('u-err-empty', 'tr-can', 'Error without error object'),
      rawRec({
        uuid: 'tr-err-empty',
        parentUuid: 'u-err-empty',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: { promptId: 'src-p3', state: 'error', endedAt: 4000 },
      }),
    ]);

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(statusJsonl),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const batches = await collectPublicBatches(plan);
      expect(batches[0]!.turns.map((t) => t.status)).toEqual([
        'FAILED',
        'CANCELLED',
        'FAILED',
      ]);
      const hot = await collectHotRecords(plan);
      const hotTurnResults = hot
        .map((e) => e.record)
        .filter((r) => r.type === 'system' && r.subtype === 'turn_result');
      expect(hotTurnResults).toHaveLength(3);
      for (const rec of hotTurnResults) {
        expect(isTurnResultRecordPayload(rec.systemPayload)).toBe(true);
      }
      const errPayload = hotTurnResults[0]!.systemPayload;
      if (!isTurnResultRecordPayload(errPayload)) {
        throw new Error('Expected valid error turn_result payload');
      }
      expect(errPayload.stopReason?.length).toBe(
        TURN_RESULT_IDENTIFIER_MAX_CHARS,
      );
      expect(errPayload.error).toMatchObject({
        code: 'E_STREAM',
        messageTruncated: true,
      });
      const cancelPayload = hotTurnResults[1]!.systemPayload;
      if (!isTurnResultRecordPayload(cancelPayload)) {
        throw new Error('Expected valid cancelled turn_result payload');
      }
      expect(cancelPayload.cancelReason).toBeUndefined();
      const fallbackErrPayload = hotTurnResults[2]!.systemPayload;
      if (!isTurnResultRecordPayload(fallbackErrPayload)) {
        throw new Error('Expected valid fallback error turn_result payload');
      }
      expect(fallbackErrPayload.error).toEqual({
        message: 'Imported turn failed.',
      });
    } finally {
      await plan.close();
    }
  });

  it('skips malformed message and message.parts records in Pass 1 and rejects empty transcripts', async () => {
    const mixedMalformedJsonl = toJsonl([
      rawRec({
        uuid: 'u-bad-parts',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: 'not-an-array' },
      }),
      rawRec({
        uuid: 'u-bad-msg',
        parentUuid: 'u-bad-parts',
        type: 'user',
        message: 'not-an-object',
      }),
      userRec('u-ok', 'u-bad-msg', 'Valid prompt'),
      assistantRec('a-ok', 'u-ok', 'Valid reply'),
    ]);
    const mixedPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(mixedMalformedJsonl),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const batches = await collectPublicBatches(mixedPlan);
      expect(batches[0]!.messages.map((m) => m.parts[0]?.text)).toEqual([
        'Valid prompt',
        'Valid reply',
      ]);
      const report = mixedPlan.buildReport();
      expect(report.skippedMalformedLines).toBe(2);
      expect(report.diagnostics).toContainEqual({
        code: 'history_gap_detected',
        count: 1,
      });
    } finally {
      await mixedPlan.close();
    }

    await expect(
      planManagedSessionJsonlImport(
        createBufferJsonlSource(
          toJsonl([
            rawRec({
              uuid: 'u-null-parts',
              parentUuid: null,
              type: 'user',
              message: { role: 'user', parts: null },
            }),
            assistantRec('a-after-null', 'u-null-parts', 'Reply'),
          ]),
        ),
        { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
      ),
    ).rejects.toMatchObject({ code: 'empty_import_transcript' });
  });

  it('enforces maxHotToolResultBytes strictly, uses limit-accurate truncation suffixes, and detaches stripped displayText SlicedStrings', async () => {
    // 1. maxHotToolResultBytes strips toolCallResult and omits oversized response parts while preserving pairing.
    const pad16k = 'k'.repeat(16 * 1024);
    const bigCallId = `big-0-${pad16k}`;
    const hotBoundJsonl = toJsonl([
      userRec('u-hb', null, 'Check hot tool_result bound'),
      rawRec({
        uuid: 'a-hb',
        parentUuid: 'u-hb',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'ok-id', name: 'bash', args: {} } },
            {
              functionCall: {
                id: bigCallId,
                name: `nm-0-${pad16k}`,
                args: {},
              },
            },
          ],
        },
      }),
      rawRec({
        uuid: 'tr-hb-meta',
        parentUuid: 'a-hb',
        type: 'tool_result',
        toolCallResult: {
          callId: 'ok-id',
          responseParts: [{ text: 'R'.repeat(20_000) }],
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'ok-id',
                name: 'bash',
                response: { output: 'small ok' },
              },
            },
          ],
        },
      }),
      rawRec({
        uuid: 'tr-hb-huge-ids',
        parentUuid: 'tr-hb-meta',
        type: 'tool_result',
        message: {
          role: 'user',
          parts: Array.from({ length: 10 }, (_, idx) => ({
            functionResponse: {
              id: `big-${idx}-${pad16k}`,
              name: `nm-${idx}-${pad16k}`,
              response: { output: 'x' },
            },
          })),
        },
      }),
    ]);
    const hotBoundPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(hotBoundJsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        maxHotToolResultBytes: 4_096,
      },
    );
    try {
      const hot = await collectHotRecords(hotBoundPlan);
      const sourceToolResults = hot
        .map((e) => e.record)
        .filter(
          (r) => r.type === 'tool_result' && !r.uuid.startsWith('imp_close_'),
        );
      expect(sourceToolResults).toHaveLength(1);
      expect(
        Buffer.byteLength(JSON.stringify(sourceToolResults[0]), 'utf8'),
      ).toBeLessThanOrEqual(4_096);
      expect(sourceToolResults[0]!.toolCallResult).toBeUndefined();
      // The omitted oversized response left bigCallId open so turn-end closure paired it cleanly.
      const closure = hot.find((e) =>
        e.record.uuid.startsWith('imp_close_'),
      )!.record;
      expect(closure.message?.parts?.[0]?.functionResponse?.id).toBe(bigCallId);
    } finally {
      await hotBoundPlan.close();
    }

    // 2. Non-2MiB truncations use accurate turn-input / turn-display wording.
    const suffixPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(
        toJsonl([
          userRec('u-suf', null, 'U'.repeat(100_000)),
          assistantRec('a-suf', 'u-suf', 'A'.repeat(4_000)),
        ]),
      ),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        maxTurnDisplayBytes: 4_096,
      },
    );
    try {
      const batches = await collectPublicBatches(suffixPlan);
      const turnInputText = String(batches[0]!.turns[0]!.input[0]!['text']);
      expect(turnInputText).toContain('exceeded 64 KiB turn input limit');
      expect(turnInputText).not.toContain('2 MiB');
      const userMsgText = batches[0]!.messages[0]!.parts[0]!.text;
      expect(userMsgText).toContain('exceeded turn display limit');
      expect(userMsgText).not.toContain('2 MiB');
    } finally {
      await suffixPlan.close();
    }

    // 3. Stripped displayText must detach from large V8 SlicedString parent payloads (kills M2).
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-sliced-'));
    tempDirs.add(tmpDir);
    const slicedPath = path.join(tmpDir, 'sliced.jsonl');
    const visiblePrefix = 'p'.repeat(100);
    const fh = await fs.open(slicedPath, 'w');
    try {
      let prevId: string | null = null;
      for (let i = 0; i < 20; i += 1) {
        const id = `us-${i}`;
        const attId = `${String(i).padStart(4, '0')}${'a'.repeat(1_500_000)}`;
        const line = JSON.stringify(
          rawRec({
            uuid: id,
            parentUuid: prevId,
            type: 'user',
            ...(i > 0 ? { subtype: 'mid_turn_user_message' } : {}),
            message: { role: 'user', parts: [{ text: 'raw' }] },
            systemPayload: {
              hookContext: 'ctx',
              displayText: `${visiblePrefix}\n\n@attachment:///${attId}`,
              attachmentReferences: [{ type: 'resource', attachmentId: attId }],
            },
          }),
        );
        await fh.write(`${line}\n`);
        prevId = id;
      }
    } finally {
      await fh.close();
    }
    gc();
    const heapBefore = process.memoryUsage().heapUsed;
    const slicedPlan = await planManagedSessionJsonlImport(
      createFileJsonlSource(slicedPath),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    const slicedBatches = await collectPublicBatches(slicedPlan);
    await slicedPlan.close();
    gc();
    const heapAfter = process.memoryUsage().heapUsed;
    expect(slicedBatches[0]!.messages).toHaveLength(20);
    expect(slicedBatches[0]!.messages[19]!.parts[0]!.text).toBe(visiblePrefix);
    expect(heapAfter - heapBefore).toBeLessThan(12 * 1024 * 1024);
  });
});
