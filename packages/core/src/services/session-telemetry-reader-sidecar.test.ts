/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import {
  InvalidSessionTranscriptCursorError,
  SessionTranscriptReader,
  SessionTranscriptSnapshotUnavailableError,
  encodeSessionTranscriptSnapshot,
  resetSessionTranscriptIndexCacheForTest,
} from './session-transcript-reader.js';
import {
  isRustTranscriptSelectDisabled,
  setNativeTranscriptSelectModeHookForTest,
  type NativeTranscriptSelectModeEvent,
} from './session-transcript-native-select.js';
import { resolveSessionScanner } from './session-scanner.js';
import { SessionService } from './sessionService.js';
import {
  moveSessionTelemetrySidecar,
  sessionTelemetrySidecarPath,
} from './session-telemetry-sidecar.js';
import { mergeReplayTelemetry } from './session-transcript-telemetry.js';
import { Storage } from '../config/storage.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  setNativeTranscriptSelectModeHookForTest(undefined);
  resetSessionTranscriptIndexCacheForTest();
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('session transcript reader telemetry sidecar compatibility', () => {
  it('restores sidecar ui telemetry and sidecar hook turns on top of a main transcript', async () => {
    const workspaceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'telemetry-reader-'),
    );
    tempDirs.push(workspaceDir);
    const runtimeBaseDir = path.join(workspaceDir, '.runtime');
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const promptId = `${sessionId}########1`;
    const reader = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      runtimeBaseDir,
    );
    const transcriptPath = reader.getSessionFilePath(sessionId);
    const chatsDir = path.dirname(transcriptPath);
    await fsp.mkdir(chatsDir, { recursive: true });

    const user: ChatRecord = {
      uuid: 'u1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-16T00:00:00.000Z',
      type: 'user',
      promptId,
      cwd: workspaceDir,
      version: '0.30.3',
      message: { role: 'user', parts: [{ text: 'hi' }] },
    };
    const assistant: ChatRecord = {
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId,
      timestamp: '2026-12-16T00:00:01.000Z',
      type: 'assistant',
      cwd: workspaceDir,
      version: '0.30.3',
      model: 'qwen3',
      message: { role: 'model', parts: [{ text: 'hello' }] },
    };
    fs.writeFileSync(
      transcriptPath,
      `${[user, assistant].map((item) => JSON.stringify(item)).join('\n')}\n`,
    );

    const sidecarRecord = (
      uuid: string,
      parentUuid: string,
      uiEvent: Record<string, unknown>,
    ): ChatRecord => ({
      uuid,
      parentUuid,
      sessionId,
      timestamp: '2026-12-16T00:00:02.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      cwd: workspaceDir,
      version: '0.30.3',
      systemPayload: { uiEvent: uiEvent as never },
    });
    const sidecar = [
      sidecarRecord('t1', 'a1', {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': '2026-12-16T00:00:02.000Z',
        response_id: 'resp-1',
        execution_id: 'exec-1',
        model: 'qwen3',
        duration_ms: 10,
        input_token_count: 10,
        output_token_count: 5,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        total_token_count: 15,
        prompt_id: promptId,
      }),
      sidecarRecord('t2', 'abandoned-tail', {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': '2026-12-16T00:00:03.000Z',
        execution_id: 'exec-abandoned',
        model: 'qwen3',
        duration_ms: 10,
        input_token_count: 1,
        output_token_count: 1,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        total_token_count: 2,
      }),
      sidecarRecord('hook-1', 'a1', {
        'event.name': 'hook_lifecycle',
        v: 1,
        kind: 'hook',
        executionId: 'hook-exec-1',
        runtimeId: 'rt-1',
        sessionId,
        promptId,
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
      }),
    ];
    fs.writeFileSync(
      sessionTelemetrySidecarPath(chatsDir, sessionId),
      `${sidecar.map((item) => JSON.stringify(item)).join('\n')}\n`,
    );

    const projection = await reader.readRestoreProjection(sessionId, {
      replay: { kind: 'none' },
    });
    expect(
      projection?.runtime.uiTelemetryEvents.map(
        (event) => (event as { execution_id?: string }).execution_id,
      ),
    ).toEqual(['exec-1']);

    const hooks = await reader.readTurnHooksPage(sessionId, promptId);
    expect(hooks?.coverage).toBe('recorded');
    expect(hooks?.executions.map((entry) => entry.event.executionId)).toEqual([
      'hook-exec-1',
    ]);

    const page = await reader.readPage(sessionId, { limit: 10 });
    expect(page.records.map((item) => item.uuid)).toEqual([
      'u1',
      'a1',
      't1',
      'hook-1',
    ]);
    const scopedPage = await reader.readPage(sessionId, { limit: 1 });
    expect(scopedPage.records.map((item) => item.uuid)).toEqual(['u1']);

    const service = new SessionService(workspaceDir, { runtimeBaseDir });
    const loaded = await service.loadSession(sessionId);
    expect(loaded?.conversation.messages.map((item) => item.uuid)).toEqual([
      'u1',
      'a1',
      't1',
      'hook-1',
    ]);
    expect(loaded?.lastCompletedUuid).toBe('a1');
  });

  it('filters abandoned and deleted sidecar hooks even through the persisted projection fast path', async () => {
    const workspaceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'telemetry-proj-hooks-'),
    );
    tempDirs.push(workspaceDir);
    const runtimeBaseDir = path.join(workspaceDir, '.runtime');
    const sessionId = '550e8400-e29b-41d4-a716-446655440001';
    const promptId = `${sessionId}########1`;
    const deletedPromptId = `${sessionId}########2`;
    const reader = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      runtimeBaseDir,
      { allowPersistedIndexCache: true },
    );
    const transcriptPath = reader.getSessionFilePath(sessionId);
    const chatsDir = path.dirname(transcriptPath);
    await fsp.mkdir(chatsDir, { recursive: true });

    const records: ChatRecord[] = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-16T00:00:00.000Z',
        type: 'user',
        promptId,
        cwd: workspaceDir,
        version: '0.30.3',
        message: { role: 'user', parts: [{ text: 'first' }] },
      },
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId,
        timestamp: '2026-12-16T00:00:01.000Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.30.3',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'answer-1' }] },
      },
      {
        uuid: 'u2',
        parentUuid: 'a1',
        sessionId,
        timestamp: '2026-12-16T00:00:02.000Z',
        type: 'user',
        promptId: deletedPromptId,
        cwd: workspaceDir,
        version: '0.30.3',
        message: { role: 'user', parts: [{ text: 'second' }] },
      },
      {
        uuid: 'del-1',
        parentUuid: 'a1',
        sessionId,
        timestamp: '2026-12-16T00:00:03.000Z',
        type: 'system',
        cwd: workspaceDir,
        version: '0.30.3',
        deletedTelemetryPromptIds: [deletedPromptId],
      },
    ];
    fs.writeFileSync(
      transcriptPath,
      `${records.map((item) => JSON.stringify(item)).join('\n')}\n`,
    );

    const makeHook = (
      uuid: string,
      parentUuid: string,
      targetPromptId: string,
      executionId: string,
    ): ChatRecord => ({
      uuid,
      parentUuid,
      sessionId,
      timestamp: '2026-12-16T00:00:04.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      cwd: workspaceDir,
      version: '0.30.3',
      systemPayload: {
        uiEvent: {
          'event.name': 'hook_lifecycle',
          v: 1,
          kind: 'hook',
          executionId,
          runtimeId: 'rt-1',
          sessionId,
          promptId: targetPromptId,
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
        } as never,
      },
    });
    fs.writeFileSync(
      sessionTelemetrySidecarPath(chatsDir, sessionId),
      `${[
        makeHook('hook-live', 'a1', promptId, 'exec-live'),
        makeHook('hook-abandoned', 'rewound-leaf', promptId, 'exec-abandoned'),
        makeHook('hook-deleted', 'a1', deletedPromptId, 'exec-deleted'),
      ]
        .map((item) => JSON.stringify(item))
        .join('\n')}\n`,
    );

    // Prime persisted .v4.proj.json then read via a fresh reader so the
    // compact projection fast path is exercised.
    await reader.readTurnIndexPage(sessionId);
    const freshReader = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      runtimeBaseDir,
      { allowPersistedIndexCache: true },
    );
    const liveHooks = await freshReader.readTurnHooksPage(sessionId, promptId);
    expect(
      liveHooks?.executions.map((entry) => entry.event.executionId),
    ).toEqual(['exec-live']);

    const deletedHooks = await freshReader.readTurnHooksPage(
      sessionId,
      deletedPromptId,
    );
    expect(deletedHooks?.executions ?? []).toEqual([]);
  });

  it('does not leak post-checkpoint telemetry tombstones into a historical fork', async () => {
    const workspaceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'telemetry-fork-bound-'),
    );
    tempDirs.push(workspaceDir);
    const runtimeBaseDir = path.join(workspaceDir, '.runtime');
    const sessionId = '550e8400-e29b-41d4-a716-446655440002';
    const prompt1 = `${sessionId}########1`;
    const service = new SessionService(workspaceDir, { runtimeBaseDir });
    const reader = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      runtimeBaseDir,
    );
    const transcriptPath = reader.getSessionFilePath(sessionId);
    const chatsDir = path.dirname(transcriptPath);
    await fsp.mkdir(chatsDir, { recursive: true });

    const records: ChatRecord[] = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-16T00:00:00.000Z',
        type: 'user',
        promptId: prompt1,
        cwd: workspaceDir,
        version: '0.30.3',
        message: { role: 'user', parts: [{ text: 'first' }] },
      },
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId,
        timestamp: '2026-12-16T00:00:01.000Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.30.3',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'reply-1' }] },
      },
      {
        uuid: 'cp-1',
        parentUuid: 'a1',
        sessionId,
        timestamp: '2026-12-16T00:00:03.000Z',
        type: 'system',
        subtype: 'branch_checkpoint',
        cwd: workspaceDir,
        version: '0.30.3',
        systemPayload: {
          v: 1,
          startExclusiveRecordUuid: null,
          assistantRecordUuid: 'a1',
        },
      },
      {
        uuid: 'del-later',
        parentUuid: 'cp-1',
        sessionId,
        timestamp: '2026-12-16T00:00:05.000Z',
        type: 'system',
        cwd: workspaceDir,
        version: '0.30.3',
        deletedTelemetryPromptIds: [prompt1],
      },
    ];
    fs.writeFileSync(
      transcriptPath,
      `${records.map((item) => JSON.stringify(item)).join('\n')}\n`,
    );
    fs.writeFileSync(
      sessionTelemetrySidecarPath(chatsDir, sessionId),
      `${JSON.stringify({
        uuid: 't1',
        parentUuid: 'a1',
        sessionId,
        timestamp: '2026-12-16T00:00:02.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: workspaceDir,
        version: '0.30.3',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-12-16T00:00:02.000Z',
            execution_id: 'exec-before-delete',
            prompt_id: prompt1,
            model: 'qwen3',
            duration_ms: 10,
            input_token_count: 10,
            output_token_count: 5,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: 15,
          },
        },
      })}\n`,
    );

    const forkedSessionId = '550e8400-e29b-41d4-a716-446655440099';
    await service.forkSession(sessionId, forkedSessionId, {
      atRecordId: 'cp-1',
    });
    const forkedLoaded = await service.loadSession(forkedSessionId);
    const telemetryIds = forkedLoaded?.conversation.messages
      .filter((msg) => msg.subtype === 'ui_telemetry')
      .map(
        (msg) =>
          (msg.systemPayload as { uiEvent?: { execution_id?: string } })
            ?.uiEvent?.execution_id,
      );
    expect(telemetryIds).toEqual(['exec-before-delete']);
  });

  it('keeps pagination anchorRecordId on the main transcript record when leading parentUuid=null sidecar telemetry exists, and cleans stale targets on move', async () => {
    const workspaceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'telemetry-anchor-move-'),
    );
    tempDirs.push(workspaceDir);
    const runtimeBaseDir = path.join(workspaceDir, '.runtime');
    const sessionId = '550e8400-e29b-41d4-a716-446655440055';
    const reader = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      runtimeBaseDir,
    );
    const transcriptPath = reader.getSessionFilePath(sessionId);
    const chatsDir = path.dirname(transcriptPath);
    await fsp.mkdir(chatsDir, { recursive: true });
    const records: ChatRecord[] = [
      {
        uuid: 'u-root',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-16T00:00:00.000Z',
        type: 'user',
        cwd: workspaceDir,
        version: '0.30.3',
        message: { role: 'user', parts: [{ text: 'first' }] },
      },
      {
        uuid: 'a-root',
        parentUuid: 'u-root',
        sessionId,
        timestamp: '2026-12-16T00:00:01.000Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.30.3',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'second' }] },
      },
    ];
    fs.writeFileSync(
      transcriptPath,
      `${records.map((item) => JSON.stringify(item)).join('\n')}\n`,
    );
    const sidecarPath = sessionTelemetrySidecarPath(chatsDir, sessionId);
    fs.writeFileSync(
      sidecarPath,
      `${JSON.stringify({
        uuid: 'sidecar-leading-uuid',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-16T00:00:00.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: workspaceDir,
        version: '0.30.3',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-12-16T00:00:00.000Z',
            execution_id: 'exec-leading',
            model: 'qwen3',
            duration_ms: 5,
            input_token_count: 1,
            output_token_count: 1,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: 2,
          },
        },
      })}\n`,
    );

    const projection = await reader.readRestoreProjection(sessionId, {
      replay: { kind: 'recent', limit: 10, hideInheritedHistory: false },
    });
    expect(projection?.replay?.records[0]?.uuid).toBe('sidecar-leading-uuid');
    expect(projection?.replay?.anchorRecordId).toBeUndefined();

    // Direct check on mergeReplayTelemetry: anchorRecordId is captured before
    // leading parentUuid=null sidecar records are spliced ahead of index 0.
    const replayList = [...records];
    const merged = await mergeReplayTelemetry(
      new Storage(workspaceDir, runtimeBaseDir),
      sessionId,
      {
        filePath: transcriptPath,
        firstRecordUuid: 'u-root',
        runtimeUuids: ['u-root', 'a-root'],
      } as never,
      replayList,
    );
    expect(replayList[0]?.uuid).toBe('sidecar-leading-uuid');
    expect(merged.anchorRecordId).toBe('u-root');

    // Moving onto self is a no-op; moving from a missing source clears any
    // stale regular target file at destination.
    moveSessionTelemetrySidecar(sidecarPath, sidecarPath);
    expect(fs.existsSync(sidecarPath)).toBe(true);
    const staleTarget = path.join(chatsDir, 'stale.telemetry.json');
    fs.writeFileSync(staleTarget, '{"stale":true}\n');
    moveSessionTelemetrySidecar(
      path.join(chatsDir, 'missing.telemetry.json'),
      staleTarget,
    );
    expect(fs.existsSync(staleTarget)).toBe(false);
  });

  it('resolves active sidecar ui_telemetry UUIDs as beforeRecordId anchors across indexed and cold native-select reads', async () => {
    const workspaceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'telemetry-before-record-'),
    );
    tempDirs.push(workspaceDir);
    const runtimeBaseDir = path.join(workspaceDir, '.runtime');
    const sessionId = '550e8400-e29b-41d4-a716-446655440077';
    const promptId1 = `${sessionId}########1`;
    const promptId2 = `${sessionId}########2`;
    const reader = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      runtimeBaseDir,
      { allowPersistedIndexCache: false },
    );
    const transcriptPath = reader.getSessionFilePath(sessionId);
    const chatsDir = path.dirname(transcriptPath);
    await fsp.mkdir(chatsDir, { recursive: true });

    const records: ChatRecord[] = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-27T00:00:00.000Z',
        type: 'user',
        promptId: promptId1,
        cwd: workspaceDir,
        version: '0.32.0',
        message: { role: 'user', parts: [{ text: 'first turn' }] },
      },
      {
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId,
        timestamp: '2026-12-27T00:00:01.000Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.32.0',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'first reply' }] },
      },
      {
        uuid: 'u2',
        parentUuid: 'a1',
        sessionId,
        timestamp: '2026-12-27T00:00:02.000Z',
        type: 'user',
        promptId: promptId2,
        cwd: workspaceDir,
        version: '0.32.0',
        message: { role: 'user', parts: [{ text: 'second turn' }] },
      },
      {
        uuid: 'a2a',
        parentUuid: 'u2',
        sessionId,
        timestamp: '2026-12-27T00:00:02.100Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.32.0',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'step 1' }] },
      },
      {
        uuid: 'a2b',
        parentUuid: 'a2a',
        sessionId,
        timestamp: '2026-12-27T00:00:02.200Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.32.0',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'step 2' }] },
      },
      {
        uuid: 'mc2',
        parentUuid: 'a2b',
        sessionId,
        timestamp: '2026-12-27T00:00:03.000Z',
        type: 'system',
        subtype: 'microcompaction',
        cwd: workspaceDir,
        version: '0.32.0',
      },
      {
        uuid: 'a2',
        parentUuid: 'mc2',
        sessionId,
        timestamp: '2026-12-27T00:00:04.000Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.32.0',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'second reply' }] },
      },
    ];
    fs.writeFileSync(
      transcriptPath,
      `${records.map((item) => JSON.stringify(item)).join('\n')}\n`,
    );

    const makeTelemetry = (
      uuid: string,
      parentUuid: string | null,
      executionId: string,
      sid = sessionId,
    ): ChatRecord => ({
      uuid,
      parentUuid,
      sessionId: sid,
      timestamp: '2026-12-27T00:00:03.500Z',
      type: 'system',
      subtype: 'ui_telemetry',
      cwd: workspaceDir,
      version: '0.32.0',
      systemPayload: {
        uiEvent: {
          v: 1,
          kind: 'request',
          executionId,
          sessionId: sid,
          promptId: promptId2,
          model: 'qwen3',
          startedAt: 1798349780000,
          phase: 'started',
          'event.name': 'request_lifecycle',
        } as never,
      },
    });

    const sidecarPath = sessionTelemetrySidecarPath(chatsDir, sessionId);
    fs.writeFileSync(
      sidecarPath,
      `${[
        makeTelemetry('tel-leading', null, 'exec-leading'),
        makeTelemetry('tel-mc2', 'mc2', 'exec-mc2'),
        makeTelemetry('tel-other-session', 'mc2', 'exec-other', 'other-sid'),
      ]
        .map((item) => JSON.stringify(item))
        .join('\n')}\n`,
    );

    // Latest page cuts mid-turn at mc2 (limit=2 -> [mc2, a2]) and merges
    // tel-mc2 directly after mc2.
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
    const latest = await reader.readPage(sessionId, {
      direction: 'backward',
      limit: 2,
    });
    expect(latest.records.map((r) => r.uuid)).toEqual(['mc2', 'tel-mc2', 'a2']);
    expect(latest.hasMore).toBe(true);

    // Paging backward with the sidecar telemetry UUID resolves to mc2's
    // position and returns the exact same earlier page as beforeRecordId=mc2.
    const olderViaSidecar = await reader.readPage(sessionId, {
      beforeRecordId: 'tel-mc2',
      limit: 10,
    });
    const olderViaParent = await reader.readPage(sessionId, {
      beforeRecordId: 'mc2',
      limit: 10,
    });
    expect(olderViaSidecar.records.map((r) => r.uuid)).toEqual([
      'tel-leading',
      'u1',
      'a1',
      'u2',
      'a2a',
      'a2b',
    ]);
    expect(olderViaSidecar.records.map((r) => r.uuid)).toEqual(
      olderViaParent.records.map((r) => r.uuid),
    );
    expect(olderViaSidecar.hasMore).toBe(false);

    // Leading parentUuid=null sidecar telemetry resolves to position 0.
    const beforeLeading = await reader.readPage(sessionId, {
      beforeRecordId: 'tel-leading',
      limit: 10,
    });
    expect(beforeLeading.records).toEqual([]);
    expect(beforeLeading.hasMore).toBe(false);

    // Snapshot validation still enforces leaf consistency alongside sidecar
    // beforeRecordId.
    const stats = fs.statSync(transcriptPath);
    const matchingSnapshot = encodeSessionTranscriptSnapshot(
      {
        v: 1,
        kind: 'turn_index',
        sessionId,
        fileIdentity: { dev: stats.dev, ino: stats.ino },
        snapshotSize: stats.size,
        leafUuid: 'a2',
        startTime: '2026-12-27T00:00:00.000Z',
        lastUpdated: new Date(stats.mtimeMs).toISOString(),
      },
      workspaceDir,
    );
    const withSnapshot = await reader.readPage(sessionId, {
      beforeRecordId: 'tel-mc2',
      snapshot: matchingSnapshot,
      limit: 10,
    });
    expect(withSnapshot.records.map((r) => r.uuid)).toEqual([
      'tel-leading',
      'u1',
      'a1',
      'u2',
      'a2a',
      'a2b',
    ]);

    const staleSnapshot = encodeSessionTranscriptSnapshot(
      {
        v: 1,
        kind: 'turn_index',
        sessionId,
        fileIdentity: { dev: stats.dev, ino: stats.ino },
        snapshotSize: stats.size,
        leafUuid: 'a1',
        startTime: '2026-12-27T00:00:00.000Z',
        lastUpdated: new Date(stats.mtimeMs).toISOString(),
      },
      workspaceDir,
    );
    await expect(
      reader.readPage(sessionId, {
        beforeRecordId: 'tel-mc2',
        snapshot: staleSnapshot,
        limit: 10,
      }),
    ).rejects.toThrow(SessionTranscriptSnapshotUnavailableError);

    // Wrong-session and unknown beforeRecordId values remain rejected.
    await expect(
      reader.readPage(sessionId, {
        beforeRecordId: 'tel-other-session',
        limit: 10,
      }),
    ).rejects.toThrow(InvalidSessionTranscriptCursorError);
    await expect(
      reader.readPage(sessionId, {
        beforeRecordId: 'nonexistent-record-id',
        limit: 10,
      }),
    ).rejects.toThrow(InvalidSessionTranscriptCursorError);

    // Cold Rust native-select path falls back for sidecar beforeRecordId and
    // stays on Rust for genuinely unknown cursors.
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '');
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    if (resolveSessionScanner() && !isRustTranscriptSelectDisabled()) {
      resetSessionTranscriptIndexCacheForTest();
      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));

      const coldOlder = await reader.readPage(sessionId, {
        beforeRecordId: 'tel-mc2',
        limit: 10,
      });
      expect(coldOlder.records.map((r) => r.uuid)).toEqual([
        'tel-leading',
        'u1',
        'a1',
        'u2',
        'a2a',
        'a2b',
      ]);
      expect(
        events.some(
          (e) =>
            e.op === 'page' &&
            e.mode === 'fallback' &&
            e.reason === 'telemetry_sidecar_before_record_id',
        ),
      ).toBe(true);

      for (const badId of ['nonexistent-record-id', 'tel-other-session']) {
        resetSessionTranscriptIndexCacheForTest();
        const badEvents: NativeTranscriptSelectModeEvent[] = [];
        setNativeTranscriptSelectModeHookForTest((e) => badEvents.push(e));
        await expect(
          reader.readPage(sessionId, {
            beforeRecordId: badId,
            limit: 10,
          }),
        ).rejects.toThrow(InvalidSessionTranscriptCursorError);
        expect(
          badEvents.some((e) => e.op === 'page' && e.mode === 'rust'),
        ).toBe(true);
        expect(
          badEvents.some(
            (e) => e.reason === 'telemetry_sidecar_before_record_id',
          ),
        ).toBe(false);
      }
    }
  });

  it('rejects deleted and abandoned-branch sidecar ui_telemetry UUIDs as beforeRecordId', async () => {
    const workspaceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'telemetry-before-reject-'),
    );
    tempDirs.push(workspaceDir);
    const runtimeBaseDir = path.join(workspaceDir, '.runtime');
    const sessionId = '550e8400-e29b-41d4-a716-446655440088';
    const deletedPromptId = `${sessionId}########del`;
    const activePromptId = `${sessionId}########act`;
    const reader = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      runtimeBaseDir,
      { allowPersistedIndexCache: false },
    );
    const transcriptPath = reader.getSessionFilePath(sessionId);
    const chatsDir = path.dirname(transcriptPath);
    await fsp.mkdir(chatsDir, { recursive: true });

    const records: ChatRecord[] = [
      {
        uuid: 'u-root',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-27T00:00:00.000Z',
        type: 'user',
        promptId: activePromptId,
        cwd: workspaceDir,
        version: '0.32.0',
        message: { role: 'user', parts: [{ text: 'root' }] },
      },
      // Abandoned branch record (not an ancestor of leaf a-active).
      {
        uuid: 'a-abandoned',
        parentUuid: 'u-root',
        sessionId,
        timestamp: '2026-12-27T00:00:01.000Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.32.0',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'abandoned' }] },
      },
      // Active branch record carrying a telemetry deletion tombstone.
      {
        uuid: 'a-active',
        parentUuid: 'u-root',
        sessionId,
        timestamp: '2026-12-27T00:00:02.000Z',
        type: 'assistant',
        cwd: workspaceDir,
        version: '0.32.0',
        model: 'qwen3',
        message: { role: 'model', parts: [{ text: 'active' }] },
      },
      {
        uuid: 'del-tombstone',
        parentUuid: 'a-active',
        sessionId,
        timestamp: '2026-12-27T00:00:03.000Z',
        type: 'system',
        cwd: workspaceDir,
        version: '0.32.0',
        deletedTelemetryPromptIds: [deletedPromptId],
      },
    ];
    fs.writeFileSync(
      transcriptPath,
      `${records.map((item) => JSON.stringify(item)).join('\n')}\n`,
    );

    const sidecarPath = sessionTelemetrySidecarPath(chatsDir, sessionId);
    fs.writeFileSync(
      sidecarPath,
      `${[
        {
          uuid: 'tel-abandoned',
          parentUuid: 'a-abandoned',
          sessionId,
          timestamp: '2026-12-27T00:00:01.500Z',
          type: 'system',
          subtype: 'ui_telemetry',
          cwd: workspaceDir,
          version: '0.32.0',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': '2026-12-27T00:00:01.500Z',
              execution_id: 'exec-abandoned',
              prompt_id: activePromptId,
              model: 'qwen3',
              duration_ms: 5,
            },
          },
        },
        {
          uuid: 'tel-deleted',
          parentUuid: 'a-active',
          sessionId,
          timestamp: '2026-12-27T00:00:02.500Z',
          type: 'system',
          subtype: 'ui_telemetry',
          cwd: workspaceDir,
          version: '0.32.0',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': '2026-12-27T00:00:02.500Z',
              execution_id: 'exec-deleted',
              prompt_id: deletedPromptId,
              model: 'qwen3',
              duration_ms: 5,
            },
          },
        },
      ]
        .map((item) => JSON.stringify(item))
        .join('\n')}\n`,
    );

    // Test both warm JS and cold Rust paths (Rust falls back on sidecar match,
    // and JS rejects both abandoned and tombstoned telemetry records).
    for (const disableRust of ['1', '']) {
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', disableRust);
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');

      for (const badId of ['tel-abandoned', 'tel-deleted']) {
        resetSessionTranscriptIndexCacheForTest();
        const events: NativeTranscriptSelectModeEvent[] = [];
        setNativeTranscriptSelectModeHookForTest((e) => events.push(e));
        await expect(
          reader.readPage(sessionId, {
            beforeRecordId: badId,
            limit: 10,
          }),
        ).rejects.toThrow(InvalidSessionTranscriptCursorError);
        if (
          disableRust === '' &&
          resolveSessionScanner() &&
          !isRustTranscriptSelectDisabled()
        ) {
          expect(
            events.some(
              (e) =>
                e.op === 'page' &&
                e.mode === 'fallback' &&
                e.reason === 'telemetry_sidecar_before_record_id',
            ),
          ).toBe(true);
        }
      }
    }
  });

  it('reuses one active sidecar read per readPage when resolving beforeRecordId on uncached (>8 MiB) sidecars', async () => {
    const workspaceDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'telemetry-sidecar-reuse-'),
    );
    tempDirs.push(workspaceDir);
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
    const sessionId = '550e8400-e29b-41d4-a716-4466554400aa';
    const promptId = `${sessionId}########p1`;
    const reader = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      path.join(workspaceDir, '.runtime'),
      { allowPersistedIndexCache: false },
    );
    const transcriptPath = reader.getSessionFilePath(sessionId);
    const chatsDir = path.dirname(transcriptPath);
    await fsp.mkdir(chatsDir, { recursive: true });

    const mainLines: string[] = [];
    for (let i = 0; i < 20; i++) {
      mainLines.push(
        JSON.stringify({
          uuid: `m-${i}`,
          parentUuid: i === 0 ? null : `m-${i - 1}`,
          sessionId,
          timestamp: `2026-12-27T00:00:${String(i).padStart(2, '0')}.000Z`,
          type: 'user',
          promptId,
          cwd: workspaceDir,
          version: '0.32.0',
          message: { role: 'user', parts: [{ text: `prompt ${i}` }] },
        }),
      );
    }
    fs.writeFileSync(transcriptPath, `${mainLines.join('\n')}\n`);

    const padding = 'x'.repeat(4_000);
    const telLines: string[] = [];
    for (let i = 0; i < 2_600; i++) {
      telLines.push(
        JSON.stringify({
          uuid: i === 1_200 ? 'tel-anchor' : `tel-${i}`,
          parentUuid: i === 1_200 ? 'm-8' : `m-${i % 19}`,
          sessionId,
          timestamp: '2026-12-27T00:00:08.500Z',
          type: 'system',
          subtype: 'ui_telemetry',
          cwd: workspaceDir,
          version: '0.32.0',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': '2026-12-27T00:00:08.500Z',
              execution_id: `exec-${i}-${padding}`,
              prompt_id: promptId,
              model: 'qwen3',
              duration_ms: 5,
            },
          },
        }),
      );
    }
    const sidecarPath = sessionTelemetrySidecarPath(chatsDir, sessionId);
    fs.writeFileSync(sidecarPath, `${telLines.join('\n')}\n`);
    expect(fs.statSync(sidecarPath).size).toBeGreaterThan(8 * 1024 * 1024);

    // Prime the main transcript index in memory while keeping sidecar uncached.
    await reader.readPage(sessionId, { direction: 'backward', limit: 10 });

    const openSpy = vi.spyOn(fs.promises, 'open');
    const countSidecarOpens = (): number =>
      openSpy.mock.calls.filter((c) => String(c[0]) === sidecarPath).length;

    try {
      openSpy.mockClear();
      const bySidecar = await reader.readPage(sessionId, {
        beforeRecordId: 'tel-anchor',
        limit: 5,
      });
      expect(countSidecarOpens()).toBe(1);

      openSpy.mockClear();
      const byParent = await reader.readPage(sessionId, {
        beforeRecordId: 'm-8',
        limit: 5,
      });
      expect(countSidecarOpens()).toBe(1);
      expect(bySidecar.records.map((r) => r.uuid)).toEqual(
        byParent.records.map((r) => r.uuid),
      );
    } finally {
      openSpy.mockRestore();
    }
  });
});
