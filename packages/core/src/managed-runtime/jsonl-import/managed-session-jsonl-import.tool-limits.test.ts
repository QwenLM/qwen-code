/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createBufferJsonlSource,
  MAX_HOT_OPEN_TOOL_CALLS_PER_TURN,
  MAX_TOOL_IDENTIFIER_BYTES,
  planManagedSessionJsonlImport,
  type ImportedHotJournalRecord,
  type ImportedPublicBatch,
  type ManagedSessionJsonlImportPlan,
} from './managed-session-jsonl-import.js';

const TARGET_SESSION_ID = 'sess_target_tool_limits_01';

function rawRec(
  overrides: Record<string, unknown> & {
    uuid: string;
    parentUuid: string | null;
    type: string;
  },
): Record<string, unknown> {
  return {
    sessionId: 'src_tool_limits_sess',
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
  startBatchIndex = 0,
): Promise<ImportedPublicBatch[]> {
  const out: ImportedPublicBatch[] = [];
  for await (const batch of plan.streamPublicBatches({ startBatchIndex })) {
    out.push(batch);
  }
  return out;
}

async function collectHotRecords(
  plan: ManagedSessionJsonlImportPlan,
  startRecordIndex = 0,
): Promise<ImportedHotJournalRecord[]> {
  const out: ImportedHotJournalRecord[] = [];
  for await (const entry of plan.streamHotJournalRecords({
    startRecordIndex,
  })) {
    out.push(entry);
  }
  return out;
}

describe('managed-session-jsonl-import tool & resume bounds', () => {
  it('bounds oversized tool_call names/ids and matches tool_result via hashed lookup key', async () => {
    const bigId = `call_${'i'.repeat(16_384)}`;
    const bigName = `tool_${'n'.repeat(16_384)}`;
    const records: Array<Record<string, unknown>> = [
      userRec('u-id', null, 'Run big id calls'),
      rawRec({
        uuid: 'a-id',
        parentUuid: 'u-id',
        type: 'assistant',
        message: {
          role: 'model',
          parts: Array.from({ length: 20 }, (_, i) => ({
            functionCall: {
              id: `${bigId}_${i}`,
              name: `${bigName}_${i}`,
              args: { i },
            },
          })),
        },
      }),
      rawRec({
        uuid: 'tr-id',
        parentUuid: 'a-id',
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: `${bigId}_0`,
                name: `${bigName}_0`,
                response: { output: 'matched via hash key' },
              },
            },
          ],
        },
      }),
    ];

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(records)),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const batches = await collectPublicBatches(plan);
      expect(
        Buffer.byteLength(JSON.stringify(batches[0]), 'utf8'),
      ).toBeLessThan(100 * 1024);
      const toolMsgs = batches[0]!.messages.filter(
        (m) => m.type === 'tool_call',
      );
      expect(toolMsgs).toHaveLength(20);
      for (const msg of toolMsgs) {
        expect(
          Buffer.byteLength(String(msg.attributes['name']), 'utf8'),
        ).toBeLessThanOrEqual(MAX_TOOL_IDENTIFIER_BYTES);
        expect(
          Buffer.byteLength(String(msg.attributes['toolCallId']), 'utf8'),
        ).toBeLessThanOrEqual(MAX_TOOL_IDENTIFIER_BYTES);
      }
      expect(toolMsgs[0]!.status).toBe('completed');
      expect(batches[0]!.toolDetails[toolMsgs[0]!.itemId]!.output).toBe(
        'matched via hash key',
      );
      expect(batches[0]!.truncatedDisplayItems).toBeGreaterThanOrEqual(20);
    } finally {
      await plan.close();
    }
  });

  it('gates calls-first tool_result display retention against remaining maxTurnDisplayBytes', async () => {
    const argVal = 'a'.repeat(3_900);
    const outVal = 'o'.repeat(8_192);
    const records: Array<Record<string, unknown>> = [
      userRec('u-res', null, 'Parallel calls'),
    ];
    let prev = 'u-res';
    for (let i = 0; i < 40; i += 1) {
      const id = `ac-${i}`;
      records.push(
        rawRec({
          uuid: id,
          parentUuid: prev,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: `c-${i}`,
                  name: 'bash',
                  args: { cmd: argVal },
                },
              },
            ],
          },
        }),
      );
      prev = id;
    }
    for (let i = 0; i < 40; i += 1) {
      const id = `tr-${i}`;
      records.push(
        rawRec({
          uuid: id,
          parentUuid: prev,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: `c-${i}`,
                  name: 'bash',
                  response: { output: outVal },
                },
              },
            ],
          },
        }),
      );
      prev = id;
    }

    const maxTurnBytes = 220 * 1024;
    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(records)),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        maxTurnDisplayBytes: maxTurnBytes,
      },
    );
    try {
      const batches = await collectPublicBatches(plan);
      expect(
        Buffer.byteLength(JSON.stringify(batches[0]), 'utf8'),
      ).toBeLessThanOrEqual(maxTurnBytes);
      const details = Object.values(batches[0]!.toolDetails);
      expect(details.some((d) => d.resultStatus === 'omitted')).toBe(true);
      expect(batches[0]!.truncatedDisplayItems).toBeGreaterThan(0);
      expect(batches[0]!.truncatedDisplayTurns).toBe(1);
      expect(plan.buildReport().diagnostics).toContainEqual({
        code: 'turn_display_truncated',
        count: 1,
      });
    } finally {
      await plan.close();
    }
  });

  it('bounds hot openCalls tracking and closure size while releasing answered calls', async () => {
    const unanswered: Array<Record<string, unknown>> = [
      userRec('u-hot', null, 'Many unanswered'),
    ];
    let prev = 'u-hot';
    const totalCalls = MAX_HOT_OPEN_TOOL_CALLS_PER_TURN + 50;
    for (let i = 0; i < totalCalls; i += 1) {
      const id = `ha-${i}`;
      unanswered.push(
        rawRec({
          uuid: id,
          parentUuid: prev,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: `open-${i}`,
                  name: 'read_file',
                  args: { path: 'a.ts' },
                },
              },
            ],
          },
        }),
      );
      prev = id;
    }
    const unansweredPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(unanswered)),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const hot = await collectHotRecords(unansweredPlan);
      const closure = hot.find((e) => e.record.type === 'tool_result')!.record;
      expect(closure.message?.parts).toHaveLength(
        MAX_HOT_OPEN_TOOL_CALLS_PER_TURN,
      );
      expect(unansweredPlan.buildReport().diagnostics).toContainEqual({
        code: 'hot_dangling_tool_calls_truncated',
        count: 50,
      });
    } finally {
      await unansweredPlan.close();
    }

    // Control: > MAX_HOT_OPEN_TOOL_CALLS_PER_TURN calls answered sequentially never overflow.
    const answered: Array<Record<string, unknown>> = [
      userRec('u-ans', null, 'Many answered'),
    ];
    let aPrev = 'u-ans';
    for (let i = 0; i < totalCalls; i += 1) {
      const aId = `aa-${i}`;
      const tId = `at-${i}`;
      answered.push(
        rawRec({
          uuid: aId,
          parentUuid: aPrev,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: `ans-${i}`,
                  name: 'read_file',
                  args: { path: 'a.ts' },
                },
              },
            ],
          },
        }),
        rawRec({
          uuid: tId,
          parentUuid: aId,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: `ans-${i}`,
                  name: 'read_file',
                  response: { output: 'ok' },
                },
              },
            ],
          },
        }),
      );
      aPrev = tId;
    }
    const answeredPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(answered)),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const hot = await collectHotRecords(answeredPlan);
      // No synthetic closure emitted (all calls were answered).
      expect(
        hot.filter((e) => e.record.uuid.startsWith('imp_dangling_')),
      ).toHaveLength(0);
      expect(
        answeredPlan
          .buildReport()
          .diagnostics.some(
            (d) => d.code === 'hot_dangling_tool_calls_truncated',
          ),
      ).toBe(false);
    } finally {
      await answeredPlan.close();
    }
  });

  it('preserves hot-only dangling closures and turn_display_truncated on resumed buildReport', async () => {
    const makeLateCall = (
      uId: string,
      parent: string | null,
      aId: string,
      callId: string,
      padLen: number,
    ) => [
      userRec(uId, parent, 'go'),
      rawRec({
        uuid: aId,
        parentUuid: uId,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            ...(padLen > 0 ? [{ text: 'A'.repeat(padLen) }] : []),
            {
              functionCall: {
                id: callId,
                name: 'read_file',
                args: { path: 'f.ts' },
              },
            },
          ],
        },
      }),
    ];
    const opts = {
      targetSessionId: TARGET_SESSION_ID,
      cwd: '/w',
      publicBatchTurns: 1,
      maxTurnDisplayBytes: 2_048,
    };

    // Case 1: re-run turn 1 saturated publicly (public=[1,0], hot=[1,1]).
    const rerunSatJsonl = toJsonl([
      ...makeLateCall('u0', null, 'a0', 'c0', 0),
      ...makeLateCall('u1', 'a0', 'a1', 'c1', 4_000),
    ]);
    const full = await planManagedSessionJsonlImport(
      createBufferJsonlSource(rerunSatJsonl),
      opts,
    );
    const resumed = await planManagedSessionJsonlImport(
      createBufferJsonlSource(rerunSatJsonl),
      opts,
    );
    try {
      const fullBatches = await collectPublicBatches(full);
      await collectHotRecords(full);
      expect(fullBatches.map((b) => b.closedDanglingToolCalls)).toEqual([1, 0]);
      expect(full.buildReport().closedDanglingToolCalls).toBe(2);

      await collectPublicBatches(resumed, 1);
      await collectHotRecords(resumed);
      expect(
        resumed.buildReport({
          truncatedDisplayItems: fullBatches[0]!.truncatedDisplayItems,
          truncatedDisplayTurns: fullBatches[0]!.truncatedDisplayTurns,
          closedDanglingToolCalls: fullBatches[0]!.closedDanglingToolCalls,
        }),
      ).toEqual(full.buildReport());
    } finally {
      await full.close();
      await resumed.close();
    }

    // Case 2: prior turn 0 saturated publicly (public=[0,0], hot=[1,0], truncatedDisplayTurns=1).
    const priorSatJsonl = toJsonl([
      ...makeLateCall('pu0', null, 'pa0', 'pc0', 4_000),
      userRec('pu1', 'pa0', 'ok'),
      assistantRec('pa1', 'pu1', 'done'),
    ]);
    const fullSat = await planManagedSessionJsonlImport(
      createBufferJsonlSource(priorSatJsonl),
      opts,
    );
    const resumedSat = await planManagedSessionJsonlImport(
      createBufferJsonlSource(priorSatJsonl),
      opts,
    );
    try {
      const fullBatches = await collectPublicBatches(fullSat);
      await collectHotRecords(fullSat);
      expect(fullBatches[0]!.closedDanglingToolCalls).toBe(0);
      expect(fullBatches[0]!.truncatedDisplayTurns).toBe(1);
      expect(fullSat.buildReport().closedDanglingToolCalls).toBe(1);

      await collectPublicBatches(resumedSat, 1);
      await collectHotRecords(resumedSat);
      expect(
        resumedSat.buildReport({
          truncatedDisplayItems: fullBatches[0]!.truncatedDisplayItems,
          truncatedDisplayTurns: fullBatches[0]!.truncatedDisplayTurns,
          closedDanglingToolCalls: fullBatches[0]!.closedDanglingToolCalls,
        }),
      ).toEqual(fullSat.buildReport());
    } finally {
      await fullSat.close();
      await resumedSat.close();
    }
  });
});
