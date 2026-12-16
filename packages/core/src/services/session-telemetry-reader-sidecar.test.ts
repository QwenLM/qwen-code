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
import { sessionTelemetrySidecarPath } from './session-telemetry-sidecar.js';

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
});
