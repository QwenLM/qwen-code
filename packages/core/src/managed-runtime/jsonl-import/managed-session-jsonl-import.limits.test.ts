/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  ActiveEntryStore,
  packRecordMeta,
  PARENT_ROOT,
  Pass1RecordStore,
  type Pass1RecordView,
} from './managed-session-jsonl-import-index.js';
import {
  createBufferJsonlSource,
  DEFAULT_PUBLIC_BATCH_MAX_BYTES,
  MAX_ATTACHMENT_MIME_TYPE_BYTES,
  MAX_DIAGNOSTIC_SUBTYPE_BYTES,
  MAX_IMPORTED_ATTACHMENTS_PER_MESSAGE,
  MAX_IMPORTED_MESSAGE_BYTES,
  MAX_IMPORTED_TITLE_BYTES,
  MAX_TURN_INPUT_JSON_BYTES,
  planManagedSessionJsonlImport,
  type ImportedHotJournalRecord,
  type ImportedPublicBatch,
  type ManagedSessionJsonlImportPlan,
} from './managed-session-jsonl-import.js';

const TARGET_SESSION_ID = 'sess_target_limits_01';

function rawRec(
  overrides: Record<string, unknown> & {
    uuid: string;
    parentUuid: string | null;
    type: string;
  },
): Record<string, unknown> {
  return {
    sessionId: 'src_limits_sess',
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

describe('managed-session-jsonl-import limits & edge cases', () => {
  it('streams oversized single turn across sub-windows with bounded display and intact hot chain', async () => {
    const records: Array<Record<string, unknown>> = [
      userRec('u0', null, 'Start giant turn'),
    ];
    let prev = 'u0';
    const chunkText = 'A'.repeat(6_000);
    for (let i = 0; i < 600; i += 1) {
      const id = `a-${i}`;
      records.push(
        i === 599
          ? rawRec({
              uuid: id,
              parentUuid: prev,
              type: 'assistant',
              message: {
                role: 'model',
                parts: [
                  { text: chunkText },
                  {
                    functionCall: {
                      id: 'late-dangling-call',
                      name: 'read_file',
                      args: { path: 'tail.ts' },
                    },
                  },
                ],
              },
            })
          : assistantRec(id, prev, chunkText),
      );
      prev = id;
    }

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(records)),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        maxTurnDisplayBytes: 128 * 1024,
      },
    );
    try {
      const batches = await collectPublicBatches(plan);
      expect(batches).toHaveLength(1);
      expect(batches[0]!.turns).toHaveLength(1);
      const serializedMsgsBytes = Buffer.byteLength(
        JSON.stringify(batches[0]!.messages),
        'utf8',
      );
      expect(serializedMsgsBytes).toBeLessThan(200 * 1024);
      expect(batches[0]!.truncatedDisplayItems).toBeGreaterThan(500);

      const report1 = plan.buildReport();
      const report2 = plan.buildReport();
      expect(report1.diagnostics).toContainEqual({
        code: 'turn_display_truncated',
        count: 1,
      });
      expect(report2.diagnostics).toEqual(report1.diagnostics);

      const hot = await collectHotRecords(plan);
      // 1 user + 600 assistants + 1 synthetic dangling closure + 1 turn_result
      expect(hot).toHaveLength(603);
      for (let i = 1; i < hot.length; i += 1) {
        expect(hot[i]!.record.parentUuid).toBe(hot[i - 1]!.record.uuid);
      }
      const closure = hot[601]!.record;
      expect(closure.type).toBe('tool_result');
      expect(closure.message?.parts?.[0]?.functionResponse?.id).toBe(
        'late-dangling-call',
      );
      expect(hot[602]!.record.subtype).toBe('turn_result');
    } finally {
      await plan.close();
    }
  });

  it('splits multi-turn public batches by publicBatchMaxBytes deterministically', async () => {
    const records: Array<Record<string, unknown>> = [];
    let prev: string | null = null;
    for (let t = 0; t < 6; t += 1) {
      const u = `u-${t}`;
      const a = `a-${t}`;
      records.push(
        userRec(u, prev, `Prompt ${t}`),
        assistantRec(a, u, 'B'.repeat(4_000)),
      );
      prev = a;
    }
    const jsonl = toJsonl(records);

    const batchMaxBytes = 14 * 1024;
    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        publicBatchTurns: 50,
        publicBatchMaxBytes: batchMaxBytes,
      },
    );
    const resumed = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        publicBatchTurns: 50,
        publicBatchMaxBytes: batchMaxBytes,
      },
    );
    try {
      expect(plan.publicBatchCount).toBe(3);
      expect(resumed.publicBatchCount).toBe(plan.publicBatchCount);
      const allBatches = await collectPublicBatches(plan);
      expect(allBatches.map((b) => b.turns.length)).toEqual([2, 2, 2]);
      for (const batch of allBatches) {
        expect(
          Buffer.byteLength(JSON.stringify(batch), 'utf8'),
        ).toBeLessThanOrEqual(batchMaxBytes);
      }
      const resumedBatches = await collectPublicBatches(resumed, 1);
      expect(resumedBatches).toEqual(allBatches.slice(1));
    } finally {
      await plan.close();
      await resumed.close();
    }

    // Repro for R1-2: 45 small turns with 90k user + 90k assistant text must
    // account for emitted turn.input + envelopes and never exceed default 8 MiB.
    const denseRecords: Array<Record<string, unknown>> = [];
    const userPayload = 'x'.repeat(90_000);
    const assistantPayload = 'y'.repeat(90_000);
    let densePrev: string | null = null;
    for (let t = 0; t < 45; t += 1) {
      const u = `du-${t}`;
      const a = `da-${t}`;
      denseRecords.push(
        userRec(u, densePrev, userPayload),
        assistantRec(a, u, assistantPayload),
      );
      densePrev = a;
    }
    const densePlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(denseRecords)),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        fallbackTimestampMs: 0,
      },
    );
    try {
      expect(densePlan.publicBatchCount).toBeGreaterThan(1);
      const denseBatches = await collectPublicBatches(densePlan);
      expect(denseBatches.reduce((sum, b) => sum + b.turns.length, 0)).toBe(45);
      for (const batch of denseBatches) {
        expect(
          Buffer.byteLength(JSON.stringify(batch), 'utf8'),
        ).toBeLessThanOrEqual(DEFAULT_PUBLIC_BATCH_MAX_BYTES);
      }
    } finally {
      await densePlan.close();
    }

    // Tool-heavy multi-turn batch must account for tool_call + toolDetails overhead.
    const toolRecords: Array<Record<string, unknown>> = [];
    let toolPrev: string | null = null;
    for (let t = 0; t < 12; t += 1) {
      const u = `tu-${t}`;
      const a = `ta-${t}`;
      const tr = `ttr-${t}`;
      toolRecords.push(
        userRec(u, toolPrev, `Run tools ${t}`),
        rawRec({
          uuid: a,
          parentUuid: u,
          type: 'assistant',
          message: {
            role: 'model',
            parts: Array.from({ length: 4 }, (_, idx) => ({
              functionCall: {
                id: `call-${t}-${idx}`,
                name: 'read_file',
                args: { path: `src/file_${t}_${idx}.ts` },
              },
            })),
          },
        }),
        rawRec({
          uuid: tr,
          parentUuid: a,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: Array.from({ length: 4 }, (_, idx) => ({
              functionResponse: {
                id: `call-${t}-${idx}`,
                name: 'read_file',
                response: { output: `content-${t}-${idx}` },
              },
            })),
          },
        }),
      );
      toolPrev = tr;
    }
    const tightToolBatchMax = 16 * 1024;
    const toolPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(toolRecords)),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        publicBatchMaxBytes: tightToolBatchMax,
      },
    );
    try {
      expect(toolPlan.publicBatchCount).toBeGreaterThan(1);
      const toolBatches = await collectPublicBatches(toolPlan);
      expect(toolBatches.reduce((sum, b) => sum + b.turns.length, 0)).toBe(12);
      for (const batch of toolBatches) {
        expect(
          Buffer.byteLength(JSON.stringify(batch), 'utf8'),
        ).toBeLessThanOrEqual(tightToolBatchMax);
      }
    } finally {
      await toolPlan.close();
    }
  });

  it('bounds custom_title strings, overrideTitle, and unknown diagnostic subtypes', async () => {
    const records: Array<Record<string, unknown>> = [
      userRec('u0', null, 'Hello'),
    ];
    let prev = 'u0';
    for (let i = 0; i < 280; i += 1) {
      const id = `many-sub-${i}`;
      records.push(
        rawRec({
          uuid: id,
          parentUuid: prev,
          type: 'system',
          subtype: `custom_sub_${i}`,
          systemPayload: {},
        }),
      );
      prev = id;
    }
    for (let i = 0; i < 10; i += 1) {
      const id = `long-sub-${i}`;
      records.push(
        rawRec({
          uuid: id,
          parentUuid: prev,
          type: 'system',
          subtype: `oversized_${i}_${'S'.repeat(2_048)}`,
          systemPayload: {},
        }),
      );
      prev = id;
    }
    for (let i = 0; i < 20; i += 1) {
      records.push(
        rawRec({
          uuid: `abandoned-title-${i}`,
          parentUuid: 'u0',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: {
            customTitle: `Abandoned-${i}-${'X'.repeat(8_000)}`,
            titleSource: 'auto',
          },
        }),
      );
    }
    records.push(
      rawRec({
        uuid: 'winning-title',
        parentUuid: prev,
        type: 'system',
        subtype: 'custom_title',
        systemPayload: {
          customTitle: 'T'.repeat(MAX_IMPORTED_TITLE_BYTES + 4_000),
          titleSource: 'manual',
        },
      }),
      assistantRec('a0', 'winning-title', 'Done'),
    );

    const jsonl = toJsonl(records);
    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      expect(plan.resolvedTitle).toBe('T'.repeat(MAX_IMPORTED_TITLE_BYTES));
      expect(plan.resolvedTitleSource).toBe('manual');
      const hot = await collectHotRecords(plan);
      const titleRec = hot[hot.length - 1]!.record;
      expect(titleRec.subtype).toBe('custom_title');
      expect(
        Buffer.byteLength(
          String(
            (titleRec.systemPayload as unknown as Record<string, unknown>)[
              'customTitle'
            ],
          ),
          'utf8',
        ),
      ).toBeLessThanOrEqual(MAX_IMPORTED_TITLE_BYTES);

      const report = plan.buildReport();
      expect(report.diagnostics.length).toBeLessThanOrEqual(260);
      for (const d of report.diagnostics) {
        expect(Buffer.byteLength(d.subtype ?? '', 'utf8')).toBeLessThanOrEqual(
          MAX_DIAGNOSTIC_SUBTYPE_BYTES,
        );
      }
      const unknownDiag = report.diagnostics.find(
        (d) =>
          d.code === 'unsupported_subtype_skipped' && d.subtype === 'unknown',
      );
      expect(unknownDiag?.count).toBeGreaterThanOrEqual(35);
    } finally {
      await plan.close();
    }

    const overridePlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        overrideTitle: 'O'.repeat(MAX_IMPORTED_TITLE_BYTES + 2_000),
      },
    );
    try {
      expect(overridePlan.resolvedTitle).toBe(
        'O'.repeat(MAX_IMPORTED_TITLE_BYTES),
      );
      expect(overridePlan.resolvedTitleSource).toBe('manual');
    } finally {
      await overridePlan.close();
    }
  });

  it('handles >= 65,536 duplicate-UUID fragments without 16-bit wraparound', async () => {
    const fragCount = 65_537;
    const baseFrag = JSON.stringify(userRec('dup-u1', null, ''));
    const lastFrag = JSON.stringify(userRec('dup-u1', null, 'fragment-65537'));
    const reply = JSON.stringify(assistantRec('a1', 'dup-u1', 'reply-ok'));
    const lines = new Array<string>(fragCount + 1);
    lines.fill(baseFrag, 0, fragCount - 1);
    lines[fragCount - 1] = lastFrag;
    lines[fragCount] = reply;

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(`${lines.join('\n')}\n`),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const batches = await collectPublicBatches(plan);
      expect(batches[0]!.turns).toHaveLength(1);
      const userMsg = batches[0]!.messages.find((m) => m.role === 'user')!;
      expect(userMsg.parts[0]!.text).toBe('fragment-65537');
      const hot = await collectHotRecords(plan);
      expect(hot[0]!.record.uuid).toBe('dup-u1');
      expect(hot[1]!.record.uuid).toBe('a1');
    } finally {
      await plan.close();
    }

    // Also verify 32-bit fragmentIndex (> 65,535 glued objects on one line)
    // survives both Pass1RecordStore (in-memory & spilled) and ActiveEntryStore.
    const store = new Pass1RecordStore(1);
    try {
      const meta = packRecordMeta('assistant', 0, 0, false, false);
      await store.push(0, 100, 10, 0, meta, PARENT_ROOT);
      await store.push(0, 100, 10, 70_000, meta, 0);
      const view: Pass1RecordView = {
        lineOffset: 0,
        lineLength: 0,
        approxBytes: 0,
        fragmentIndex: 0,
        packedMeta: 0,
        parentFirstIdx: PARENT_ROOT,
        nextFragIdx: -1,
      };
      await store.readInto(1, view);
      expect(view.fragmentIndex).toBe(70_000);

      const active = new ActiveEntryStore(1);
      active.pushFragment(0, 100, view.fragmentIndex);
      active.commitEntry(0, 1, 10);
      active.trimToFit();
      expect(active.fragIndices[0]).toBe(70_000);
    } finally {
      await store.close();
    }
  });

  it('caps user inputAttachments, mimeType length, and turn.input in O(N) time', async () => {
    const bigMime = `image/${'m'.repeat(2_048)}`;
    const parts: Array<Record<string, unknown>> = [{ text: 'Attached files' }];
    for (let i = 0; i < 2_000; i += 1) {
      parts.push({ inlineData: { mimeType: bigMime, data: 'AA==' } });
    }
    const jsonl = toJsonl([
      rawRec({
        uuid: 'u-att',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts },
      }),
      assistantRec('a-att', 'u-att', 'Ack'),
    ]);

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const batches = await collectPublicBatches(plan);
      const turn = batches[0]!.turns[0]!;
      expect(
        Buffer.byteLength(JSON.stringify(turn.input), 'utf8'),
      ).toBeLessThanOrEqual(MAX_TURN_INPUT_JSON_BYTES);

      const userMsg = batches[0]!.messages.find((m) => m.role === 'user')!;
      const attachments = userMsg.attributes['inputAttachments'] as Array<
        Record<string, unknown>
      >;
      expect(attachments).toHaveLength(MAX_IMPORTED_ATTACHMENTS_PER_MESSAGE);
      expect(userMsg.attributes['omittedAttachmentCount']).toBe(
        2_000 - MAX_IMPORTED_ATTACHMENTS_PER_MESSAGE,
      );
      for (const att of attachments) {
        expect(
          Buffer.byteLength(String(att['mimeType']), 'utf8'),
        ).toBeLessThanOrEqual(MAX_ATTACHMENT_MIME_TYPE_BYTES);
      }
      expect(
        Buffer.byteLength(JSON.stringify(userMsg.attributes), 'utf8') +
          Buffer.byteLength(JSON.stringify(userMsg.parts), 'utf8'),
      ).toBeLessThanOrEqual(MAX_IMPORTED_MESSAGE_BYTES);
      expect(batches[0]!.truncatedDisplayItems).toBe(1);
      expect(plan.buildReport().truncatedDisplayItems).toBe(1);
    } finally {
      await plan.close();
    }
  });

  it('charges turn_result settlement and title overhead against hotJournalMaxBytes', async () => {
    const twoTurns = toJsonl([
      userRec('u1', null, 'Hello 1'),
      assistantRec('a1', 'u1', 'Reply 1'),
      userRec('u2', 'a1', 'Hello 2'),
      assistantRec('a2', 'u2', 'Reply 2'),
    ]);
    // Raw bytes are ~600 B, but 2 turns carry ~1024 B of `turn_result` overhead.
    const settlementBudgetPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(twoTurns),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        hotJournalMaxBytes: 1_200,
      },
    );
    try {
      expect(settlementBudgetPlan.hotBoundaryKind).toBe('bounded_tail_window');
      expect(settlementBudgetPlan.hotStartTurnIndex).toBe(1);
    } finally {
      await settlementBudgetPlan.close();
    }

    const withTitle = toJsonl([
      userRec('u1', null, 'Hello 1'),
      assistantRec('a1', 'u1', 'Reply 1'),
      userRec('u2', 'a1', 'Hello 2'),
      assistantRec('a2', 'u2', 'Reply 2'),
      rawRec({
        uuid: 't1',
        parentUuid: 'a2',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: 'T'.repeat(3_000), titleSource: 'auto' },
      }),
    ]);
    // Fits raw turns + settlement (~1.7 KiB), but title adds ~3.2 KiB.
    const titleBudgetPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(withTitle),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        hotJournalMaxBytes: 3_000,
      },
    );
    try {
      expect(titleBudgetPlan.hotBoundaryKind).toBe('bounded_tail_window');
      expect(titleBudgetPlan.hotStartTurnIndex).toBe(1);
    } finally {
      await titleBudgetPlan.close();
    }
  });

  it('matches in-memory output across multi-page Pass 1 disk spill (> 2048 records)', async () => {
    const records: Array<Record<string, unknown>> = [];
    let prev: string | null = null;
    for (let t = 0; t < 1_100; t += 1) {
      const u = `u-${t}`;
      const a = `a-${t}`;
      records.push(
        userRec(u, prev, `Turn ${t}`),
        assistantRec(a, u, `Ans ${t}`),
      );
      if (t === 500) {
        records.push(assistantRec('abandoned-mid', u, 'Dropped branch'));
      }
      prev = a;
    }
    const jsonl = toJsonl(records);

    const spilledPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        inMemoryIndexLimit: 100,
        publicBatchTurns: 250,
      },
    );
    const inMemPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        inMemoryIndexLimit: 5_000,
        publicBatchTurns: 250,
      },
    );
    try {
      expect(spilledPlan.spilledIndexToDisk).toBe(true);
      expect(inMemPlan.spilledIndexToDisk).toBe(false);
      expect(await collectPublicBatches(spilledPlan)).toEqual(
        await collectPublicBatches(inMemPlan),
      );
      expect(await collectHotRecords(spilledPlan)).toEqual(
        await collectHotRecords(inMemPlan),
      );
      expect(spilledPlan.buildReport()).toEqual(inMemPlan.buildReport());
    } finally {
      await spilledPlan.close();
      await inMemPlan.close();
    }
  });

  it('merges non-zero prior truncatedDisplayItems on resumed plans', async () => {
    const jsonl = toJsonl([
      userRec('u0', null, 'Turn 0'),
      assistantRec('a0', 'u0', 'X'.repeat(MAX_IMPORTED_MESSAGE_BYTES + 10_000)),
      userRec('u1', 'a0', 'Turn 1'),
      assistantRec('a1', 'u1', 'Short reply'),
    ]);

    const fullPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        publicBatchTurns: 1,
      },
    );
    const resumedPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        publicBatchTurns: 1,
      },
    );
    try {
      const fullBatches = await collectPublicBatches(fullPlan);
      expect(fullBatches[0]!.truncatedDisplayItems).toBe(1);
      expect(fullBatches[1]!.truncatedDisplayItems).toBe(0);

      const resumedBatches = await collectPublicBatches(resumedPlan, 1);
      expect(resumedBatches).toEqual(fullBatches.slice(1));
      expect(resumedPlan.buildReport().truncatedDisplayItems).toBe(0);
      expect(
        resumedPlan.buildReport({
          truncatedDisplayItems: fullBatches[0]!.truncatedDisplayItems,
          closedDanglingToolCalls: fullBatches[0]!.closedDanglingToolCalls,
        }),
      ).toEqual(fullPlan.buildReport());
    } finally {
      await fullPlan.close();
      await resumedPlan.close();
    }
  });

  it('rejects assistant-only transcripts with empty_import_transcript', async () => {
    const jsonl = toJsonl([
      assistantRec('a-only', null, 'Orphan assistant reply'),
    ]);

    await expect(
      planManagedSessionJsonlImport(createBufferJsonlSource(jsonl), {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
      }),
    ).rejects.toMatchObject({
      name: 'ManagedSessionJsonlImportError',
      code: 'empty_import_transcript',
    });
  });

  it('skips oversized multi-fragment logical records instead of materializing them in Pass 2', async () => {
    // 1. Oversized multi-fragment assistant record inside a multi-turn session
    // is skipped with diagnostic while surrounding turns import intact.
    const multiFragRecords: Array<Record<string, unknown>> = [
      userRec('u1', null, 'First turn'),
    ];
    for (let i = 0; i < 6; i += 1) {
      multiFragRecords.push(assistantRec('a-giant', 'u1', 'X'.repeat(2_000)));
    }
    multiFragRecords.push(
      userRec('u2', 'a-giant', 'Second turn'),
      assistantRec('a2', 'u2', 'Healthy reply'),
    );
    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(multiFragRecords)),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        maxLineBytes: 8_192,
      },
    );
    try {
      const batches = await collectPublicBatches(plan);
      expect(batches[0]!.turns).toHaveLength(2);
      const texts = batches[0]!.messages.flatMap((m) =>
        m.parts.map((p) => p.text),
      );
      expect(texts).toEqual(['First turn', 'Second turn', 'Healthy reply']);
      const hot = await collectHotRecords(plan);
      expect(hot.some((e) => e.record.uuid === 'a-giant')).toBe(false);
      const report = plan.buildReport();
      expect(report.skippedOversizedLines).toBe(1);
      expect(report.diagnostics).toContainEqual({
        code: 'oversized_logical_record_skipped',
        count: 1,
      });
    } finally {
      await plan.close();
    }

    // 2. Glued-line amplification: 2 tiny fragments sharing one UUID placed on
    // 2 separate large glued lines whose combined physical bytes > maxLineBytes.
    const padLine1 =
      JSON.stringify(assistantRec('pad-1', 'u1', 'P'.repeat(4_500))) +
      JSON.stringify(assistantRec('a-glued-amp', 'u1', 'part1'));
    const padLine2 =
      JSON.stringify(assistantRec('pad-2', 'u1', 'Q'.repeat(4_500))) +
      JSON.stringify(assistantRec('a-glued-amp', 'u1', 'part2'));
    const gluedJsonl =
      `${JSON.stringify(userRec('u1', null, 'Turn 1'))}\n` +
      `${padLine1}\n${padLine2}\n` +
      `${JSON.stringify(assistantRec('a-end', 'a-glued-amp', 'Tail'))}\n`;
    const gluedPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(gluedJsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        maxLineBytes: 8_192,
      },
    );
    try {
      const batches = await collectPublicBatches(gluedPlan);
      const texts = batches[0]!.messages.flatMap((m) =>
        m.parts.map((p) => p.text),
      );
      expect(texts).toEqual(['Turn 1', 'Tail']);
      expect(gluedPlan.buildReport().diagnostics).toContainEqual({
        code: 'oversized_logical_record_skipped',
        count: 1,
      });
    } finally {
      await gluedPlan.close();
    }

    // 3. Transcript whose only user turn-start exceeds maxLineBytes across
    // duplicate-UUID fragments rejects cleanly with empty_import_transcript.
    const onlyOversizedUser: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 6; i += 1) {
      onlyOversizedUser.push(userRec('u-giant', null, 'U'.repeat(2_000)));
    }
    onlyOversizedUser.push(assistantRec('a-orphan', 'u-giant', 'Reply'));
    await expect(
      planManagedSessionJsonlImport(
        createBufferJsonlSource(toJsonl(onlyOversizedUser)),
        {
          targetSessionId: TARGET_SESSION_ID,
          cwd: '/w',
          maxLineBytes: 8_192,
        },
      ),
    ).rejects.toMatchObject({
      name: 'ManagedSessionJsonlImportError',
      code: 'empty_import_transcript',
    });
  });
});
