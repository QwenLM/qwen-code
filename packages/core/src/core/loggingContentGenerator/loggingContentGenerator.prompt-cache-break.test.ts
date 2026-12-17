/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * How LoggingContentGenerator starts and finishes the prompt cache check.
 * These cases live beside loggingContentGenerator.test.ts, on a real
 * generator over a stub, so that file does not keep growing.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GenerateContentResponse,
  type GenerateContentResponseUsageMetadata,
} from '@google/genai';
import type { Config } from '../../config/config.js';
import {
  isSideRequest,
  runAsSideRequest,
} from '../../utils/side-request-context.js';
import {
  AuthType,
  type ContentGenerator,
  type ContentGeneratorConfig,
} from '../contentGenerator.js';
import { LoggingContentGenerator } from './index.js';

const promptCacheCheck = vi.hoisted(() => ({
  begin: vi.fn(),
  sideRequestAtBegin: [] as boolean[],
  traceSessionId: undefined as string | undefined,
}));

vi.mock('../../telemetry/prompt-cache-break-tracking.js', () => ({
  beginPromptCacheBreakCheck: (...args: unknown[]) =>
    promptCacheCheck.begin(...args),
}));

vi.mock('../../telemetry/session-context.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../telemetry/session-context.js')>();
  return {
    ...actual,
    getSessionIdFromContext: (
      ...args: Parameters<typeof actual.getSessionIdFromContext>
    ) =>
      promptCacheCheck.traceSessionId ??
      actual.getSessionIdFromContext(...args),
  };
});

const SESSION_ID = 'owner-session';

const config = {
  getSessionId: () => SESSION_ID,
  getWorkingDir: () => process.cwd(),
  getChatRecordingService: () => undefined,
  getContentGeneratorConfig: () => ({ enableOpenAILogging: false }),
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

function harness(overrides: Partial<ContentGeneratorConfig> = {}) {
  const wrapped = {
    generateContent: vi.fn(),
    generateContentStream: vi.fn(),
    embedContent: vi.fn(),
  } as unknown as ContentGenerator;
  const generator = new LoggingContentGenerator(wrapped, config, {
    model: 'test-model',
    authType: AuthType.USE_OPENAI,
    ...overrides,
  });
  return { wrapped, generator };
}

function response(id: string, usage?: GenerateContentResponseUsageMetadata) {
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
  if (usage) res.usageMetadata = usage;
  return res;
}

async function* chunks(...items: Array<GenerateContentResponse | Error>) {
  for (const item of items) {
    if (item instanceof Error) throw item;
    yield item;
  }
}

async function drain(stream: AsyncGenerator<GenerateContentResponse>) {
  for await (const _ of stream) {
    // drain
  }
}

const hi = { role: 'user', parts: [{ text: 'hi' }] };
const request = () => ({ model: 'test-model', contents: [hi] }) as never;
const cachedUsage = {
  promptTokenCount: 50_000,
  candidatesTokenCount: 20,
  totalTokenCount: 50_020,
  cachedContentTokenCount: 48_000,
};

describe('prompt cache break check', () => {
  const complete = vi.fn();

  beforeEach(() => {
    complete.mockReset();
    promptCacheCheck.begin.mockReset();
    promptCacheCheck.begin.mockImplementation(() => {
      promptCacheCheck.sideRequestAtBegin.push(isSideRequest());
      return complete;
    });
    promptCacheCheck.sideRequestAtBegin = [];
    promptCacheCheck.traceSessionId = undefined;
  });

  it('keys the check by the session that owns the chat, not the trace context', async () => {
    promptCacheCheck.traceSessionId = 'trace-session';
    const { wrapped, generator } = harness();
    vi.mocked(wrapped.generateContentStream).mockResolvedValue(
      chunks(response('r1')),
    );

    await drain(await generator.generateContentStream(request(), 'prompt-1'));

    expect(promptCacheCheck.begin.mock.calls[0]?.[0]).toMatchObject({
      sessionId: SESSION_ID,
    });
  });

  it('starts before the request is sent and finishes with the last usage of the stream', async () => {
    const { wrapped, generator } = harness();
    vi.mocked(wrapped.generateContentStream).mockResolvedValue(
      chunks(response('r0'), response('r1', cachedUsage)),
    );

    const stream = runAsSideRequest(() =>
      generator.generateContentStream(request(), 'prompt-1'),
    );
    expect(promptCacheCheck.sideRequestAtBegin).toEqual([true]);
    expect(complete).not.toHaveBeenCalled();
    await drain(await stream);

    const [{ sessionId, promptId, request: built }] = promptCacheCheck.begin
      .mock.calls[0] as [
      {
        sessionId: string;
        promptId: string;
        request: () => { model: string; contents: unknown };
      },
    ];
    expect(sessionId).toBe(SESSION_ID);
    expect(promptId).toBe('prompt-1');
    expect(built()).toMatchObject({ model: 'test-model', contents: [hi] });
    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0][0]).toBe(cachedUsage);
  });

  it('does not finish a stream that fails', async () => {
    const { wrapped, generator } = harness();
    vi.mocked(wrapped.generateContentStream).mockResolvedValue(
      chunks(response('r0'), new Error('boom')),
    );

    const stream = await generator.generateContentStream(request(), 'p-1');

    await expect(drain(stream)).rejects.toThrow('boom');
    expect(complete).not.toHaveBeenCalled();
  });

  it('finishes a non-stream call with its usage', async () => {
    const { wrapped, generator } = harness();
    vi.mocked(wrapped.generateContent).mockResolvedValue(
      response('r1', cachedUsage),
    );

    await generator.generateContent(request(), 'prompt-1');

    expect(promptCacheCheck.sideRequestAtBegin).toEqual([false]);
    expect(complete).toHaveBeenCalledWith(cachedUsage);
  });

  it('passes the requested Anthropic cache lifetime', async () => {
    const { wrapped, generator } = harness({
      authType: AuthType.USE_ANTHROPIC,
      cacheRetention: '1h',
    });
    vi.mocked(wrapped.generateContent).mockResolvedValue(response('r1'));

    await generator.generateContent(request(), 'prompt-1');

    expect(promptCacheCheck.begin).toHaveBeenCalledWith(
      expect.objectContaining({ cacheLifetimeMs: 60 * 60_000 }),
    );
  });

  it('keeps the request going when the check throws', async () => {
    promptCacheCheck.begin.mockImplementation(() => {
      throw new Error('hash failed');
    });
    const { wrapped, generator } = harness();
    vi.mocked(wrapped.generateContent).mockResolvedValue(response('r1'));

    const result = await generator.generateContent(request(), 'prompt-1');

    expect(result.responseId).toBe('r1');
  });
});
