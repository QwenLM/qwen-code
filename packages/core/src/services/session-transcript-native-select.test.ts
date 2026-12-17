/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeSessionTranscriptCursor,
  encodeSessionTranscriptSnapshot,
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptReader,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  setSessionTranscriptMaxAllReplayBytesForTest,
  setSessionTranscriptMaxLineBytesForTest,
  setSessionTranscriptSelectedLineReadHookForTest,
} from './session-transcript-reader.js';
import {
  isRustTranscriptSelectDisabled,
  setNativeTranscriptSelectModeHookForTest,
  setNativeTranscriptSelectSpawnForTest,
  type NativeTranscriptSelectModeEvent,
} from './session-transcript-native-select.js';

function line(record: Record<string, unknown>): string {
  return JSON.stringify(record);
}

import { resolveSessionScanner } from './session-scanner.js';

describe.skipIf(!resolveSessionScanner() || isRustTranscriptSelectDisabled())(
  'session-transcript-native-select parity and fail-closed fallbacks',
  () => {
    let tmpRoot: string;
    let workspaceDir: string;
    let runtimeDir: string;
    let reader: SessionTranscriptReader;

    beforeEach(async () => {
      resetSessionTranscriptIndexCacheForTest();
      tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-native-select-'));
      workspaceDir = path.join(tmpRoot, 'ws');
      runtimeDir = path.join(tmpRoot, 'runtime');
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(runtimeDir, { recursive: true });
      reader = new SessionTranscriptReader(
        workspaceDir,
        undefined,
        runtimeDir,
        {
          allowPersistedIndexCache: false,
        },
      );
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      resetSessionTranscriptIndexCacheForTest();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    async function writeTranscript(
      sessionId: string,
      lines: readonly string[],
    ): Promise<string> {
      const filePath = reader.getSessionFilePath(sessionId);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const body = lines.length > 0 ? `${lines.join('\n')}\n` : '';
      await fs.writeFile(filePath, body, 'utf8');
      return filePath;
    }

    async function runDualTrack<T>(
      op: 'restore' | 'page',
      fn: () => Promise<T>,
    ): Promise<{
      rust: T;
      legacy: T;
      events: NativeTranscriptSelectModeEvent[];
    }> {
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
      const legacy = await fn();

      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '');
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));
      const rust = await fn();
      setNativeTranscriptSelectModeHookForTest(undefined);

      expect(events.some((e) => e.op === op && e.mode === 'rust')).toBe(true);
      return { rust, legacy, events };
    }

    it('matches legacy readRestoreProjection across compression, lastAssistant fallback, pending notifications, system metadata, goals, artifacts, telemetry, and branch points', async () => {
      const sid = '11111111-1111-4111-8111-000000000001';
      const ts = (sec: number) =>
        `2026-01-01T00:00:${String(sec).padStart(2, '0')}.000Z`;
      await writeTranscript(sid, [
        line({
          uuid: 'ee1',
          parentUuid: null,
          sessionId: sid,
          timestamp: ts(1),
          type: 'system',
          subtype: 'session_execution_engine',
          systemPayload: { version: 1, engine: 'legacy' },
        }),
        line({
          uuid: 'ps1',
          parentUuid: 'ee1',
          sessionId: sid,
          timestamp: ts(2),
          type: 'system',
          subtype: 'parent_session',
          systemPayload: { parentSessionId: 'parent-001' },
        }),
        line({
          uuid: 'ss1',
          parentUuid: 'ps1',
          sessionId: sid,
          timestamp: ts(3),
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'cli', sourceId: 'src-42' },
        }),
        line({
          uuid: 'sm1',
          parentUuid: 'ss1',
          sessionId: sid,
          timestamp: ts(4),
          type: 'system',
          subtype: 'session_model',
          systemPayload: {
            modelId: 'qwen3-coder-plus',
            authType: 'qwen-oauth',
          },
        }),
        line({
          uuid: 'am1',
          parentUuid: 'sm1',
          sessionId: sid,
          timestamp: ts(5),
          type: 'system',
          subtype: 'session_approval_mode',
          systemPayload: { approvalMode: 'auto-edit' },
        }),
        line({
          uuid: 'wm1',
          parentUuid: 'am1',
          sessionId: sid,
          timestamp: ts(6),
          type: 'system',
          subtype: 'session_workflow_mode',
          systemPayload: { enabled: true },
        }),
        line({
          uuid: 'attr1',
          parentUuid: 'wm1',
          sessionId: sid,
          timestamp: ts(7),
          type: 'system',
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: { version: 1, files: {} } },
        }),
        line({
          uuid: 'goal1',
          parentUuid: 'attr1',
          sessionId: sid,
          timestamp: ts(8),
          type: 'system',
          subtype: 'goal_state',
          systemPayload: {
            v: 2,
            cause: 'clear',
            snapshot: {
              v: 2,
              goal: null,
              activity: 'idle',
              clearedGoal: { goalId: 'g1', revision: 1, updatedAt: 1000 },
            },
          },
        }),
        line({
          uuid: 'notif-pending',
          parentUuid: 'goal1',
          sessionId: sid,
          timestamp: ts(9),
          type: 'user',
          subtype: 'notification',
          notificationAwaitingDelivery: true,
          systemPayload: { backgroundTask: { taskId: 'bg-pending' } },
          message: {
            role: 'user',
            parts: [{ text: '<task-notification>p</task-notification>' }],
          },
        }),
        line({
          uuid: 'notif-done',
          parentUuid: 'notif-pending',
          sessionId: sid,
          timestamp: ts(10),
          type: 'user',
          subtype: 'notification',
          notificationAwaitingDelivery: true,
          systemPayload: { backgroundTask: { taskId: 'bg-done' } },
          message: {
            role: 'user',
            parts: [{ text: '<task-notification>d</task-notification>' }],
          },
        }),
        line({
          uuid: 'deliv-done',
          parentUuid: 'notif-done',
          sessionId: sid,
          timestamp: ts(11),
          type: 'system',
          subtype: 'background_notification_delivery',
          systemPayload: { taskId: 'bg-done' },
        }),
        line({
          uuid: 'u1',
          parentUuid: 'deliv-done',
          sessionId: sid,
          timestamp: ts(12),
          type: 'user',
          promptId: `${sid}########1`,
          daemonPromptId: 'dp-1',
          message: { role: 'user', parts: [{ text: 'first prompt' }] },
        }),
        line({
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: sid,
          timestamp: ts(13),
          type: 'assistant',
          model: 'qwen-legacy-tail',
          usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 30 },
          message: { role: 'model', parts: [{ text: 'answer one' }] },
        }),
        line({
          uuid: 'art1',
          parentUuid: 'a1',
          sessionId: sid,
          timestamp: ts(14),
          type: 'system',
          subtype: 'session_artifact_event',
          systemPayload: {
            version: 1,
            kind: 'upsert',
            artifact: {
              id: 'art-1',
              kind: 'file',
              title: 'report',
              path: 'report.md',
              createdAt: 1000,
              updatedAt: 1000,
            },
          },
        }),
        line({
          uuid: 'comp1',
          parentUuid: 'a1',
          sessionId: sid,
          timestamp: ts(15),
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            compressedHistory: [
              { role: 'user', parts: [{ text: 'compressed summary' }] },
            ],
            info: {
              originalTokenCount: 500,
              newTokenCount: 80,
              newTokenCountIsEstimated: true,
            },
          },
        }),
        line({
          uuid: 'hook1',
          parentUuid: 'comp1',
          sessionId: sid,
          timestamp: ts(16),
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'hook_lifecycle',
              v: 1,
              kind: 'hook',
              executionId: 'ex-1',
              runtimeId: 'rt-1',
              sessionId: sid,
              promptId: `${sid}########2`,
              agentId: null,
              eventName: 'PreToolUse',
              hookType: 'command',
              source: 'project',
              name: 'check',
              startedAt: 100,
              phase: 'ended',
              endedAt: 110,
              durationMs: 10,
              outcome: 'success',
            },
          },
        }),
        line({
          uuid: 'u2',
          parentUuid: 'hook1',
          sessionId: sid,
          timestamp: ts(17),
          type: 'user',
          promptId: `${sid}########2`,
          message: { role: 'user', parts: [{ text: 'after compression' }] },
        }),
        line({
          uuid: 'a2-call',
          parentUuid: 'u2',
          sessionId: sid,
          timestamp: ts(18),
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ functionCall: { id: 'call-1', name: 'read_file' } }],
          },
        }),
        line({
          uuid: 'tr2',
          parentUuid: 'a2-call',
          sessionId: sid,
          timestamp: ts(19),
          type: 'tool_result',
          subtype: 'tool_loop_end',
          toolCallResult: { callId: 'call-1' },
          message: {
            role: 'user',
            parts: [{ functionResponse: { id: 'call-1', name: 'read_file' } }],
          },
        }),
        line({
          uuid: 'a2-final',
          parentUuid: 'tr2',
          sessionId: sid,
          timestamp: ts(20),
          type: 'assistant',
          model: 'qwen-legacy-tail',
          message: { role: 'model', parts: [{ text: 'all done' }] },
        }),
        line({
          uuid: 'cp2',
          parentUuid: 'a2-final',
          sessionId: sid,
          timestamp: ts(21),
          type: 'system',
          subtype: 'branch_checkpoint',
          systemPayload: {
            v: 1,
            startExclusiveRecordUuid: 'comp1',
            assistantRecordUuid: 'a2-final',
          },
        }),
        line({
          uuid: 'ui-api',
          parentUuid: 'cp2',
          sessionId: sid,
          timestamp: ts(22),
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              prompt_id: `${sid}########3`,
            },
          },
        }),
        line({
          uuid: 'del1',
          parentUuid: 'ui-api',
          sessionId: sid,
          timestamp: ts(23),
          type: 'system',
          deletedTelemetryPromptIds: [`${sid}########5`],
          deletedTelemetryAgentLaunchIds: ['launch-1'],
        }),
        line({
          uuid: 'src1',
          parentUuid: 'del1',
          sessionId: sid,
          timestamp: ts(24),
          type: 'system',
          subtype: 'session_sources_snapshot',
          systemPayload: { version: 1, sources: [] },
        }),
        line({
          uuid: 'sm2',
          parentUuid: 'src1',
          sessionId: sid,
          timestamp: ts(25),
          type: 'system',
          subtype: 'session_model',
          systemPayload: {
            modelId: 'qwen3-coder-plus-next',
            authType: 'qwen-oauth',
          },
        }),
      ]);

      for (const replay of [
        { kind: 'none' } as const,
        { kind: 'recent', limit: 6, hideInheritedHistory: false } as const,
        { kind: 'all', hideInheritedHistory: false } as const,
      ]) {
        const { rust, legacy } = await runDualTrack('restore', () =>
          reader.readRestoreProjection(sid, { replay }),
        );
        expect(rust).toStrictEqual(legacy);
        expect(rust?.runtime.recording.lastAssistantModel).toBe(
          'qwen-legacy-tail',
        );
        expect(rust?.runtime.resumeTokenCounts).toEqual({
          promptTokenCount: 80,
          outputTokenCount: 0,
          isEstimated: true,
        });
        expect(rust?.runtime.pendingBackgroundNotificationTaskIds).toEqual([
          'bg-pending',
        ]);
        expect(rust?.runtime.initialTurn).toBe(5);
        // hook1 moved u2's turnParentUuid to comp1.
        expect(rust?.runtime.recording.turnParentUuids).toEqual([
          'deliv-done',
          'comp1',
        ]);
        expect(
          rust?.runtime.recording.modelHistory?.map((row) => row.modelId),
        ).toEqual(['qwen3-coder-plus', 'qwen3-coder-plus-next']);
        expect(rust?.runtime.recording.modelHistory).toEqual(
          legacy?.runtime.recording.modelHistory,
        );
        if (replay.kind !== 'none') {
          expect(rust?.replay?.branchPointsByAssistantUuid).toEqual({
            'a2-final': 'cp2',
          });
          expect(
            Object.getPrototypeOf(rust?.replay?.branchPointsByAssistantUuid),
          ).toBeNull();
        }
      }

      // Explicitly verify lastAssistantUuid fallback when chat_compression is the tail
      // (so the prior assistant record is excluded from modelSet and replay=none).
      const tailCompSid = '11111111-1111-4111-8111-000000000012';
      await writeTranscript(tailCompSid, [
        line({
          uuid: 'u1',
          parentUuid: null,
          sessionId: tailCompSid,
          timestamp: ts(1),
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        }),
        line({
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: tailCompSid,
          timestamp: ts(2),
          type: 'assistant',
          model: 'qwen-before-compression',
          message: { role: 'model', parts: [{ text: 'world' }] },
        }),
        line({
          uuid: 'comp-tail',
          parentUuid: 'a1',
          sessionId: tailCompSid,
          timestamp: ts(3),
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            compressedHistory: [{ role: 'user', parts: [{ text: 'sum' }] }],
            info: { newTokenCount: 25 },
          },
        }),
      ]);
      const tailComp = await runDualTrack('restore', () =>
        reader.readRestoreProjection(tailCompSid, { replay: { kind: 'none' } }),
      );
      expect(tailComp.rust).toStrictEqual(tailComp.legacy);
      expect(tailComp.rust?.runtime.recording.lastAssistantModel).toBe(
        'qwen-before-compression',
      );
    });

    it('matches legacy across rewind forks, history gaps, side_task, hideInheritedHistory, and duplicate UUID fragments', async () => {
      const sid = '11111111-1111-4111-8111-000000000002';
      const ts = '2026-01-02T00:00:00.000Z';
      await writeTranscript(sid, [
        line({
          uuid: 'inh-u',
          parentUuid: 'missing-root',
          sessionId: sid,
          timestamp: ts,
          type: 'user',
          forkedFrom: { sessionId: 'origin', messageUuid: 'orig-1' },
          message: { role: 'user', parts: [{ text: 'inherited' }] },
        }),
        line({
          uuid: 'u1',
          parentUuid: 'inh-u',
          sessionId: sid,
          timestamp: ts,
          type: 'user',
          message: { role: 'user', parts: [{ text: '' }] },
        }),
        // Duplicate fragment supplies user prompt text.
        line({
          uuid: 'u1',
          parentUuid: 'inh-u',
          sessionId: sid,
          timestamp: ts,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'actual prompt' }] },
        }),
        line({
          uuid: 'abandoned',
          parentUuid: 'u1',
          sessionId: sid,
          timestamp: ts,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'rewound away' }] },
        }),
        line({
          uuid: 'a-live',
          parentUuid: 'u1',
          sessionId: sid,
          timestamp: ts,
          type: 'assistant',
          usageMetadata: { promptTokenCount: 99 },
          message: { role: 'model', parts: [{ text: 'kept answer' }] },
        }),
        // Duplicate fragment with empty usageMetadata clears resumeTokenCountsCandidate.
        line({
          uuid: 'a-live',
          parentUuid: 'u1',
          sessionId: sid,
          timestamp: ts,
          type: 'assistant',
          usageMetadata: {},
          message: { role: 'model', parts: [{ text: 'tail' }] },
        }),
      ]);

      const { rust, legacy } = await runDualTrack('restore', () =>
        reader.readRestoreProjection(sid, {
          replay: { kind: 'recent', limit: 20, hideInheritedHistory: true },
        }),
      );
      expect(rust).toStrictEqual(legacy);
      expect(rust?.runtime.historyGaps).toEqual([
        { childUuid: 'inh-u', missingParentUuid: 'missing-root' },
      ]);
      expect(rust?.runtime.resumeTokenCounts).toBeUndefined();
      expect(rust?.replay?.records.map((r) => r.uuid)).toEqual([
        'u1',
        'a-live',
      ]);
    });

    it('matches legacy readPage across forward, backward, cursor pagination, beforeRecordId, atRecordId, and anchor errors', async () => {
      const sid = '11111111-1111-4111-8111-000000000003';
      const ts = (i: number) =>
        `2026-01-03T00:00:${String(i).padStart(2, '0')}.000Z`;
      await writeTranscript(sid, [
        line({
          uuid: 'g0',
          parentUuid: null,
          sessionId: sid,
          timestamp: ts(0),
          type: 'system',
          subtype: 'goal_state',
          systemPayload: {
            v: 2,
            cause: 'clear',
            snapshot: {
              v: 2,
              goal: null,
              activity: 'idle',
              clearedGoal: { goalId: 'gp', revision: 1, updatedAt: 100 },
            },
          },
        }),
        line({
          uuid: 'u1',
          parentUuid: 'g0',
          sessionId: sid,
          timestamp: ts(1),
          type: 'user',
          message: { role: 'user', parts: [{ text: 'turn 1' }] },
        }),
        line({
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: sid,
          timestamp: ts(2),
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ functionCall: { id: 'c1', name: 'glob' } }],
          },
        }),
        line({
          uuid: 't1',
          parentUuid: 'a1',
          sessionId: sid,
          timestamp: ts(3),
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [{ functionResponse: { id: 'c1', name: 'glob' } }],
          },
        }),
        line({
          uuid: 'a1-end',
          parentUuid: 't1',
          sessionId: sid,
          timestamp: ts(4),
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'turn 1 done' }] },
        }),
        line({
          uuid: 'u2',
          parentUuid: 'a1-end',
          sessionId: sid,
          timestamp: ts(5),
          type: 'user',
          message: { role: 'user', parts: [{ text: 'turn 2' }] },
        }),
        line({
          uuid: 'a2',
          parentUuid: 'u2',
          sessionId: sid,
          timestamp: ts(6),
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'turn 2 done' }] },
        }),
      ]);

      // Forward + cursor
      const fwd1 = await runDualTrack('page', () =>
        reader.readPage(sid, { limit: 3 }),
      );
      expect(fwd1.rust).toStrictEqual(fwd1.legacy);
      expect(fwd1.rust.nextCursorState).toBeDefined();

      resetSessionTranscriptIndexCacheForTest();
      const validateFirstRecord = vi.fn(() => true);
      await reader.readPage(sid, { limit: 3, validateFirstRecord });
      expect(validateFirstRecord).toHaveBeenCalledOnce();

      resetSessionTranscriptIndexCacheForTest();
      const withCurrentCursor = await reader.readPage(sid, {
        limit: 3,
        includeCurrentCursor: true,
      });
      expect(withCurrentCursor.currentCursorState).toMatchObject({
        sessionId: sid,
        position: 0,
      });

      const fwdCursor = encodeSessionTranscriptCursor(
        fwd1.rust.nextCursorState!,
        workspaceDir,
      );
      const fwd2 = await runDualTrack('page', () =>
        reader.readPage(sid, { cursor: fwdCursor, limit: 3 }),
      );
      expect(fwd2.rust).toStrictEqual(fwd2.legacy);

      // Backward + cursor (carries goalState before page)
      const bwd1 = await runDualTrack('page', () =>
        reader.readPage(sid, { direction: 'backward', limit: 2 }),
      );
      expect(bwd1.rust).toStrictEqual(bwd1.legacy);
      expect(bwd1.rust.replay).toBeDefined();
      const bwdCursor = encodeSessionTranscriptCursor(
        bwd1.rust.nextCursorState!,
        workspaceDir,
      );
      const bwd2 = await runDualTrack('page', () =>
        reader.readPage(sid, { cursor: bwdCursor, limit: 2 }),
      );
      expect(bwd2.rust).toStrictEqual(bwd2.legacy);

      // beforeRecordId (valid + missing)
      const beforeValid = await runDualTrack('page', () =>
        reader.readPage(sid, { beforeRecordId: 'u2', limit: 2 }),
      );
      expect(beforeValid.rust).toStrictEqual(beforeValid.legacy);

      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      await expect(
        reader.readPage(sid, { beforeRecordId: 'nonexistent', limit: 2 }),
      ).rejects.toBeInstanceOf(InvalidSessionTranscriptCursorError);

      // atRecordId (valid navigation turn vs non-turn assistant record)
      const stat = await fs.stat(reader.getSessionFilePath(sid));
      const snapshotToken = encodeSessionTranscriptSnapshot(
        {
          v: 1,
          kind: 'turn_index',
          sessionId: sid,
          fileIdentity: { dev: stat.dev, ino: stat.ino },
          snapshotSize: stat.size,
          leafUuid: 'a2',
          startTime: ts(0),
          lastUpdated: new Date(stat.mtimeMs).toISOString(),
        },
        workspaceDir,
      );
      const anchored = await runDualTrack('page', () =>
        reader.readPage(sid, {
          atRecordId: 'u2',
          snapshot: snapshotToken,
          limit: 2,
        }),
      );
      expect(anchored.rust).toStrictEqual(anchored.legacy);

      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      await expect(
        reader.readPage(sid, {
          atRecordId: 'a1-end',
          snapshot: snapshotToken,
          limit: 2,
        }),
      ).rejects.toBeInstanceOf(InvalidSessionTranscriptTurnAnchorError);

      // Stale leafUuid in snapshot -> SessionTranscriptSnapshotUnavailableError
      const staleSnap = encodeSessionTranscriptSnapshot(
        {
          v: 1,
          kind: 'turn_index',
          sessionId: sid,
          fileIdentity: { dev: stat.dev, ino: stat.ino },
          snapshotSize: stat.size,
          leafUuid: 'stale-leaf',
          startTime: ts(0),
          lastUpdated: new Date(stat.mtimeMs).toISOString(),
        },
        workspaceDir,
      );
      await expect(
        reader.readPage(sid, {
          atRecordId: 'u2',
          snapshot: staleSnap,
          limit: 2,
        }),
      ).rejects.toBeInstanceOf(SessionTranscriptSnapshotUnavailableError);
    });

    it('fails closed to legacy TS on managed header, malformed lines, unknown subtype, promptReconciliation, and helper exit errors', async () => {
      // 1. Managed header -> fallback matching legacy behavior verbatim
      const managedSid = '11111111-1111-4111-8111-000000000004';
      await writeTranscript(managedSid, [
        line({
          uuid: 'ee-m',
          parentUuid: null,
          sessionId: managedSid,
          timestamp: '2026-01-04T00:00:00.000Z',
          type: 'system',
          subtype: 'session_execution_engine',
          systemPayload: { version: 1, engine: 'managed' },
        }),
        line({
          uuid: 'mh-1',
          parentUuid: 'ee-m',
          sessionId: managedSid,
          timestamp: '2026-01-04T00:00:01.000Z',
          type: 'system',
          subtype: 'managed_session_header_v1',
          systemPayload: { version: 1 },
        }),
      ]);
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
      const legacyManagedErr = await reader
        .readRestoreProjection(managedSid, { replay: { kind: 'none' } })
        .catch((e: unknown) => e);
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '');
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      const managedEvents: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => managedEvents.push(e));
      const rustManagedErr = await reader
        .readRestoreProjection(managedSid, { replay: { kind: 'none' } })
        .catch((e: unknown) => e);
      expect(managedEvents[0]?.mode).toBe('fallback');
      expect((rustManagedErr as Error)?.name).toBe(
        (legacyManagedErr as Error)?.name,
      );

      // 2. Malformed line -> fallback with sourceReadComplete: false parity
      const badSid = '11111111-1111-4111-8111-000000000005';
      await writeTranscript(badSid, [
        line({
          uuid: 'u1',
          parentUuid: null,
          sessionId: badSid,
          timestamp: '2026-01-04T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'ok' }] },
        }),
        '{"uuid":"broken-line"',
      ]);
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
      const legacyBad = await reader.readRestoreProjection(badSid, {
        replay: { kind: 'none' },
      });
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '');
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      const badEvents: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => badEvents.push(e));
      const rustFallbackBad = await reader.readRestoreProjection(badSid, {
        replay: { kind: 'none' },
      });
      expect(badEvents[0]?.mode).toBe('fallback');
      expect(rustFallbackBad).toStrictEqual(legacyBad);
      expect(rustFallbackBad?.runtime.sourceReadComplete).toBe(false);

      // 3. Unknown subtype -> fallback matching legacy executionEngine unavailable
      const unkSid = '11111111-1111-4111-8111-000000000010';
      await writeTranscript(unkSid, [
        line({
          uuid: 'u1',
          parentUuid: null,
          sessionId: unkSid,
          timestamp: '2026-01-04T00:00:00.000Z',
          type: 'system',
          subtype: 'future_unrecognized_subtype',
        }),
      ]);
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
      const legacyUnk = await reader.readRestoreProjection(unkSid, {
        replay: { kind: 'none' },
      });
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '');
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      const unkEvents: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => unkEvents.push(e));
      const rustUnk = await reader.readRestoreProjection(unkSid, {
        replay: { kind: 'none' },
      });
      expect(unkEvents[0]?.mode).toBe('fallback');
      expect(rustUnk).toStrictEqual(legacyUnk);

      // 4. Conflicting executionEngine owners match legacy on native rust track
      const conflictSid = '11111111-1111-4111-8111-000000000011';
      await writeTranscript(conflictSid, [
        line({
          uuid: 'ee1',
          parentUuid: null,
          sessionId: conflictSid,
          timestamp: '2026-01-04T00:00:00.000Z',
          type: 'system',
          subtype: 'session_execution_engine',
          systemPayload: { version: 1, engine: 'legacy' },
        }),
        line({
          uuid: 'ee2',
          parentUuid: 'ee1',
          sessionId: conflictSid,
          timestamp: '2026-01-04T00:00:01.000Z',
          type: 'system',
          subtype: 'session_execution_engine',
          systemPayload: { version: 1, engine: 'managed' },
        }),
      ]);
      const conflictParity = await runDualTrack('restore', () =>
        reader.readRestoreProjection(conflictSid, { replay: { kind: 'none' } }),
      );
      expect(conflictParity.rust).toStrictEqual(conflictParity.legacy);
      expect(conflictParity.rust?.executionEngine?.status).toBe('unavailable');

      // 5. Helper binary exit code 2 -> fallback seamlessly
      const okSid = '11111111-1111-4111-8111-000000000006';
      await writeTranscript(okSid, [
        line({
          uuid: 'u1',
          parentUuid: null,
          sessionId: okSid,
          timestamp: '2026-01-04T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        }),
      ]);
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      setNativeTranscriptSelectSpawnForTest((() => {
        const child = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: () => boolean;
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => true;
        queueMicrotask(() => child.emit('close', 2));
        return child;
      }) as unknown as typeof import('node:child_process').spawn);
      const exit2Events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => exit2Events.push(e));
      const page = await reader.readPage(okSid, { limit: 10 });
      expect(exit2Events[0]?.mode).toBe('fallback');
      expect(page.records.map((r) => r.uuid)).toEqual(['u1']);
    });

    it('preserves line-too-large, replay-too-large, empty file, validateFirstRecord, warm indexCache hit, and default >2 MiB threshold behavior', async () => {
      // 1. Empty transcript
      const emptySid = '11111111-1111-4111-8111-000000000007';
      await writeTranscript(emptySid, []);
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      expect(
        await reader.readRestoreProjection(emptySid, {
          replay: { kind: 'none' },
        }),
      ).toBeUndefined();
      await expect(
        reader.readPage(emptySid, { limit: 10 }),
      ).rejects.toBeInstanceOf(SessionTranscriptSnapshotUnavailableError);

      // 2. Line too large & replay too large
      const bigLineSid = '11111111-1111-4111-8111-000000000008';
      await writeTranscript(bigLineSid, [
        line({
          uuid: 'u1',
          parentUuid: null,
          sessionId: bigLineSid,
          timestamp: '2026-01-05T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'x'.repeat(2048) }] },
        }),
      ]);
      setSessionTranscriptMaxLineBytesForTest(512);
      await expect(
        reader.readRestoreProjection(bigLineSid, { replay: { kind: 'none' } }),
      ).rejects.toBeInstanceOf(SessionTranscriptPageTooLargeError);
      await expect(
        reader.readPage(bigLineSid, { limit: 10 }),
      ).rejects.toBeInstanceOf(SessionTranscriptPageTooLargeError);

      setSessionTranscriptMaxLineBytesForTest(undefined);
      setSessionTranscriptMaxAllReplayBytesForTest(512);
      await expect(
        reader.readRestoreProjection(bigLineSid, {
          replay: { kind: 'all', hideInheritedHistory: false },
        }),
      ).rejects.toBeInstanceOf(SessionTranscriptTooLargeError);
      setSessionTranscriptMaxAllReplayBytesForTest(undefined);

      // 3. validateFirstRecord rejection + selectedLineReadHookForTest sequential support
      const readOffsets: number[] = [];
      setSessionTranscriptSelectedLineReadHookForTest((off) => {
        readOffsets.push(off);
      });
      await expect(
        reader.readRestoreProjection(
          bigLineSid,
          { replay: { kind: 'none' } },
          { validateFirstRecord: () => false },
        ),
      ).rejects.toBeInstanceOf(SessionTranscriptSnapshotUnavailableError);
      expect(readOffsets.length).toBeGreaterThan(0);

      // 4. Warm indexCache hit bypasses native select
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
      await reader.readPage(bigLineSid, { limit: 10 }); // warms indexCache
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '');
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      const warmEvents: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => warmEvents.push(e));
      const warmPage = await reader.readPage(bigLineSid, { limit: 10 });
      expect(warmEvents).toEqual([]);
      expect(warmPage.records.map((r) => r.uuid)).toEqual(['u1']);

      // 5. Default >2 MiB threshold triggers native select automatically without env override
      resetSessionTranscriptIndexCacheForTest();
      vi.unstubAllEnvs();
      const largeSid = '11111111-1111-4111-8111-000000000009';
      const pad = 'y'.repeat(16 * 1024);
      const largeLines: string[] = [];
      let prev: string | null = null;
      for (let i = 0; i < 160; i++) {
        const uuid = `r-${i}`;
        largeLines.push(
          line({
            uuid,
            parentUuid: prev,
            sessionId: largeSid,
            timestamp: '2026-01-05T00:00:00.000Z',
            type: i % 2 === 0 ? 'user' : 'assistant',
            message: {
              role: i % 2 === 0 ? 'user' : 'model',
              parts: [{ text: pad }],
            },
          }),
        );
        prev = uuid;
      }
      await writeTranscript(largeSid, largeLines);
      const defaultEvents: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => defaultEvents.push(e));
      const defaultPage = await reader.readPage(largeSid, {
        direction: 'backward',
        limit: 10,
      });
      expect(defaultEvents).toHaveLength(1);
      expect(defaultEvents[0]?.mode).toBe('rust');
      expect(defaultPage.records).toHaveLength(10);
    });

    it('serves a dense transcript without building a V8 index', async () => {
      const { getSessionTranscriptIndexCacheStatsForTest } = await import(
        './session-transcript-reader.js'
      );
      const denseSid = '11111111-1111-4111-8111-000000000013';
      const denseLines: string[] = [];
      let parent: string | null = null;
      const payload = 'x'.repeat(240);
      for (let i = 0; i < 40_000; i += 1) {
        const uuid = `d-${String(i).padStart(6, '0')}`;
        denseLines.push(
          line({
            uuid,
            parentUuid: parent,
            sessionId: denseSid,
            timestamp: '2026-01-06T00:00:00.000Z',
            type: i % 2 === 0 ? 'user' : 'assistant',
            message: {
              role: i % 2 === 0 ? 'user' : 'model',
              parts: [{ text: payload }],
            },
          }),
        );
        parent = uuid;
      }
      await writeTranscript(denseSid, denseLines);
      const page = await reader.readPage(denseSid, {
        direction: 'backward',
        limit: 10,
      });
      expect(page.records.at(-1)?.uuid).toBe(parent);
      expect(page.records).toHaveLength(10);
      expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
        entries: 0,
        byteSize: 0,
      });
    });

    it('clears the inactivity watchdog when spawn aborts the signal synchronously', async () => {
      const sid = '11111111-1111-4111-8111-000000000014';
      await writeTranscript(sid, [
        line({
          uuid: 'u1',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2026-01-07T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        }),
      ]);
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      const controller = new AbortController();
      setNativeTranscriptSelectSpawnForTest((() => {
        const child = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: () => boolean;
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => true;
        controller.abort(new Error('abort-during-spawn'));
        return child;
      }) as unknown as typeof import('node:child_process').spawn);
      vi.useFakeTimers();
      try {
        await expect(
          reader.readPage(sid, { limit: 5, signal: controller.signal }),
        ).rejects.toThrow('abort-during-spawn');
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);
