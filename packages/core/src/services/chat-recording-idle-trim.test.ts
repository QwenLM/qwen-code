/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ChatRecordingService } from './chatRecordingService.js';
import { ChatRecordingIdleTrimState } from './chat-recording-idle-trim.js';
import type { ChatRecord } from './chatRecordingService.js';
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
    expect(preInfo.activeBranchRecordCount).toBeGreaterThanOrEqual(3);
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

  it('appends a compression checkpoint when the method is borrowed on a recorder without idle-trim state', () => {
    const sid = '33333333-3333-4333-8333-333333333333';
    const { dir, recorder } = createRecorderFixture(sid);
    tempDirs.push(dir);
    recorder.recordUserMessage('turn one');
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'answer one' }],
    });

    // `retained-tail.integration.test.ts` borrows this prototype method on a
    // recorder-shaped object carrying only these members. The record must still
    // land: `recordChatCompression` swallows errors, so assert the append.
    const appended: ChatRecord[] = [];
    const borrowed = {
      activeBranchRecords: [],
      createBaseRecord: () => ({
        uuid: 'borrowed-1',
        parentUuid: null,
        type: 'system',
        sessionId: sid,
      }),
      appendRecord: (record: ChatRecord) => appended.push(record),
    } as unknown as ChatRecordingService;

    ChatRecordingService.prototype.recordChatCompression.call(borrowed, {
      info: {
        originalTokenCount: 9_000,
        newTokenCount: 900,
        compressionStatus: 1,
      },
      compressedHistory: [
        { role: 'user', parts: [{ text: 'summary' }] },
        { role: 'model', parts: [{ text: 'ack' }] },
      ],
    });

    expect(appended).toHaveLength(1);
    expect(appended[0]!.subtype).toBe('chat_compression');
    expect(
      (appended[0]!.systemPayload as { compressedHistory?: unknown[] })
        .compressedHistory,
    ).toHaveLength(2);
  });

  it('chains summaryPrefixLength from the tracked payload after an idle branch release', async () => {
    const sid = '44444444-4444-4444-8444-444444444444';
    const { dir, recorder } = createRecorderFixture(sid);
    tempDirs.push(dir);
    const compressedHistory = [
      { role: 'user' as const, parts: [{ text: 'stable summary' }] },
      { role: 'model' as const, parts: [{ text: 'stable ack' }] },
      { role: 'user' as const, parts: [{ text: 'live turn' }] },
    ];

    recorder.recordUserMessage('turn one');
    recorder.recordChatCompression({
      info: {
        originalTokenCount: 9_000,
        newTokenCount: 900,
        compressionStatus: 1,
      },
      compressedHistory,
      summaryPrefixLength: 2,
    });
    await recorder.flush();
    expect(recorder.releaseIdleBranchRecords()).toBeGreaterThan(0);

    // Branch records are gone, so only the tracked payload can carry the prefix.
    recorder.recordUserMessage('turn two');
    recorder.recordChatCompression({
      info: {
        originalTokenCount: 8_000,
        newTokenCount: 800,
        compressionStatus: 1,
      },
      compressedHistory,
    });
    await recorder.flush();

    const chain = await recorder.readActiveTranscriptChain();
    const last = chain.findLast((r) => r.subtype === 'chat_compression');
    expect(
      (last?.systemPayload as { summaryPrefixLength?: number })
        .summaryPrefixLength,
    ).toBe(2);
  });

  it('does not resurrect a compression payload that a rewind removed', async () => {
    const sid = '55555555-5555-4555-8555-555555555555';
    const { dir, recorder } = createRecorderFixture(sid);
    tempDirs.push(dir);

    recorder.recordUserMessage('turn one');
    recorder.recordChatCompression({
      info: {
        originalTokenCount: 9_000,
        newTokenCount: 900,
        compressionStatus: 1,
      },
      compressedHistory: [
        { role: 'user', parts: [{ text: 'old summary' }] },
        { role: 'model', parts: [{ text: 'old ack' }] },
      ],
      summaryPrefixLength: 2,
    });
    await recorder.flush();
    recorder.rewindRecording(0, { truncatedCount: 1 });

    recorder.recordUserMessage('fresh turn');
    recorder.recordChatCompression({
      info: {
        originalTokenCount: 7_000,
        newTokenCount: 700,
        compressionStatus: 1,
      },
      compressedHistory: [
        { role: 'user', parts: [{ text: 'different summary' }] },
        { role: 'model', parts: [{ text: 'different ack' }] },
      ],
    });
    await recorder.flush();

    const chain = await recorder.readActiveTranscriptChain();
    const last = chain.findLast((r) => r.subtype === 'chat_compression');
    expect(
      (last?.systemPayload as { summaryPrefixLength?: number })
        .summaryPrefixLength,
    ).toBe(0);
  });

  it('numbers restored turns like the live turn predicate, so a mid-turn user note cannot get a compression pruned', () => {
    const sid = '66666666-6666-4666-8666-666666666666';
    const base = (over: Record<string, unknown>) => ({
      sessionId: sid,
      uuid: 'u',
      parentUuid: null,
      timestamp: new Date().toISOString(),
      ...over,
    });
    const records = [
      base({
        uuid: 'u1',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'turn one' }] },
      }),
      base({
        uuid: 'u2',
        parentUuid: 'u1',
        type: 'user',
        subtype: 'mid_turn_user_message',
        message: { role: 'user', parts: [{ text: 'note' }] },
      }),
      base({
        uuid: 'c1',
        parentUuid: 'u2',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: { compressedHistory: [], summaryPrefixLength: 2 },
      }),
      base({
        uuid: 'u3',
        parentUuid: 'c1',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'turn two' }] },
      }),
    ];
    const state = new ChatRecordingIdleTrimState();
    state.resetFromRestoredRecords(records as never, 2, sid);
    expect(state.lastChatCompressionChain?.summaryPrefixLength).toBe(2);

    // Rewinding to turn index 1 drops turn two but keeps turn one's compression.
    state.collectAndPruneRewoundHooks(1, new Set());
    expect(state.lastChatCompressionChain?.summaryPrefixLength).toBe(2);
  });

  it('chains identically when a rewind after an idle release prunes the newest compression', async () => {
    const makeRecorder = (sid: string) => {
      const fixture = createRecorderFixture(sid);
      tempDirs.push(fixture.dir);
      return fixture.recorder;
    };
    const compressedHistory = [
      { role: 'user' as const, parts: [{ text: 'stable summary' }] },
      { role: 'model' as const, parts: [{ text: 'stable ack' }] },
      { role: 'user' as const, parts: [{ text: 'live turn' }] },
    ];
    const compress = (
      recorder: ChatRecordingService,
      originalTokenCount: number,
    ) =>
      recorder.recordChatCompression({
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount / 10,
          compressionStatus: 1,
        },
        compressedHistory,
      });

    const control = makeRecorder('77777777-7777-4777-8777-777777777777');
    const released = makeRecorder('88888888-8888-4888-8888-888888888888');
    for (const recorder of [control, released]) {
      recorder.recordUserMessage('turn one');
      recorder.recordChatCompression({
        info: {
          originalTokenCount: 9_000,
          newTokenCount: 900,
          compressionStatus: 1,
        },
        compressedHistory,
        summaryPrefixLength: 2,
      });
      recorder.recordUserMessage('turn two');
      compress(recorder, 8_000);
    }
    await control.flush();
    await released.flush();
    expect(released.releaseIdleBranchRecords()).toBeGreaterThan(0);

    for (const recorder of [control, released]) {
      recorder.rewindRecording(1, { truncatedCount: 1 });
      recorder.recordUserMessage('turn three');
      compress(recorder, 7_000);
    }
    await control.flush();
    await released.flush();

    const prefixOf = async (recorder: ChatRecordingService) => {
      const chain = await recorder.readActiveTranscriptChain();
      const last = chain.findLast((r) => r.subtype === 'chat_compression');
      return (last?.systemPayload as { summaryPrefixLength?: number })
        .summaryPrefixLength;
    };
    expect(await prefixOf(control)).toBe(2);
    expect(await prefixOf(released)).toBe(2);
  });

  it('retains only compression chain prefixes so superseded history tails can be reclaimed', async () => {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const makePayload = (turn: number) => ({
      info: {
        originalTokenCount: 10_000,
        newTokenCount: 1_000,
        compressionStatus: 1,
      },
      summaryPrefixLength: 1,
      compressedHistory: [
        { role: 'user' as const, parts: [{ text: `summary-${turn}` }] },
        {
          role: 'user' as const,
          parts: [{ text: `payload-${turn}-` + 'z'.repeat(64 * 1024) }],
        },
      ],
    });
    const base = (uuid: string, payload: unknown) => ({
      uuid,
      parentUuid: null,
      type: 'system',
      sessionId: 's',
      timestamp: new Date().toISOString(),
      subtype: 'chat_compression',
      systemPayload: payload,
    });
    const state = new ChatRecordingIdleTrimState();
    const recordFirst = (): WeakRef<object> => {
      const first = makePayload(1);
      const ref = new WeakRef(first.compressedHistory[1]!);
      state.recordAppended(base('c1', first) as never, 1);
      return ref;
    };
    const firstTailRef = recordFirst();
    state.recordAppended(base('c2', makePayload(2)) as never, 2);

    expect(state.lastChatCompressionChain).toEqual({
      summaryPrefixLength: 1,
      compressedHistory: [{ role: 'user', parts: [{ text: 'summary-2' }] }],
    });
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      gc();
    }
    expect(firstTailRef.deref()).toBeUndefined();
  });
});
