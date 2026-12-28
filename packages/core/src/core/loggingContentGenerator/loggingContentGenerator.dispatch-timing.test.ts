/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  GenerateContentResponse,
  type GenerateContentParameters,
} from '@google/genai';
import type { Config } from '../../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import { AuthType } from '../contentGenerator.js';
import { LoggingContentGenerator } from './index.js';
import { markRequestDispatched } from './request-dispatch.js';
import { logApiResponse } from '../../telemetry/loggers.js';
import { endLLMRequestSpan } from '../../telemetry/index.js';
import { withAuxiliaryRequestTiming } from '../../utils/auxiliary-request-context.js';

vi.mock('../../telemetry/loggers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../telemetry/loggers.js')>();
  return {
    ...actual,
    logApiRequest: vi.fn(),
    logApiResponse: vi.fn(),
    logApiError: vi.fn(),
  };
});

vi.mock('../../telemetry/session-tracing.js', () => ({
  startLLMRequestSpanWithContext: vi.fn(
    (model: string, promptId: string, options?: { sessionId?: string }) => {
      const span = {
        __spanName: 'qwen-code.llm_request',
        setStatus: vi.fn(),
        setAttribute: vi.fn(),
        setAttributes: vi.fn(),
        end: vi.fn(),
        spanContext: () => ({
          traceId: 'a'.repeat(32),
          spanId: 'b'.repeat(16),
          traceFlags: 1,
        }),
      };
      return {
        span,
        context: {
          label: 'qwen-code.llm_request',
          span,
          model,
          promptId,
          getValue: () => options?.sessionId,
        },
      };
    },
  ),
}));

vi.mock('../../telemetry/gen-ai-request.js', () => ({
  createGenAiExchange: vi.fn((parent: unknown) => ({
    context: parent,
    controller: { finalize: vi.fn(() => undefined) },
  })),
}));

vi.mock('../../telemetry/index.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../telemetry/index.js')>();
  return {
    ...actual,
    endLLMRequestSpan: vi.fn(),
    addSystemPromptAttributes: vi.fn(),
    addToolSchemaAttributes: vi.fn(),
    addModelOutputAttributes: vi.fn(),
    isTelemetrySdkInitialized: vi.fn(() => false),
    areSensitiveSpanAttributesEnabled: vi.fn(() => false),
  };
});

function createConfig(): Config {
  return {
    getContentGeneratorConfig: () => ({}),
    getAuthType: () => AuthType.USE_OPENAI,
    getWorkingDir: () => process.cwd(),
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetryLogPromptsEnabled: () => false,
    getTelemetrySensitiveSpanAttributeMaxLength: () => 1024 * 1024,
    getTelemetryUserId: () => undefined,
    getSessionId: () => 'test-session',
    getChatRecordingService: () => undefined,
    getUsageStatisticsEnabled: () => false,
    notifyRequestLifecycle: vi.fn(),
    getUserMemory: () => '',
    getAutoMemoryPrompt: () => '',
    getAutoCompactThreshold: () => undefined,
    getToolRegistry: () => ({ getTool: () => undefined }),
    getSkillManager: () => null,
  } as unknown as Config;
}

function createResponse(
  responseId: string,
  text?: string,
  usageMetadata?: GenerateContentResponse['usageMetadata'],
  finishReason?: string,
): GenerateContentResponse {
  const response = new GenerateContentResponse();
  response.responseId = responseId;
  response.modelVersion = 'test-model';
  response.usageMetadata = usageMetadata;
  response.candidates = [
    {
      content: {
        role: 'model',
        parts: text ? [{ text }] : [],
      },
      finishReason: finishReason as never,
      index: 0,
      safetyRatings: [],
    },
  ];
  return response;
}

const helloRequest = () =>
  ({
    model: 'test-model',
    contents: 'Hello',
  }) as unknown as GenerateContentParameters;

function makeGenerator(wrapped: {
  generate?: ContentGenerator['generateContent'];
  stream: ContentGenerator['generateContentStream'];
}) {
  const contentGenerator: ContentGenerator = {
    generateContent: wrapped.generate ?? vi.fn(),
    generateContentStream: wrapped.stream,
    embedContent: vi.fn(),
  } as ContentGenerator;
  const overrides: Partial<ContentGeneratorConfig> = {};
  return new LoggingContentGenerator(contentGenerator, createConfig(), {
    model: 'test-model',
    authType: AuthType.USE_OPENAI,
    ...overrides,
  });
}

async function runStream(
  generator: LoggingContentGenerator,
  promptId: string,
): Promise<void> {
  const stream = await generator.generateContentStream(
    helloRequest(),
    promptId,
  );
  for await (const _chunk of stream) {
    // consume
  }
}

const loggedResponses = () =>
  vi.mocked(logApiResponse).mock.calls.map((call) => call[1]);

