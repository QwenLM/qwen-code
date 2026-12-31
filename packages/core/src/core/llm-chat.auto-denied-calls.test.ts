/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import { LlmChat } from './llm-chat.js';
import type { Config } from '../config/config.js';
import {
  isAutoDeniedCall,
  recordAutoDeniedCall,
} from '../permissions/classifier-transcript.js';
import {
  content,
  drain,
  fnCall,
  fnResponse,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

describe('LlmChat AUTO-mode denial records', () => {
  const generateContentStream = vi.fn();
  let config: Config;
  let chat: LlmChat;

  const rmPart = () =>
    fnCall('run_shell_command', { command: 'rm data/ledger.csv' }, 'call-1');
  const deniedTurn = () => [
    userText('clean up'),
    content('model', rmPart()),
    content(
      'user',
      fnResponse('run_shell_command', { error: 'blocked' }, 'call-1'),
    ),
  ];
  const compact = () =>
    chat.setHistory([userText('summary'), modelText('ack')]);
  const lastCall = () =>
    chat
      .getHistory()
      .flatMap((entry) => entry.parts ?? [])
      .findLast((part) => part.functionCall)!.functionCall!;
  const send = async (parts: Part[], target = chat) => {
    generateContentStream.mockResolvedValueOnce(
      streamOf(modelChunk(parts, 'STOP')),
    );
    await drain(
      await target.sendMessageStream(
        'test-model',
        { message: 'continue' },
        'prompt-1',
      ),
    );
  };

  beforeEach(() => {
    generateContentStream.mockReset();
    config = {
      getSessionId: () => 'session-1',
      getTelemetryLogPromptsEnabled: () => false,
      getUsageStatisticsEnabled: () => false,
      getDebugMode: () => false,
      getContentGeneratorConfig: () => ({
        authType: 'gemini',
        model: 'test-model',
      }),
      getModel: () => 'test-model',
      getModelRouteIdentity: () => 'test-model@test',
      getProjectRoot: () => '/test',
      getTargetDir: () => '/test',
      getCliVersion: () => '1.0.0',
      storage: { getProjectTempDir: () => '/test/temp' },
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
      getDebugLogger: () => ({ debug() {}, warn() {}, info() {} }),
      getApprovalMode: () => 'default',
      takePendingManualPlanExitNotice: () => undefined,
      getFileReadCache: () => ({
        clear() {},
        markAllReadsEvictedFromHistory() {},
      }),
      getRestoreAskUserQuestion: () => false,
      getChatRecordingService: () => undefined,
      getLlmClient: () => ({
        getChat: () => chat,
        getHistoryTail: (count: number, curated: boolean) =>
          chat.getHistoryTail(count, curated),
      }),
    } as unknown as Config;
    chat = new LlmChat(config, {}, deniedTurn());
    recordAutoDeniedCall(config, 'call-1');
    expect(isAutoDeniedCall(config, lastCall())).toBe(true);
  });

  it('does not mark an identical call that reuses the id after compaction', async () => {
    compact();
    await send([rmPart()]);

    expect(lastCall()).toMatchObject(rmPart().functionCall!);
    expect(isAutoDeniedCall(config, lastCall())).toBe(false);
  });

  it('does not mark an identical call that addHistory brings in after compaction', () => {
    compact();
    chat.addHistory(userText('delete it'));
    chat.addHistory(content('model', rmPart()));

    expect(isAutoDeniedCall(config, lastCall())).toBe(false);
  });

  it('keeps the mark on a denied call that compaction retained', async () => {
    chat.setHistory([userText('summary'), modelText('ack'), ...deniedTurn()]);
    const denied = lastCall();
    await send([rmPart()]);

    expect(isAutoDeniedCall(config, denied)).toBe(true);
    expect(lastCall().id).toBe('call-1__qwen_dup_2');
    expect(isAutoDeniedCall(config, lastCall())).toBe(false);
  });

  it('keeps the mark while the history is unloaded and reloaded', async () => {
    const history = chat.getHistory();
    chat.setHistory([]);
    chat.setHistory(history);
    await send([{ text: 'ok' }]);

    expect(isAutoDeniedCall(config, lastCall())).toBe(true);
  });

  it('ignores the history of another chat on the same config', async () => {
    await send([rmPart()], new LlmChat(config));

    expect(isAutoDeniedCall(config, lastCall())).toBe(true);
  });
});
