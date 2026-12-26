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
import { CompressionStatus } from '../../core/compression-status.js';
import { Storage } from '../../config/storage.js';
import type { ChatCompressionRecordPayload } from '../../services/chatRecordingService.js';
import { LocalJsonlManagedSessionJournalStore } from '../local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from '../managed-session-authority.js';
import { ManagedSessionRecordSink } from '../managed-session-record-sink.js';
import { LocalManagedSessionResourceStore } from '../managed-session-resources.js';
import type { ManagedSessionDurableRef } from '../managed-session-records.js';
import {
  createBufferJsonlSource,
  createFileJsonlSource,
  deterministicPromptId,
  deterministicTurnId,
  MAX_IMPORTED_MESSAGE_BYTES,
  planManagedSessionJsonlImport,
  type ImportedHotJournalRecord,
  type ImportedPublicBatch,
  type JsonlByteSource,
} from './managed-session-jsonl-import.js';

const TARGET_SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const SOURCE_SESSION_ID = '11111111-2222-4333-8444-555555555555';
const DIGEST = 'a'.repeat(64);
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
  },
): Record<string, unknown> {
  return {
    sessionId: SOURCE_SESSION_ID,
    timestamp: '2026-12-20T10:00:00.000Z',
    type: 'user',
    cwd: '/legacy/local/path',
    version: '0.30.0',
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
  plan: Awaited<ReturnType<typeof planManagedSessionJsonlImport>>,
  startBatchIndex?: number,
): Promise<ImportedPublicBatch[]> {
  const out: ImportedPublicBatch[] = [];
  for await (const batch of plan.streamPublicBatches({ startBatchIndex })) {
    out.push(batch);
  }
  return out;
}

async function collectHotRecords(
  plan: Awaited<ReturnType<typeof planManagedSessionJsonlImport>>,
  startRecordIndex?: number,
): Promise<ImportedHotJournalRecord[]> {
  const out: ImportedHotJournalRecord[] = [];
  for await (const entry of plan.streamHotJournalRecords({
    startRecordIndex,
  })) {
    out.push(entry);
  }
  return out;
}

async function createManagedSinkHarness(
  sessionId = TARGET_SESSION_ID,
): Promise<{
  sink: ManagedSessionRecordSink;
  authority: LocalManagedSessionAuthority;
  resources: LocalManagedSessionResourceStore;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-import-sink-'));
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
  const defRef: ManagedSessionDurableRef = {
    resourceId: 'res-def',
    kind: 'managed-definition',
    schemaVersion: 1,
    byteLength: 4,
    digest: DIGEST,
  };
  const rootRef: ManagedSessionDurableRef = {
    resourceId: 'res-root',
    kind: 'managed-root',
    schemaVersion: 1,
    byteLength: 4,
    digest: DIGEST,
  };
  const authority = await LocalManagedSessionAuthority.open({
    journal: LocalJsonlManagedSessionJournalStore.fromLease(lease, sessionKey),
    sessionKey,
    cwd: projectRoot,
    version: '0.31.0',
    resources,
    create: {
      definitionRef: defRef,
      rootSnapshotRef: rootRef,
      createdBy: 'daemon',
    },
  });
  const activationId = `act-import-${sessionId}`;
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
        occurredAt: Date.parse('2026-12-20T10:00:00.000Z'),
        payload: {
          activationId,
          epoch: 1,
          workerId: 'import-worker-1',
          subject: {
            type: 'activation',
            scopeId: activationId,
            activationId,
            epoch: 1,
          },
          phase: 'active',
          leaseDurationMs: 60_000,
          expiresAt: Date.parse('2026-12-20T10:01:00.000Z'),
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
  return { sink, authority, resources };
}

describe('managed-session-jsonl-import', () => {
  it('imports a multi-turn transcript with reasoning, tool calls, shell_result, and custom_title into a real ManagedSessionRecordSink', async () => {
    const jsonl = toJsonl([
      {
        ...userRec('u1', null, 'Inspect README and run tests'),
        timestamp: '2026-12-20T10:00:00.000Z',
      },
      rawRec({
        uuid: 'a1',
        parentUuid: 'u1',
        type: 'assistant',
        timestamp: '2026-12-20T10:00:01.000Z',
        message: {
          role: 'model',
          parts: [
            { text: 'Checking files first.', thought: true },
            { text: 'Let me run a shell command.' },
            {
              functionCall: {
                id: 'call-1',
                name: 'run_shell_command',
                args: {
                  command: 'npm test',
                  directory: '/workspace',
                  timeout: 30000,
                  secretExtra: 'should-be-filtered',
                },
              },
            },
            {
              functionCall: {
                id: 'call-big',
                name: 'custom_tool',
                args: { huge: 'x'.repeat(5000) },
              },
            },
          ],
        },
      }),
      rawRec({
        uuid: 'tr1',
        parentUuid: 'a1',
        type: 'tool_result',
        timestamp: '2026-12-20T10:00:02.000Z',
        toolCallResult: {
          callId: 'call-1',
          status: 'success',
          resultDisplay: {
            type: 'shell_result',
            version: 1,
            text: 'all green',
            output: 'all green',
            directory: '/workspace',
            exitCode: 0,
            signal: null,
            pid: 42,
            error: null,
            outcome: 'completed',
            notices: ['ok'],
            truncated: false,
            outputFiles: [],
          },
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'run_shell_command',
                response: { output: 'all green' },
              },
            },
            {
              functionResponse: {
                id: 'call-big',
                name: 'custom_tool',
                response: { output: 'big done' },
              },
            },
          ],
        },
      }),
      {
        ...assistantRec('a2', 'tr1', 'All tests passed!'),
        timestamp: '2026-12-20T10:00:03.000Z',
      },
      rawRec({
        uuid: 'ct1',
        parentUuid: 'a2',
        type: 'system',
        subtype: 'custom_title',
        timestamp: '2026-12-20T10:00:04.000Z',
        systemPayload: {
          customTitle: 'CI Repair Session',
          titleSource: 'manual',
        },
      }),
    ]);

    const sha = createHash('sha256').update(jsonl, 'utf8').digest('hex');
    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl, 128),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/cloud/workspace',
        expectedSha256: sha,
      },
    );
    try {
      expect(plan.sourceSha256).toBe(sha);
      expect(plan.sourceSessionId).toBe(SOURCE_SESSION_ID);
      expect(plan.resolvedTitle).toBe('CI Repair Session');
      expect(plan.hotBoundaryKind).toBe('full_history');
      expect(plan.totalTurns).toBe(1);

      const batches = await collectPublicBatches(plan);
      expect(batches).toHaveLength(1);
      const batch = batches[0]!;
      expect(batch.turns).toHaveLength(1);
      expect(batch.turns[0]!.turnId).toBe(deterministicTurnId(0));
      expect(batch.turns[0]!.promptId).toBe(
        deterministicPromptId(TARGET_SESSION_ID, 0),
      );
      expect(batch.turns[0]!.promptId.length).toBeLessThanOrEqual(64);
      expect(batch.turns[0]!.status).toBe('COMPLETED');

      const toolMsgs = batch.messages.filter((m) => m.type === 'tool_call');
      expect(toolMsgs).toHaveLength(2);
      const shellDetails = batch.toolDetails[toolMsgs[0]!.itemId]!;
      expect(shellDetails.inputStatus).toBe('available');
      expect(shellDetails.input).toEqual({
        command: 'npm test',
        directory: '/workspace',
        timeout: 30000,
      });
      expect(shellDetails.shellResult?.exitCode).toBe(0);
      expect(shellDetails.output).toBe('all green');

      const bigDetails = batch.toolDetails[toolMsgs[1]!.itemId]!;
      expect(bigDetails.inputStatus).toBe('too_large');
      expect(bigDetails.input).toBeNull();

      const assistantMsgs = batch.messages.filter(
        (m) => m.role === 'assistant' && m.type === 'message',
      );
      expect(assistantMsgs).toHaveLength(2);
      expect(assistantMsgs[0]!.parts.map((p) => p.type)).toEqual([
        'reasoning',
        'output_text',
      ]);
      expect(assistantMsgs[1]!.parts[0]!.text).toBe('All tests passed!');

      // Feed hot journal records directly into real LocalManagedSessionAuthority + ManagedSessionRecordSink.
      const hotEntries = await collectHotRecords(plan);
      const { sink, authority } = await createManagedSinkHarness();
      for (const entry of hotEntries) {
        expect(entry.record.sessionId).toBe(TARGET_SESSION_ID);
        expect(sink.canCarry(entry.record)).toBe(true);
        await sink.write(entry.record);
      }

      const settledTurns = authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .filter((ev) => ev.kind === 'turn.settled')
        .map((ev) => ev.payload['turnId']);
      expect(settledTurns).toEqual([
        deterministicPromptId(TARGET_SESSION_ID, 0),
      ]);

      const modelHistory = await sink.projectModelHistory();
      expect(modelHistory.apiHistory).toHaveLength(4);
      expect(modelHistory.apiHistory[0]!.role).toBe('user');
      expect(modelHistory.apiHistory[3]!.parts?.[0]).toEqual({
        text: 'All tests passed!',
      });

      const report = plan.buildReport();
      expect(report.hotTurns).toBe(1);
      expect(report.coldTurns).toBe(0);
      expect(report.closedDanglingToolCalls).toBe(0);
    } finally {
      await plan.close();
    }
  });

  it('recovers UTF-8 BOM, glued }{ lines, duplicate UUID fragments, bad tail, and rejects SHA mismatch', async () => {
    const r1 = userRec('u1', null, 'Hello');
    const r2a = {
      ...assistantRec('a1', 'u1', 'Part 1 '),
      promptId: 'stale-source-prompt',
    };
    const r2b = assistantRec('a1', 'u1', 'Part 2');
    const content = `\uFEFF${JSON.stringify(r1)}${JSON.stringify(r2a)}\r\n\r\n${JSON.stringify(r2b)}\n{"uuid":"broken-tail"`;

    await expect(
      planManagedSessionJsonlImport(createBufferJsonlSource(content), {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        expectedSha256: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({
      name: 'ManagedSessionJsonlImportError',
      code: 'source_digest_mismatch',
    });

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(content, 17),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const batches = await collectPublicBatches(plan);
      const assistant = batches[0]!.messages.find(
        (m) => m.role === 'assistant',
      );
      expect(assistant?.parts[0]?.text).toBe('Part 1 Part 2');
      const hot = await collectHotRecords(plan);
      const hotAssistant = hot.find((e) => e.record.type === 'assistant')!;
      expect(hotAssistant.record.promptId).toBeUndefined();
      const report = plan.buildReport();
      expect(report.skippedMalformedLines).toBe(1);
      expect(report.activeRecords).toBe(2);
    } finally {
      await plan.close();
    }
  });

  it('prunes abandoned rewind branches, truncates at session_clear, and breaks parent cycles safely', async () => {
    const jsonl = toJsonl([
      userRec('old-u', null, 'Before clear'),
      rawRec({
        uuid: 'clear-1',
        parentUuid: 'old-u',
        type: 'system',
        subtype: 'session_clear',
      }),
      userRec('u1', 'clear-1', 'Root after clear'),
      assistantRec('abandoned-a', 'u1', 'Abandoned branch'),
      assistantRec('kept-a', 'u1', 'Active branch reply'),
    ]);

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      const batches = await collectPublicBatches(plan);
      expect(batches[0]!.turns).toHaveLength(1);
      const texts = batches[0]!.messages.flatMap((m) =>
        m.parts.map((p) => p.text),
      );
      expect(texts).toEqual(['Root after clear', 'Active branch reply']);
      const report = plan.buildReport();
      expect(report.droppedBranchRecords).toBe(3); // old-u, clear-1, abandoned-a
    } finally {
      await plan.close();
    }

    const cyclic = toJsonl([
      userRec('u-cyc', 'a-cyc', 'Loop start'),
      assistantRec('a-cyc', 'u-cyc', 'Loop reply'),
    ]);
    const cycPlan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(cyclic),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      expect(cycPlan.buildReport().diagnostics).toContainEqual({
        code: 'parent_cycle_detected',
        count: 1,
      });
    } finally {
      await cycPlan.close();
    }
  });

  it('closes dangling functionCalls and synthesizes turn_result settlement for Hosted Harness', async () => {
    const jsonl = toJsonl([
      userRec('u1', null, 'Run tool'),
      rawRec({
        uuid: 'a1',
        parentUuid: 'u1',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'orphan-call',
                name: 'read_file',
                args: { path: 'a.ts' },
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
      const toolMsg = batches[0]!.messages.find((m) => m.type === 'tool_call')!;
      expect(toolMsg.status).toBe('cancelled');
      const danglingDetails = batches[0]!.toolDetails[toolMsg.itemId]!;
      expect(danglingDetails.resultStatus).toBe('unavailable');
      expect(danglingDetails.error).toContain(
        'did not complete before session import',
      );
      expect(batches[0]!.closedDanglingToolCalls).toBe(1);

      const hot = await collectHotRecords(plan);
      expect(
        hot.map((e) => `${e.record.type}:${e.record.subtype ?? ''}`),
      ).toEqual(['user:', 'assistant:', 'tool_result:', 'system:turn_result']);
      const syntheticClose = hot[2]!.record;
      expect(syntheticClose.message?.parts?.[0]?.functionResponse?.id).toBe(
        'orphan-call',
      );
      expect(plan.buildReport().closedDanglingToolCalls).toBe(1);

      const { sink } = await createManagedSinkHarness();
      for (const entry of hot) {
        await sink.write(entry.record);
      }
      const { apiHistory } = await sink.projectModelHistory();
      expect(apiHistory).toHaveLength(3);
      expect(apiHistory[2]!.parts?.[0]?.functionResponse?.id).toBe(
        'orphan-call',
      );
    } finally {
      await plan.close();
    }
  });

  it('splits cold and hot turns at last valid chat_compression and strips stale promptIds', async () => {
    const jsonl = toJsonl([
      userRec('u1', null, 'Cold turn 1'),
      rawRec({
        uuid: 'a1',
        parentUuid: 'u1',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'cold-call',
                name: 'read_file',
                args: { file_path: 'cold.ts' },
              },
            },
          ],
        },
      }),
      rawRec({
        uuid: 'tr1',
        parentUuid: 'a1',
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'cold-call',
                name: 'read_file',
                response: { output: 'cold content' },
              },
            },
          ],
        },
      }),
      userRec('u2', 'tr1', 'Cold turn 2'),
      assistantRec('a2', 'u2', 'Cold answer 2'),
      rawRec({
        uuid: 'cmp1',
        parentUuid: 'a2',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          info: {
            originalTokenCount: 50000,
            newTokenCount: 2000,
            compressionStatus: CompressionStatus.COMPRESSED,
          },
          compressedHistory: [
            { role: 'user', parts: [{ text: 'Summary of cold turns 1-2' }] },
            { role: 'model', parts: [{ text: 'Acknowledged summary' }] },
          ],
          promptIds: ['stale-source-prompt-1', 'stale-source-prompt-2'],
        },
      }),
      userRec('u3', 'cmp1', 'Hot turn 3'),
      assistantRec('a3', 'u3', 'Hot answer 3'),
    ]);

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      { targetSessionId: TARGET_SESSION_ID, cwd: '/w' },
    );
    try {
      expect(plan.hotBoundaryKind).toBe('source_chat_compression');
      expect(plan.hotStartTurnIndex).toBe(2);
      expect(plan.totalTurns).toBe(3);

      // Public layer retains ALL 3 turns including cold tool details.
      const batches = await collectPublicBatches(plan);
      expect(batches[0]!.turns).toHaveLength(3);
      const coldToolMsg = batches[0]!.messages.find(
        (m) => m.type === 'tool_call',
      )!;
      expect(batches[0]!.toolDetails[coldToolMsg.itemId]!.output).toBe(
        'cold content',
      );

      // Hot journal starts with normalized chat_compression (promptIds stripped) + Turn 3 only.
      const hot = await collectHotRecords(plan);
      expect(
        hot.map((e) => `${e.record.type}:${e.record.subtype ?? ''}`),
      ).toEqual([
        'system:chat_compression',
        'user:',
        'assistant:',
        'system:turn_result',
      ]);
      const compactionPayload = hot[0]!.record
        .systemPayload as ChatCompressionRecordPayload;
      expect(compactionPayload.promptIds).toBeUndefined();
      expect(compactionPayload.summaryPrefixLength).toBe(2);

      const { sink } = await createManagedSinkHarness();
      for (const entry of hot) {
        await sink.write(entry.record);
      }
      const { apiHistory } = await sink.projectModelHistory();
      expect(apiHistory.map((c) => c.parts?.[0]?.text)).toEqual([
        'Summary of cold turns 1-2',
        'Acknowledged summary',
        'Hot turn 3',
        'Hot answer 3',
      ]);

      const report = plan.buildReport();
      expect(report.coldTurns).toBe(2);
      expect(report.hotTurns).toBe(1);
      expect(report.diagnostics).toContainEqual({
        code: 'cold_turns_excluded_from_private_journal',
        count: 2,
      });
    } finally {
      await plan.close();
    }
  });

  it('falls back to bounded_tail_window, bounds oversized hot tool_result and >2 MiB display message', async () => {
    const hugeDisplayText = 'A'.repeat(MAX_IMPORTED_MESSAGE_BYTES + 200_000);
    const hugeToolOutput = 'B'.repeat(20_000);
    const jsonl = toJsonl([
      userRec('u1', null, 'Turn 1'),
      assistantRec('a1', 'u1', 'Reply 1'),
      userRec('u2', 'a1', '\u0000'.repeat(20_000)),
      rawRec({
        uuid: 'a2',
        parentUuid: 'u2',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            { text: hugeDisplayText },
            {
              functionCall: {
                id: 'big-tr',
                name: 'bash',
                args: { cmd: 'cat' },
              },
            },
          ],
        },
      }),
      rawRec({
        uuid: 'tr2',
        parentUuid: 'a2',
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'big-tr',
                name: 'bash',
                response: { output: hugeToolOutput, stderr: hugeToolOutput },
              },
            },
            { inlineData: { mimeType: 'image/png', data: 'C'.repeat(20_000) } },
          ],
        },
      }),
    ]);

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        hotJournalMaxTurns: 1,
        maxHotToolResultBytes: 6_000,
      },
    );
    try {
      expect(plan.hotBoundaryKind).toBe('bounded_tail_window');
      expect(plan.hotStartTurnIndex).toBe(1);

      const batches = await collectPublicBatches(plan);
      const turn2 = batches[0]!.turns.find(
        (t) => t.turnId === deterministicTurnId(1),
      )!;
      expect(
        Buffer.byteLength(JSON.stringify(turn2.input), 'utf8'),
      ).toBeLessThanOrEqual(64 * 1024);
      const hugeMsg = batches[0]!.messages.find(
        (m) =>
          m.turnId === deterministicTurnId(1) &&
          m.role === 'assistant' &&
          m.type === 'message',
      )!;
      expect(
        Buffer.byteLength(JSON.stringify(hugeMsg.parts), 'utf8'),
      ).toBeLessThanOrEqual(MAX_IMPORTED_MESSAGE_BYTES);
      expect(hugeMsg.parts[0]!.text).toContain('exceeded 2 MiB display limit');

      const hot = await collectHotRecords(plan);
      expect(hot[0]!.record.subtype).toBe('chat_compression');
      const hotToolResult = hot.find(
        (e) => e.record.type === 'tool_result',
      )!.record;
      expect(
        Buffer.byteLength(JSON.stringify(hotToolResult), 'utf8'),
      ).toBeLessThanOrEqual(6_000);
      const hotOutput = (
        hotToolResult.message?.parts?.[0]?.functionResponse?.response as Record<
          string,
          unknown
        >
      )['output'] as string;
      expect(hotOutput).toContain(
        '[truncated on import; full output in public transcript]',
      );

      const { sink } = await createManagedSinkHarness();
      for (const entry of hot) {
        await sink.write(entry.record);
      }

      const report = plan.buildReport();
      expect(report.truncatedDisplayItems).toBe(1);
      expect(report.coldTurns).toBe(1);
      expect(report.hotTurns).toBe(1);
    } finally {
      await plan.close();
    }
  });

  it('skips oversized lines without OOM, skips unsupported subtypes, and enforces record/empty limits', async () => {
    const oversizedLine = `${JSON.stringify(
      assistantRec('too-big', 'u1', 'Z'.repeat(4096)),
    )}\n`;
    const sys = (uuid: string, parentUuid: string, subtype: string) =>
      rawRec({ uuid, parentUuid, type: 'system', subtype, systemPayload: {} });
    const jsonl =
      `${JSON.stringify(userRec('u1', null, 'Keep me'))}\n` +
      oversizedLine +
      toJsonl([
        sys('fh1', 'u1', 'file_history_snapshot'),
        sys('mem1', 'fh1', 'memory_catalog_snapshot'),
        sys('perm1', 'mem1', 'permission_context_snapshot'),
        sys('art1', 'perm1', 'session_artifact_event'),
        assistantRec('a1', 'perm1', 'Still works!'),
      ]);

    const plan = await planManagedSessionJsonlImport(
      createBufferJsonlSource(jsonl, 64),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        maxLineBytes: 1024,
      },
    );
    try {
      const hot = await collectHotRecords(plan);
      expect(hot.map((e) => e.record.uuid)).toEqual([
        'u1',
        'a1',
        `imp_result_${deterministicTurnId(0)}`,
      ]);
      const report = plan.buildReport();
      expect(report.skippedOversizedLines).toBe(1);
      expect(report.skippedUnsupportedRecords).toBe(4);
      expect(report.diagnostics).toEqual(
        expect.arrayContaining([
          { code: 'oversized_line_skipped', count: 1 },
          ...[
            'file_history_snapshot',
            'memory_catalog_snapshot',
            'permission_context_snapshot',
            'session_artifact_event',
          ].map((subtype) => ({
            code: 'unsupported_subtype_skipped',
            subtype,
            count: 1,
          })),
        ]),
      );
    } finally {
      await plan.close();
    }

    // maxRecords guard
    await expect(
      planManagedSessionJsonlImport(createBufferJsonlSource(jsonl), {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        maxRecords: 2,
      }),
    ).rejects.toMatchObject({
      name: 'ManagedSessionJsonlImportError',
      code: 'import_record_limit_exceeded',
    });

    // Empty / unsupported-only transcript
    const onlyUnsupported = toJsonl([
      rawRec({
        uuid: 's1',
        parentUuid: null,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {},
      }),
    ]);
    await expect(
      planManagedSessionJsonlImport(createBufferJsonlSource(onlyUnsupported), {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
      }),
    ).rejects.toMatchObject({
      name: 'ManagedSessionJsonlImportError',
      code: 'empty_import_transcript',
    });
  });

  it('spills large index to disk, supports stream-only Pass 2 with reusable buffers, and resumes deterministically from checkpoints', async () => {
    const records: Array<Record<string, unknown>> = [];
    let prev: string | null = null;
    for (let i = 0; i < 6; i++) {
      const u = `u-${i}`;
      const a = `a-${i}`;
      records.push(
        userRec(u, prev, `Prompt ${i}`),
        i === 0
          ? rawRec({
              uuid: a,
              parentUuid: u,
              type: 'assistant',
              message: {
                role: 'model',
                parts: [
                  { text: `Answer ${i}` },
                  {
                    functionCall: {
                      id: 'dangling-0',
                      name: 'read_file',
                      args: { path: 'x.ts' },
                    },
                  },
                ],
              },
            })
          : assistantRec(a, u, `Answer ${i}`),
      );
      prev = a;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-import-file-'));
    tempDirs.add(dir);
    const filePath = path.join(dir, 'session.jsonl');
    const jsonl = toJsonl(records);
    await fs.writeFile(filePath, jsonl, 'utf8');

    const filePlan = await planManagedSessionJsonlImport(
      createFileJsonlSource(filePath, 128),
      {
        targetSessionId: TARGET_SESSION_ID,
        cwd: '/w',
        inMemoryIndexLimit: 3,
        publicBatchTurns: 2,
      },
    );

    // Stream-only source (no `readRange`) that reuses a single scratch Uint8Array across yields.
    const fullBuf = Buffer.from(jsonl, 'utf8');
    const streamOnlySource: JsonlByteSource = {
      async *openStream(range) {
        const start = range ? Math.max(0, range.start) : 0;
        const end = range
          ? Math.min(fullBuf.byteLength, range.end + 1)
          : fullBuf.byteLength;
        const scratch = new Uint8Array(97);
        for (let pos = start; pos < end; pos += scratch.byteLength) {
          const len = Math.min(scratch.byteLength, end - pos);
          fullBuf.copy(scratch, 0, pos, pos + len);
          yield scratch.subarray(0, len);
        }
      },
    };
    const streamPlan = await planManagedSessionJsonlImport(streamOnlySource, {
      targetSessionId: TARGET_SESSION_ID,
      cwd: '/w',
      inMemoryIndexLimit: 3,
      publicBatchTurns: 2,
    });

    try {
      expect(filePlan.spilledIndexToDisk).toBe(true);
      expect(filePlan.publicBatchCount).toBe(3);

      const fileBatches = await collectPublicBatches(filePlan);
      const streamBatches = await collectPublicBatches(streamPlan);
      expect(streamBatches).toEqual(fileBatches);

      // Resume from batchIndex = 1 in a fresh plan and verify non-zero prior counts merge cleanly.
      expect(fileBatches[0]!.closedDanglingToolCalls).toBe(1);
      expect(fileBatches[0]!.closedDanglingToolCallsByTurn).toEqual({ 0: 1 });
      const resumedPlan = await planManagedSessionJsonlImport(
        createFileJsonlSource(filePath, 128),
        {
          targetSessionId: TARGET_SESSION_ID,
          cwd: '/w',
          inMemoryIndexLimit: 3,
          publicBatchTurns: 2,
        },
      );
      try {
        const resumedBatches = await collectPublicBatches(resumedPlan, 1);
        expect(resumedBatches).toEqual(fileBatches.slice(1));
        expect(resumedPlan.buildReport().closedDanglingToolCalls).toBe(0);
        await collectHotRecords(resumedPlan, 4);
        expect(
          resumedPlan.buildReport({
            truncatedDisplayItems: fileBatches[0]!.truncatedDisplayItems,
            closedDanglingToolCalls: fileBatches[0]!.closedDanglingToolCalls,
            closedDanglingToolCallsByTurn:
              fileBatches[0]!.closedDanglingToolCallsByTurn,
          }),
        ).toEqual(filePlan.buildReport());
      } finally {
        await resumedPlan.close();
      }

      // Resume hot journal records from recordIndex = 4
      const allHot = await collectHotRecords(filePlan);
      const resumedHot = await collectHotRecords(streamPlan, 4);
      expect(resumedHot).toEqual(allHot.slice(4));
      expect(allHot.map((e) => e.record.uuid)).toEqual(
        (await collectHotRecords(streamPlan)).map((e) => e.record.uuid),
      );
    } finally {
      await filePlan.close();
      await streamPlan.close();
    }
  });
});