describe('LoggingContentGenerator dispatch timing', () => {
  it('times TTFT from the latest outbound dispatch before stream open', async () => {
    let wallClockMs = 0;
    let monotonicClockMs = 0;
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => wallClockMs);
    const performanceNowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => monotonicClockMs);
    const stream = vi.fn().mockImplementation(async () => {
      wallClockMs = 200;
      monotonicClockMs = 200;
      markRequestDispatched();
      // Simulated SDK retry backoff before the retry attempt dispatches.
      wallClockMs = 600;
      monotonicClockMs = 600;
      markRequestDispatched();
      return (async function* () {
        wallClockMs = 1000;
        monotonicClockMs = 1000;
        yield createResponse('r1', 'a');
        wallClockMs = 1500;
        monotonicClockMs = 1500;
        yield createResponse('r1', 'b');
        wallClockMs = 1600;
        monotonicClockMs = 1600;
        yield createResponse(
          'r1',
          undefined,
          {
            promptTokenCount: 10,
            candidatesTokenCount: 40,
            totalTokenCount: 50,
          },
          'STOP',
        );
      })();
    });

    try {
      await runStream(makeGenerator({ stream }), 'prompt-dispatch');
      expect(loggedResponses()[0]).toMatchObject({
        duration_ms: 1600,
        ttft_ms: 400,
        generation_ms: 500,
        first_visible_offset_ms: 1000,
      });
    } finally {
      dateNowSpy.mockRestore();
      performanceNowSpy.mockRestore();
    }
  });

  it('keeps the outer dispatch anchor when a nested call marks after the outer mark', async () => {
    let now = 0;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const generator = makeGenerator({
      generate: vi.fn().mockImplementation(async () => {
        now = 500;
        markRequestDispatched();
        return createResponse('inner');
      }),
      stream: vi.fn().mockImplementation(async () => {
        now = 200;
        markRequestDispatched();
        await generator.generateContent(helloRequest(), 'nested');
        return (async function* () {
          now = 1000;
          yield createResponse('outer', 'ok');
        })();
      }),
    });

    try {
      await runStream(generator, 'outer');
      const responses = loggedResponses();
      expect(
        responses.find((response) => response.response_id === 'inner')?.ttft_ms,
      ).toBeUndefined();
      expect(
        responses.find((response) => response.response_id === 'outer')?.ttft_ms,
      ).toBe(800);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('marks logged responses as timing_excluded inside an auxiliary timing context', async () => {
    let wallClockMs = 0;
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => wallClockMs);
    const performanceNowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => wallClockMs);
    const stream = vi.fn().mockImplementation(async () => {
      wallClockMs = 100;
      markRequestDispatched();
      return (async function* () {
        wallClockMs = 300;
        yield createResponse('r1', 'hi');
        wallClockMs = 400;
        yield createResponse(
          'r1',
          undefined,
          {
            promptTokenCount: 10,
            candidatesTokenCount: 2,
            totalTokenCount: 12,
          },
          'STOP',
        );
      })();
    });

    try {
      await withAuxiliaryRequestTiming(() =>
        runStream(makeGenerator({ stream }), 'session-1########2'),
      );
      expect(loggedResponses().at(-1)?.timing_excluded).toBe(true);
      expect(endLLMRequestSpan).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ timingExcluded: true }),
      );

      // Control: non-auxiliary request does not set timingExcluded.
      await runStream(makeGenerator({ stream }), 'session-1########3');
      expect(
        vi.mocked(endLLMRequestSpan).mock.calls.at(-1)?.[1]?.timingExcluded,
      ).toBeUndefined();

      // Non-stream success & error inside auxiliary timing context.
      await withAuxiliaryRequestTiming(() =>
        makeGenerator({
          stream,
          generate: vi.fn().mockResolvedValue(createResponse('g1', 'ok')),
        }).generateContent(helloRequest(), 'session-1########4'),
      );
      expect(endLLMRequestSpan).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ timingExcluded: true }),
      );

      await expect(
        withAuxiliaryRequestTiming(() =>
          makeGenerator({
            stream,
            generate: vi.fn().mockRejectedValue(new Error('boom')),
          }).generateContent(helloRequest(), 'session-1########5'),
        ),
      ).rejects.toThrow('boom');
      expect(endLLMRequestSpan).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ timingExcluded: true }),
      );

      // Stream outer creation failure inside auxiliary timing context.
      await expect(
        withAuxiliaryRequestTiming(() =>
          makeGenerator({
            stream: vi.fn().mockRejectedValue(new Error('stream-init')),
          }).generateContentStream(helloRequest(), 'session-1########6'),
        ),
      ).rejects.toThrow('stream-init');
      expect(endLLMRequestSpan).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ timingExcluded: true }),
      );
    } finally {
      dateNowSpy.mockRestore();
      performanceNowSpy.mockRestore();
    }
  });

  it('forwards timingExcluded on stream idle-timeout inside an auxiliary timing context', async () => {
    vi.useFakeTimers();
    try {
      const stalledStream = vi.fn().mockImplementation(async () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise<IteratorResult<GenerateContentResponse>>(
                () => undefined,
              ),
          };
        },
      }));
      const iter = await withAuxiliaryRequestTiming(() =>
        makeGenerator({ stream: stalledStream }).generateContentStream(
          helloRequest(),
          'session-1########7',
        ),
      );
      const nextPromise = iter.next();
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
      expect(endLLMRequestSpan).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ timingExcluded: true }),
      );
      void nextPromise;
    } finally {
      vi.useRealTimers();
    }
  });
});
