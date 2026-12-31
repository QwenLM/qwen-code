/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Storage } from '../../config/storage.js';
import { LocalJsonlManagedSessionJournalStore } from '../local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from '../managed-session-authority.js';
import { ManagedSessionRecordSink } from '../managed-session-record-sink.js';
import { LocalManagedSessionResourceStore } from '../managed-session-resources.js';
import type { ManagedSessionDurableRef } from '../managed-session-records.js';
import { UuidIndexTable } from './managed-session-jsonl-import-index.js';
import {
  createBufferJsonlSource,
  ManagedSessionJsonlImportError,
  MAX_HOT_OPEN_TOOL_CALLS_BYTES,
  MAX_HOT_OPEN_TOOL_CALLS_PER_TURN,
  MAX_TOOL_IDENTIFIER_BYTES,
  planManagedSessionJsonlImport,
  type ImportedHotJournalRecord,
  type ImportedPublicBatch,
  type JsonlByteSource,
  type ManagedSessionJsonlImportPlan,
} from './managed-session-jsonl-import.js';

const TARGET_SESSION_ID = 'sess_target_tool_limits_01';
const DIGEST = 'a'.repeat(64);
const tempDirs = new Set<string>();

afterEach(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

async function createSinkForPairingCheck(
  sessionId = TARGET_SESSION_ID,
): Promise<{
  sink: ManagedSessionRecordSink;
  authority: LocalManagedSessionAuthority;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-tool-limits-'));
  tempDirs.add(root);
  const projectRoot = path.join(root, 'project');
  const runtimeBaseDir = path.join(root, 'runtime');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  const sessionKey = {
    tenantId: 't-import',
    workspaceId: 'w-import',
    sessionId,
  };
  const transcriptPath = path.join(
    new Storage(projectRoot, runtimeBaseDir).getProjectDir(),
    'chats',
    `${sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const lease = await LocalManagedSessionAuthority.acquireWriter({
    runtimeBaseDir,
    sessionId,
    transcriptPath,
  });
  const ref = (
    resourceId: string,
    kind: ManagedSessionDurableRef['kind'],
  ): ManagedSessionDurableRef => ({
    resourceId,
    kind,
    schemaVersion: 1,
    byteLength: 4,
    digest: DIGEST,
  });
  const authority = await LocalManagedSessionAuthority.open({
    journal: LocalJsonlManagedSessionJournalStore.fromLease(lease, sessionKey),
    sessionKey,
    cwd: projectRoot,
    version: '0.31.0',
    resources,
    create: {
      definitionRef: ref('res-def', 'managed-definition'),
      rootSnapshotRef: ref('res-root', 'managed-root'),
      createdBy: 'daemon',
    },
  });
  const activationId = `act-${sessionId}`;
  const installRef = await resources.publish(
    'managed-activation-install',
    Buffer.from(JSON.stringify({ version: 1, activationId }), 'utf8'),
  );
  await authority.appendExecution(
    {
      operation: 'claimActivation',
      commandId: `cmd-${activationId}`,
      sessionKey,
      contentDigest: DIGEST,
    },
    [
      {
        v: 1,
        sequence: 1,
        eventId: `activation:${activationId}:active`,
        sessionKey,
        kind: 'activation.changed',
        occurredAt: Date.parse('2026-12-20T00:00:00.000Z'),
        payload: {
          activationId,
          epoch: 1,
          workerId: 'w-1',
          subject: {
            type: 'activation',
            scopeId: activationId,
            activationId,
            epoch: 1,
          },
          phase: 'active',
          leaseDurationMs: 60_000,
          expiresAt: Date.parse('2026-12-20T00:01:00.000Z'),
          installRef,
          boundaryRef: null,
        },
      },
    ],
    { class: 'coordinator' },
  );
  const sink = new ManagedSessionRecordSink(authority, resources, () => ({
    class: 'harness',
    activation: { activationId, epoch: 1 },
  }));
  return { sink, authority };
}

function collectHotCallAndResponseIds(
  hot: readonly ImportedHotJournalRecord[],
): { readonly callIds: Set<string>; readonly responseIds: Set<string> } {
  const callIds = new Set<string>();
  const responseIds = new Set<string>();
  for (let i = 0; i < hot.length; i += 1) {
    const rec = hot[i]!.record;
    expect(rec.parentUuid).toBe(i === 0 ? null : hot[i - 1]!.record.uuid);
    for (const part of rec.message?.parts ?? []) {
      const p = part as Record<string, unknown>;
      const fc = p['functionCall'] as Record<string, unknown> | undefined;
      if (fc && typeof fc['id'] === 'string') callIds.add(fc['id']);
      const fr = p['functionResponse'] as Record<string, unknown> | undefined;
      if (fr && typeof fr['id'] === 'string') responseIds.add(fr['id']);
    }
  }
  return { callIds, responseIds };
}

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

function callRec(
  uuid: string,
  parentUuid: string | null,
  id: string,
  name: string,
  args: Record<string, unknown> = {},
): Record<string, unknown> {
  return rawRec({
    uuid,
    parentUuid,
    type: 'assistant',
    message: { role: 'model', parts: [{ functionCall: { id, name, args } }] },
  });
}

function respRec(
  uuid: string,
  parentUuid: string | null,
  id: string,
  name: string,
  output: string,
): Record<string, unknown> {
  return rawRec({
    uuid,
    parentUuid,
    type: 'tool_result',
    message: {
      role: 'user',
      parts: [{ functionResponse: { id, name, response: { output } } }],
    },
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
      records.push(callRec(id, prev, `c-${i}`, 'bash', { cmd: argVal }));
      prev = id;
    }
    for (let i = 0; i < 40; i += 1) {
      const id = `tr-${i}`;
      records.push(respRec(id, prev, `c-${i}`, 'bash', outVal));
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

  it('preserves strict hot call/response pairing on count, byte, parallel, and duplicate overflow', async () => {
    // 1. 1,026 unanswered calls across multi-part + single-part assistant records
    // (exercises both partial-record stripping and whole-record omission) verified
    // through real ManagedSessionRecordSink.projectModelHistory().
    const makeCallParts = (start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        functionCall: {
          id: `open-${start + idx}`,
          name: 'read_file',
          args: { path: 'a.ts' },
        },
      }));
    const unanswered: Array<Record<string, unknown>> = [
      userRec('u-hot', null, 'Many unanswered'),
      rawRec({
        uuid: 'ha-0',
        parentUuid: 'u-hot',
        type: 'assistant',
        message: { role: 'model', parts: makeCallParts(0, 513) },
      }),
      rawRec({
        uuid: 'ha-1',
        parentUuid: 'ha-0',
        type: 'assistant',
        message: { role: 'model', parts: makeCallParts(513, 512) },
      }),
      callRec('ha-2', 'ha-1', 'open-1025', 'read_file', { path: 'a.ts' }),
    ];
    const unansweredPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(unanswered)),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const hot = await collectHotRecords(unansweredPlan);
      const { callIds, responseIds } = collectHotCallAndResponseIds(hot);
      expect(callIds.size).toBe(MAX_HOT_OPEN_TOOL_CALLS_PER_TURN);
      expect(responseIds).toEqual(callIds);
      expect(hot.some((e) => e.record.uuid === 'ha-2')).toBe(false);
      expect(unansweredPlan.buildReport().diagnostics).toContainEqual({
        code: 'hot_tool_calls_truncated',
        count: 2,
      });

      // Replay into real ManagedSessionRecordSink and confirm settled apiHistory has exact 1:1 pairing.
      const { sink, authority } = await createSinkForPairingCheck();
      try {
        for (const entry of hot) {
          expect(sink.canCarry(entry.record)).toBe(true);
          await sink.write(entry.record);
        }
        const { apiHistory } = await sink.projectModelHistory();
        const apiCalls = new Set<string>();
        const apiResponses = new Set<string>();
        for (const content of apiHistory) {
          for (const part of content.parts ?? []) {
            if (part.functionCall?.id) apiCalls.add(part.functionCall.id);
            if (part.functionResponse?.id) {
              apiResponses.add(part.functionResponse.id);
            }
          }
        }
        expect(apiCalls.size).toBe(MAX_HOT_OPEN_TOOL_CALLS_PER_TURN);
        expect(apiResponses).toEqual(apiCalls);
      } finally {
        await authority.close();
      }
    } finally {
      await unansweredPlan.close();
    }

    // 2. Byte-cap overflow (100 x 16 KiB id + 16 KiB name): only admitted calls emit and close cleanly.
    const pad16k = 'x'.repeat(16 * 1024);
    const bigUnanswered: Array<Record<string, unknown>> = [
      userRec('u-big', null, 'Big unanswered'),
    ];
    let bPrev = 'u-big';
    for (let i = 0; i < 100; i += 1) {
      const id = `ba-${i}`;
      bigUnanswered.push(
        callRec(id, bPrev, `bid-${i}-${pad16k}`, `bnm-${i}-${pad16k}`),
      );
      bPrev = id;
    }
    const bigPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(bigUnanswered)),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const hot = await collectHotRecords(bigPlan);
      const { callIds, responseIds } = collectHotCallAndResponseIds(hot);
      expect(callIds.size).toBeGreaterThan(0);
      expect(callIds.size).toBeLessThan(100);
      expect(responseIds).toEqual(callIds);
      expect(bigPlan.buildReport().diagnostics).toContainEqual({
        code: 'hot_tool_calls_truncated',
        count: 100 - callIds.size,
      });
    } finally {
      await bigPlan.close();
    }

    // 3. 1,100 parallel calls-first + 1,100 responses: overflow calls and their orphaned responses are both omitted.
    const parallelCount = MAX_HOT_OPEN_TOOL_CALLS_PER_TURN + 76;
    const parallel: Array<Record<string, unknown>> = [
      userRec('u-par', null, 'Parallel'),
    ];
    let pPrev = 'u-par';
    for (let i = 0; i < parallelCount; i += 1) {
      const aId = `pa-${i}`;
      parallel.push(callRec(aId, pPrev, `par-${i}`, 'read_file'));
      pPrev = aId;
    }
    for (let i = 0; i < parallelCount; i += 1) {
      const tId = `pt-${i}`;
      parallel.push(respRec(tId, pPrev, `par-${i}`, 'read_file', 'ok'));
      pPrev = tId;
    }
    const parallelPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(parallel)),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const hot = await collectHotRecords(parallelPlan);
      const { callIds, responseIds } = collectHotCallAndResponseIds(hot);
      expect(callIds.size).toBe(MAX_HOT_OPEN_TOOL_CALLS_PER_TURN);
      expect(responseIds).toEqual(callIds);
      expect(
        hot.filter((e) => e.record.uuid.startsWith('imp_close_')),
      ).toHaveLength(0);
      expect(parallelPlan.buildReport().diagnostics).toContainEqual({
        code: 'hot_tool_calls_truncated',
        count: 76,
      });
    } finally {
      await parallelPlan.close();
    }

    // 4. Oversized duplicate call-id update retains existing tracked call so it closes cleanly.
    const dupPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(
        toJsonl([
          userRec('u-dup', null, 'Dup'),
          callRec('a-dup-1', 'u-dup', 'dup-1', 'ok_tool'),
          callRec(
            'a-dup-2',
            'a-dup-1',
            'dup-1',
            'N'.repeat(MAX_HOT_OPEN_TOOL_CALLS_BYTES),
          ),
        ]),
      ),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const hot = await collectHotRecords(dupPlan);
      const { callIds, responseIds } = collectHotCallAndResponseIds(hot);
      expect([...callIds]).toEqual(['dup-1']);
      expect(responseIds).toEqual(callIds);
      const closure = hot.find((e) =>
        e.record.uuid.startsWith('imp_close_'),
      )!.record;
      expect(closure.message?.parts?.[0]?.functionResponse?.name).toBe(
        'ok_tool',
      );
      expect(dupPlan.buildReport().diagnostics).toContainEqual({
        code: 'hot_tool_calls_truncated',
        count: 1,
      });
    } finally {
      await dupPlan.close();
    }

    // 4b. Empty-name valid-id call still stays paired even after a turn overflow.
    const emptyNamePlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(
        toJsonl([
          userRec('u-en', null, 'Empty name'),
          callRec('a-en-1', 'u-en', 'valid-1', ''),
          callRec(
            'a-en-2',
            'a-en-1',
            'huge-en',
            'H'.repeat(MAX_HOT_OPEN_TOOL_CALLS_BYTES),
          ),
          respRec('tr-en-1', 'a-en-2', 'valid-1', '', 'ok'),
        ]),
      ),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const hot = await collectHotRecords(emptyNamePlan);
      const { callIds, responseIds } = collectHotCallAndResponseIds(hot);
      expect([...callIds]).toEqual(['valid-1']);
      expect(responseIds).toEqual(callIds);
    } finally {
      await emptyNamePlan.close();
    }

    // 5. Control: > MAX_HOT_OPEN_TOOL_CALLS_PER_TURN sequential answered calls never overflow.
    const answered: Array<Record<string, unknown>> = [
      userRec('u-ans', null, 'Many answered'),
    ];
    let aPrev = 'u-ans';
    for (let i = 0; i < MAX_HOT_OPEN_TOOL_CALLS_PER_TURN + 50; i += 1) {
      const aId = `aa-${i}`;
      const tId = `at-${i}`;
      answered.push(
        callRec(aId, aPrev, `ans-${i}`, 'read_file', { path: 'a.ts' }),
        respRec(tId, aId, `ans-${i}`, 'read_file', 'ok'),
      );
      aPrev = tId;
    }
    const answeredPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(toJsonl(answered)),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const hot = await collectHotRecords(answeredPlan);
      const { callIds, responseIds } = collectHotCallAndResponseIds(hot);
      expect(callIds.size).toBe(MAX_HOT_OPEN_TOOL_CALLS_PER_TURN + 50);
      expect(responseIds).toEqual(callIds);
      expect(
        hot.filter((e) => e.record.uuid.startsWith('imp_close_')),
      ).toHaveLength(0);
      expect(
        answeredPlan
          .buildReport()
          .diagnostics.some((d) => d.code === 'hot_tool_calls_truncated'),
      ).toBe(false);
    } finally {
      await answeredPlan.close();
    }
  });

  it('merges per-turn dangling checkpoints across cold/hot resumes and rejects ambiguous scalars', async () => {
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
      expect(fullBatches[0]!.closedDanglingToolCallsByTurn).toEqual({ 0: 1 });
      expect(fullBatches[1]!.closedDanglingToolCallsByTurn).toEqual({});
      expect(full.buildReport().closedDanglingToolCalls).toBe(2);

      await collectPublicBatches(resumed, 1);
      await collectHotRecords(resumed);
      expect(
        resumed.buildReport({
          truncatedDisplayItems: fullBatches[0]!.truncatedDisplayItems,
          truncatedDisplayTurns: fullBatches[0]!.truncatedDisplayTurns,
          closedDanglingToolCalls: fullBatches[0]!.closedDanglingToolCalls,
          closedDanglingToolCallsByTurn:
            fullBatches[0]!.closedDanglingToolCallsByTurn,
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

    // Case 3: disjoint cold public (turn 0 = 1) + hot-only prior (turn 1 = 1), resumed at batch 2.
    const disjointJsonl = toJsonl([
      ...makeLateCall('du0', null, 'da0', 'dc0', 0),
      ...makeLateCall('du1', 'da0', 'da1', 'dc1', 4_000),
      userRec('du2', 'da1', 'final'),
      assistantRec('da2', 'du2', 'done'),
    ]);
    const disjointOpts = { ...opts, hotJournalMaxTurns: 2 };
    const fullDisjoint = await planManagedSessionJsonlImport(
      createBufferJsonlSource(disjointJsonl),
      disjointOpts,
    );
    const resumedDisjoint = await planManagedSessionJsonlImport(
      createBufferJsonlSource(disjointJsonl),
      disjointOpts,
    );
    try {
      const fullBatches = await collectPublicBatches(fullDisjoint);
      await collectHotRecords(fullDisjoint);
      expect(fullDisjoint.hotStartTurnIndex).toBe(1);
      expect(fullBatches.map((b) => b.closedDanglingToolCallsByTurn)).toEqual([
        { 0: 1 },
        {},
        {},
      ]);
      expect(fullDisjoint.buildReport().closedDanglingToolCalls).toBe(2);

      await collectPublicBatches(resumedDisjoint, 2);
      await collectHotRecords(resumedDisjoint);
      // Ambiguous scalar-only prior must reject instead of silently undercounting as 1.
      let scalarErr: unknown;
      try {
        resumedDisjoint.buildReport({
          truncatedDisplayItems:
            fullBatches[0]!.truncatedDisplayItems +
            fullBatches[1]!.truncatedDisplayItems,
          truncatedDisplayTurns:
            fullBatches[0]!.truncatedDisplayTurns +
            fullBatches[1]!.truncatedDisplayTurns,
          closedDanglingToolCalls: 1,
        });
      } catch (err) {
        scalarErr = err;
      }
      expect(scalarErr).toBeInstanceOf(ManagedSessionJsonlImportError);
      expect((scalarErr as ManagedSessionJsonlImportError).code).toBe(
        'invalid_import_options',
      );

      expect(
        resumedDisjoint.buildReport({
          truncatedDisplayItems:
            fullBatches[0]!.truncatedDisplayItems +
            fullBatches[1]!.truncatedDisplayItems,
          truncatedDisplayTurns:
            fullBatches[0]!.truncatedDisplayTurns +
            fullBatches[1]!.truncatedDisplayTurns,
          closedDanglingToolCallsByTurn: {
            ...fullBatches[0]!.closedDanglingToolCallsByTurn,
            ...fullBatches[1]!.closedDanglingToolCallsByTurn,
          },
        }),
      ).toEqual(fullDisjoint.buildReport());
    } finally {
      await fullDisjoint.close();
      await resumedDisjoint.close();
    }
  });

  it('namespaces hashed vs literal sha256 tool call IDs, detaches stripped displayText, and keeps later small turn inputs', async () => {
    const bigId = `call_${'z'.repeat(512)}`;
    const collidingLiteralId = `sha256:${createHash('sha256').update(bigId).digest('hex')}`;
    const longMime = `application/${'a'.repeat(80)}`;
    const paddedPrompt = 'p'.repeat(65_410);
    const jsonl = toJsonl([
      rawRec({
        uuid: 'u-mix',
        parentUuid: null,
        type: 'user',
        message: {
          role: 'user',
          parts: [
            { text: 'ignored raw' },
            { inlineData: { mimeType: longMime, data: 'AA==' } },
            { inlineData: { mimeType: 'image/png', data: 'AA==' } },
          ],
        },
        systemPayload: {
          hookContext: 'ctx',
          displayText: `${paddedPrompt}\n\n@attachment:///att_large_token`,
          attachmentReferences: [
            { type: 'resource', attachmentId: 'att_large_token' },
          ],
        },
      }),
      rawRec({
        uuid: 'a-mix',
        parentUuid: 'u-mix',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: bigId, name: 'tool_big', args: {} } },
            {
              functionCall: {
                id: collidingLiteralId,
                name: 'tool_lit',
                args: {},
              },
            },
          ],
        },
      }),
      rawRec({
        uuid: 'tr-mix',
        parentUuid: 'a-mix',
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: bigId,
                name: 'tool_big',
                response: { output: 'only big answered' },
              },
            },
          ],
        },
      }),
    ]);

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const batches = await collectPublicBatches(plan);
      const turn = batches[0]!.turns[0]!;
      // Stripped attachment suffix does not leak into turn input, and the smaller second attachment still fits.
      expect(turn.input).toHaveLength(2);
      expect(turn.input[0]).toEqual({ type: 'text', text: paddedPrompt });
      expect(turn.input[1]).toEqual({
        type: 'image',
        mimeType: 'image/png',
        omittedOnImport: true,
      });

      const toolMsgs = batches[0]!.messages.filter(
        (m) => m.type === 'tool_call',
      );
      expect(toolMsgs).toHaveLength(2);
      expect(toolMsgs[0]!.status).toBe('completed');
      expect(batches[0]!.toolDetails[toolMsgs[0]!.itemId]!.output).toBe(
        'only big answered',
      );
      expect(toolMsgs[1]!.status).toBe('cancelled');
      expect(batches[0]!.closedDanglingToolCalls).toBe(1);
    } finally {
      await plan.close();
    }
  });

  it('reads single oversized turns in bounded Pass 2 sub-windows and avoids RFC-4122 UUID hash collisions', async () => {
    // 1. Sub-turn Pass 2 read window check (~5 MiB single turn must take >= 3 Pass 2 reads).
    const body = 'W'.repeat(256 * 1024);
    const records: Array<Record<string, unknown>> = [
      userRec('u-win', null, 'Large single turn'),
    ];
    let prev = 'u-win';
    for (let i = 0; i < 20; i += 1) {
      const id = `aw-${i}`;
      records.push(assistantRec(id, prev, body));
      prev = id;
    }
    const baseSource = createBufferJsonlSource(toJsonl(records));
    let pass2Reads = 0;
    let counting = false;
    const spySource: JsonlByteSource = {
      openStream(range) {
        if (counting) pass2Reads += 1;
        return baseSource.openStream(range);
      },
      readRange(start, length) {
        if (counting) pass2Reads += 1;
        return baseSource.readRange!(start, length);
      },
    };
    const plan = await planManagedSessionJsonlImport(spySource, {
      targetSessionId: TARGET_SESSION_ID,
      cwd: '/w',
    });
    try {
      counting = true;
      await collectPublicBatches(plan);
      const publicReads = pass2Reads;
      pass2Reads = 0;
      await collectHotRecords(plan);
      const hotReads = pass2Reads;
      expect(publicReads).toBeGreaterThanOrEqual(3);
      expect(hotReads).toBeGreaterThanOrEqual(3);
    } finally {
      await plan.close();
    }

    // 2. Crafted RFC-4122 UUIDs with w0 === w1 and w2 === w3 === 0 must not degrade UuidIndexTable.
    const table = new UuidIndexTable();
    const uuids: string[] = [];
    for (let i = 0; i < 20_000; i += 1) {
      const hex = i.toString(16).padStart(8, '0');
      uuids.push(`${hex}-${hex.slice(0, 4)}-${hex.slice(4)}-0000-000000000000`);
    }
    for (let i = 0; i < uuids.length; i += 1) {
      table.upsert(uuids[i]!, i);
    }
    let mismatches = 0;
    for (let i = 0; i < uuids.length; i += 1) {
      if (table.lookupFirstIdx(uuids[i]!) !== i) mismatches += 1;
    }
    expect(mismatches).toBe(0);
    // A colliding XOR hash forms a single 20,000-slot cluster; well-mixed keys stay well under 256.
    expect(table.maxClusterLength()).toBeLessThan(256);
    // clear() must leave lookup/upsert safe to reuse without spinning.
    table.clear();
    expect(table.maxClusterLength()).toBe(0);
    expect(table.lookupFirstIdx(uuids[0]!)).toBe(-1);
    table.upsert(uuids[0]!, 42);
    expect(table.lookupFirstIdx(uuids[0]!)).toBe(42);
    table.clear();
  });
});
