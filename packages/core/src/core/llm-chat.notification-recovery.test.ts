/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { LlmChat } from './llm-chat.js';
import { detectTurnInterruption } from './turn-interruption.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

function makeConfig(generateContentStream: unknown): Config {
  return {
    getSessionId: () => 'notification-recovery-session',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      authType: 'gemini',
      model: 'test-model',
    }),
    getModel: () => 'test-model',
    getModelRouteIdentity: () => 'test-model@test',
    setModel: () => {},
    getProjectRoot: () => '/tmp/notification-recovery',
    getTargetDir: () => '/tmp/notification-recovery',
    getCliVersion: () => '1.0.0',
    storage: { getProjectTempDir: () => '/tmp/notification-recovery' },
    getToolRegistry: () => ({ getTool: () => undefined }),
    getContentGenerator: () => ({ generateContentStream }),
    getEffectiveInputModalities: () => ({ image: true }),
    getBaseLlmClient: () => undefined,
    getModelFallbacks: () => [],
    getChatCompression: () => undefined,
    getClearContextOnIdle: () => ({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    }),
    getAutoCompactThreshold: () => undefined,
    getHookSystem: () => undefined,
    getDebugLogger: () => ({
      debug: () => {},
      warn: () => {},
      info: () => {},
    }),
    getApprovalMode: () => 'default',
    takePendingManualPlanExitNotice: () => undefined,
    restorePendingManualPlanExitNotice: () => {},
    getFileReadCache: () => ({
      clear: () => {},
      markAllReadsEvictedFromHistory: () => {},
    }),
    getRestoreAskUserQuestion: () => false,
    getChatRecordingService: () => undefined,
  } as unknown as Config;
}

describe('LlmChat delivered notification recovery (#12042)', () => {
  it('keeps a failed delivered notification turn recoverable across history views while leaving unmarked envelopes clean', async () => {
    const envelope =
      '<task-notification><task-id>worker-1</task-id>' +
      '<status>completed</status><summary>done</summary></task-notification>';
    const generateContentStream = vi.fn().mockImplementation(async () =>
      (async function* () {
        yield* [];
        throw new Error('simulated mid-stream failure');
      })(),
    );
    const baseHistory: Content[] = [
      { role: 'user', parts: [{ text: 'start background work' }] },
      { role: 'model', parts: [{ text: 'Started.' }] },
    ];

    const chat = new LlmChat(makeConfig(generateContentStream), {}, [
      ...baseHistory,
    ]);
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: [{ text: envelope }] },
      'notif-turn-1',
      undefined,
      { deliveredNotificationTurn: true },
    );
    await expect(
      (async () => {
        for await (const _event of stream) {
          // drain until mid-stream failure
        }
      })(),
    ).rejects.toThrow('simulated mid-stream failure');

    for (const view of [
      chat.getHistory(),
      chat.getHistoryShallow(),
      chat.getHistoryForRecovery(50),
    ]) {
      expect(detectTurnInterruption(view)).toEqual({
        kind: 'interrupted_prompt',
        parts: [{ text: envelope }],
      });
    }

    // Control: a cold/unmarked bare envelope in history still trims to none.
    const coldChat = new LlmChat(makeConfig(generateContentStream), {}, [
      ...baseHistory,
      { role: 'user', parts: [{ text: envelope }] },
    ]);
    expect(detectTurnInterruption(coldChat.getHistory())).toEqual({
      kind: 'none',
    });
  });
});
