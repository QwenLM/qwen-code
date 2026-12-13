/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { GenerateContentResponse } from '@google/genai';
import type { Config } from '../../config/config.js';
import { UsageHistory } from '../../telemetry/usage-history.js';
import { LoggingContentGenerator } from './index.js';
import { AuthType, type ContentGenerator } from '../contentGenerator.js';

function createHarness() {
  const config = {
    getSessionId: () => 'usage-history-session',
    getWorkingDir: () => process.cwd(),
    getChatRecordingService: () => undefined,
    getContentGeneratorConfig: () => ({
      authType: AuthType.USE_OPENAI,
      enableOpenAILogging: false,
    }),
    getAuthType: () => AuthType.USE_OPENAI,
    getTelemetryUserId: () => undefined,
    getTelemetryLogPromptsEnabled: () => false,
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetrySensitiveSpanAttributeMaxLength: () => 1024,
    notifyRequestLifecycle: vi.fn(),
    getUserMemory: () => '',
    getAutoMemoryPrompt: () => '',
    getAutoCompactThreshold: () => undefined,
    getToolRegistry: () => ({ getTool: () => undefined }),
    getSkillManager: () => null,
  } as unknown as Config;
  const history = new UsageHistory(config, config.getSessionId());
  const wrapped = {
    generateContent: vi.fn(),
    generateContentStream: vi.fn(),
    embedContent: vi.fn(),
  } as unknown as ContentGenerator;
  const generator = new LoggingContentGenerator(wrapped, config, {
    model: 'test-model',
    authType: AuthType.USE_OPENAI,
  });
  return { config, history, wrapped, generator };
}

function response(id: string) {
  const res = new GenerateContentResponse();
  res.responseId = id;
  res.modelVersion = 'test-model';
  res.candidates = [
    {
      content: { role: 'model', parts: [{ text: 'ok' }] },
      finishReason: 'STOP' as never,
      index: 0,
    },
  ];
  return res;
}

const request = () =>
  ({
    model: 'test-model',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  }) as never;

afterEach(() => {
  vi.useRealTimers();
});

it('excludes internal side-query responses and errors from UsageHistory', async () => {
  const { history, wrapped, generator } = createHarness();
  history.beginTurn('user-turn-1');
  const userRes = response('user-ok');
  userRes.usageMetadata = {
    promptTokenCount: 100,
    cachedContentTokenCount: 80,
  };
  vi.mocked(wrapped.generateContent)
    .mockResolvedValueOnce(response('internal-ok'))
    .mockRejectedValueOnce(new Error('internal-fail'))
    .mockResolvedValueOnce(userRes);
  await generator.generateContent(request(), 'side-query:title');
  await expect(
    generator.generateContent(request(), 'side-query:summary'),
  ).rejects.toThrow('internal-fail');
  await generator.generateContent(request(), 'user-turn-1');
  const snap = history.snapshot();
  expect(snap.usageHistory.minutes).toMatchObject([
    {
      requests: 1,
      errors: 0,
      cacheInput: 100,
      cached: 80,
      contextTokens: 100,
    },
  ]);
  expect(snap.usageHistory.turns[0]).toMatchObject({
    requests: 1,
    errors: 0,
  });
  expect(snap.executionSpans).toMatchObject([
    { kind: 'model', turnId: 'user-turn-1', label: 'test-model' },
  ]);
});

it('counts an idle-timeout request once despite a late stream chunk', async () => {
  vi.useFakeTimers();
  const { history, wrapped, generator } = createHarness();
  history.beginTurn('timeout-turn');
  let release!: () => void;
  const blocker = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(wrapped.generateContentStream).mockResolvedValue(
    (async function* () {
      await blocker;
      yield response('late-chunk');
    })(),
  );
  const stream = await generator.generateContentStream(
    request(),
    'timeout-turn',
  );
  const iterator = stream[Symbol.asyncIterator]();
  const pending = iterator.next();
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  release();
  const late = await pending;
  expect(late.done).toBe(false);
  const tail = await iterator.next();
  expect(tail.done).toBe(true);
  vi.useRealTimers();
  const snap = history.snapshot();
  expect(snap.usageHistory.minutes).toMatchObject([{ requests: 1, errors: 1 }]);
  expect(snap.usageHistory.turns[0]).toMatchObject({
    requests: 1,
    errors: 1,
  });
  expect(snap.executionSpans).toMatchObject([
    { kind: 'model', turnId: 'timeout-turn', label: 'test-model' },
  ]);
});
