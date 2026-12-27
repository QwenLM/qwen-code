/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import { SessionTranscriptReader } from './session-transcript-reader.js';
import { SessionService } from './sessionService.js';
import {
  moveSessionTelemetrySidecar,
  sessionTelemetrySidecarPath,
} from './session-telemetry-sidecar.js';
import { mergeReplayTelemetry } from './session-transcript-telemetry.js';
import { Storage } from '../config/storage.js';

const tempDirs: string[] = [];

afterEach(async () => {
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
});
