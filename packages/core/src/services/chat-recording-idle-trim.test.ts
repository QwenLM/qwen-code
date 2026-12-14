/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ChatRecordingService } from './chatRecordingService.js';
import { SessionService } from './sessionService.js';

function createRecorderFixture(sessionId: string): {
  dir: string;
  recorder: ChatRecordingService;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-rec-idle-trim-'));
  const projectDir = path.join(dir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  Storage.setRuntimeBaseDir(path.join(dir, '.qwen'));
  const storage = new Storage(projectDir);
  const sessionService = new SessionService(projectDir);
  const mockConfig = {
    getSessionId: () => sessionId,
    getProjectRoot: () => projectDir,
    getTargetDir: () => projectDir,
    getCwd: () => projectDir,
    getWorkingDir: () => projectDir,
    getCliVersion: () => '1.0.0',
    getModel: () => 'qwen3-coder-plus',
    getFastModel: () => undefined,
    getAuthType: () => 'openai',
    getApprovalMode: () => 'default',
    isInteractive: () => false,
    getDebugMode: () => false,
    getChatRecordingEnabled: () => true,
    getResumedSessionData: () => undefined,
    getSessionService: () => sessionService,
    getToolRegistry: () => ({ getTool: () => undefined }),
    storage,
  } as unknown as Config;
  const recorder = new ChatRecordingService(mockConfig, undefined, false);
  return { dir, recorder };
}

describe('ChatRecordingService idle branch trim', () => {
  const tempDirs: string[] = [];
  const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases activeBranchRecords while keeping compression chaining, rewind hook invalidation, and branch checkpoints intact', async () => {
    const sid = '11111111-1111-4111-8111-111111111111';
    const { dir, recorder } = createRecorderFixture(sid);
    tempDirs.push(dir);

    recorder.recordUserMessage(
      'turn one',
      undefined,
      undefined,
      `${sid}########1`,
    );
    recorder.recordUiTelemetryEvent({
      'event.name': 'hook_lifecycle',
      sessionId: sid,
      promptId: `${sid}########1`,
      executionId: 'hook-exec-1',
      hookEventName: 'UserPromptSubmit',
      hookName: 'test-hook',
      phase: 'started',
      startedAt: Date.now(),
    } as unknown as Parameters<
      ChatRecordingService['recordUiTelemetryEvent']
    >[0]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'answer one' }],
    });
    recorder.recordChatCompression({
      info: {
        originalTokenCount: 50_000,
        newTokenCount: 5_000,
        compressionStatus: 1,
      },
      compressedHistory: [
        { role: 'user', parts: [{ text: 'summary 1' }] },
        { role: 'model', parts: [{ text: 'ack 1' }] },
      ],
    });
    await recorder.flush();

    const preInfo = recorder.getIdleHibernationInfo();
    expect(preInfo.canHibernate).toBe(true);
    expect(preInfo.activeBranchRecordCount).toBeGreaterThanOrEqual(4);
    expect(preInfo.conversationFilePath).toBeTruthy();

    const released = recorder.releaseIdleBranchRecords();
    expect(released).toBe(preInfo.activeBranchRecordCount);
    expect(recorder.getIdleHibernationInfo().activeBranchRecordCount).toBe(0);

    // Compression after idle trim still sees prior compression metadata.
    recorder.recordUserMessage(
      'turn two',
      undefined,
      undefined,
      `${sid}########2`,
    );
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'answer two' }],
    });
    recorder.recordChatCompression({
      info: {
        originalTokenCount: 40_000,
        newTokenCount: 4_000,
        compressionStatus: 1,
      },
      compressedHistory: [
        { role: 'user', parts: [{ text: 'summary 2' }] },
        { role: 'model', parts: [{ text: 'ack 2' }] },
      ],
    });
    await recorder.flush();

    // Trim again, then rewind past turn 1: hook-exec-1 from before trim must
    // still be invalidated.
    expect(recorder.releaseIdleBranchRecords()).toBeGreaterThan(0);
    recorder.rewindRecording(0, { truncatedCount: 2 });
    recorder.recordUiTelemetryEvent({
      'event.name': 'hook_lifecycle',
      sessionId: sid,
      promptId: `${sid}########1`,
      executionId: 'hook-exec-1',
      hookEventName: 'UserPromptSubmit',
      hookName: 'test-hook',
      phase: 'started',
      startedAt: Date.now(),
    } as unknown as Parameters<
      ChatRecordingService['recordUiTelemetryEvent']
    >[0]);
    await recorder.flush();

    const chain = await recorder.readActiveTranscriptChain();
    expect(
      chain.some(
        (r) =>
          r.subtype === 'ui_telemetry' &&
          (r.systemPayload as { uiEvent?: { executionId?: string } })?.uiEvent
            ?.executionId === 'hook-exec-1',
      ),
    ).toBe(false);
  });

  it('refuses hibernation when a pending tool call is open or when recording has not persisted any turn', async () => {
    const sid = '22222222-2222-4222-8222-222222222222';
    const { dir, recorder } = createRecorderFixture(sid);
    tempDirs.push(dir);

    // Fresh recorder with no records cannot hibernate.
    expect(recorder.getIdleHibernationInfo().canHibernate).toBe(false);
    expect(recorder.releaseIdleBranchRecords()).toBe(0);

    // Open tool call without tool_result blocks hibernation.
    recorder.recordUserMessage('run tool');
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [
        {
          functionCall: {
            id: 'call-open-1',
            name: 'read_file',
            args: { path: 'a.ts' },
          },
        },
      ],
    });
    await recorder.flush();

    expect(recorder.getIdleHibernationInfo().canHibernate).toBe(false);
    expect(recorder.releaseIdleBranchRecords()).toBe(0);
  });
});
