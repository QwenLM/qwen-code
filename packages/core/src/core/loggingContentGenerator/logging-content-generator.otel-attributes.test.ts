/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { trace } from '@opentelemetry/api';
import type {
  GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType, type ContentGenerator } from '../contentGenerator.js';
import { LoggingContentGenerator } from './loggingContentGenerator.js';
import { withModelObservationScope } from '../../telemetry/model-observation.js';
import {
  forceFlushTraces,
  initializeTelemetry,
  shutdownTelemetry,
} from '../../telemetry/sdk.js';
import { readLocalSessionLlmRecords } from '../../telemetry/local-session-llm-store.js';
import { aggregatePerRequestTelemetry } from '../../telemetry/request-telemetry-aggregation.js';
import { TelemetryTarget } from '../../telemetry/index.js';
import type { Config } from '../../config/config.js';
import type { TelemetryRuntimeConfig } from '../../telemetry/runtime-config.js';

function createTelemetryConfig(dir: string): TelemetryRuntimeConfig {
  return {
    getSessionId: () => 'sess-lcg-otel',
    getCliVersion: () => '0.30.9',
    getTelemetryEnabled: () => false,
    getTelemetryTarget: () => TelemetryTarget.LOCAL,
    getTelemetryOtlpEndpoint: () => '',
    getTelemetryOtlpProtocol: () => 'grpc',
    getTelemetryOtlpTracesEndpoint: () => undefined,
    getTelemetryOtlpLogsEndpoint: () => undefined,
    getTelemetryOtlpMetricsEndpoint: () => undefined,
    getTelemetryOutfile: () => undefined,
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetryMetricsIncludeSessionId: () => false,
    getTelemetryResourceAttributes: () => ({}),
    getTelemetryResourceAttributeWarnings: () => [],
    getOutboundCorrelationPropagateTraceContext: () => false,
    isInteractive: () => false,
    getLocalSessionTraceDir: () => dir,
  };
}

function createMockConfig(authType: string): Config {
  return {
    getSessionId: () => 'sess-lcg-otel',
    getTelemetryUserId: () => 'user-1',
    getTelemetryLogPromptsEnabled: () => false,
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetrySensitiveSpanAttributeMaxLength: () => 256,
    getContentGeneratorConfig: () => ({ authType }),
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getChatRecordingService: () => undefined,
  } as unknown as Config;
}

describe('LoggingContentGenerator OTel span attribute enrichment', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await shutdownTelemetry();
    trace.disable();
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('stamps execution_id, llm_request.source, generation_ms, first_visible_offset_ms, and normalized output tokens', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-lcg-otel-'));
    dirs.push(dir);
    await initializeTelemetry(createTelemetryConfig(dir));

    const wrapped: ContentGenerator = {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(async () => {
        async function* stream(): AsyncGenerator<GenerateContentResponse> {
          await new Promise((r) => setTimeout(r, 15));
          yield {
            responseId: 'resp-1',
            modelVersion: 'gemini-2.5-pro',
            candidates: [
              { content: { role: 'model', parts: [{ text: 'hello' }] } },
            ],
          } as unknown as GenerateContentResponse;
          await new Promise((r) => setTimeout(r, 20));
          yield {
            responseId: 'resp-1',
            modelVersion: 'gemini-2.5-pro',
            candidates: [
              { content: { role: 'model', parts: [{ text: ' world' }] } },
            ],
            // Gemini reports thoughts separately from candidates; outputTokenCount normalizes 30 + 15 = 45
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 30,
              thoughtsTokenCount: 15,
              totalTokenCount: 145,
            },
          } as unknown as GenerateContentResponse;
        }
        return stream();
      }),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    const generator = new LoggingContentGenerator(
      wrapped,
      createMockConfig(AuthType.USE_GEMINI),
      { authType: AuthType.USE_GEMINI, model: 'gemini-2.5-pro' },
    );

    const request: GenerateContentParameters = {
      model: 'gemini-2.5-pro',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    };

    await withModelObservationScope(
      {
        sessionId: 'sess-lcg-otel',
        source: 'compression',
        observe: () => undefined,
        observationFailed: () => undefined,
      },
      async () => {
        const stream = await generator.generateContentStream(
          request,
          'prompt-comp-1',
        );
        for await (const _chunk of stream) {
          // drain
        }
      },
    );

    await forceFlushTraces();
    const { records } = await readLocalSessionLlmRecords(dir, 'sess-lcg-otel');
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.executionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(rec.source).toBe('compression');
    expect(rec.promptId).toBe('prompt-comp-1');
    expect(rec.inputTokens).toBe(100);
    // Normalized via gen-ai-usage.ts outputTokenCount (candidates 30 + thoughts 15)
    expect(rec.outputTokens).toBe(45);
    expect(rec.candidatesTokens).toBe(30);
    expect(rec.thoughtsTokens).toBe(15);
    expect(rec.cachedTokens).toBeUndefined();
    expect(rec.ttftMs).toBeGreaterThanOrEqual(0);
    expect(rec.generationMs).toBeGreaterThanOrEqual(10);
    expect(rec.firstVisibleOffsetMs).toBeGreaterThanOrEqual(0);
    expect(rec.outcome).toBe('success');
  });

  it.each([0, 1])(
    'keeps an interruption after %i chunks out of request and failure counts',
    async (chunks) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'qwen-lcg-otel-early-'));
      dirs.push(dir);
      await initializeTelemetry(createTelemetryConfig(dir));

      const wrapped: ContentGenerator = {
        generateContent: vi.fn(),
        generateContentStream: vi.fn(async () => {
          async function* stream(): AsyncGenerator<GenerateContentResponse> {
            yield {
              responseId: 'resp-early',
              modelVersion: 'gemini-2.5-pro',
              candidates: [
                { content: { role: 'model', parts: [{ text: 'partial' }] } },
              ],
            } as unknown as GenerateContentResponse;
            yield {
              responseId: 'resp-early',
              modelVersion: 'gemini-2.5-pro',
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: ' never seen' }] },
                },
              ],
            } as unknown as GenerateContentResponse;
          }
          return stream();
        }),
        embedContent: vi.fn(),
      } as unknown as ContentGenerator;

      const generator = new LoggingContentGenerator(
        wrapped,
        createMockConfig(AuthType.USE_GEMINI),
        { authType: AuthType.USE_GEMINI, model: 'gemini-2.5-pro' },
      );

      await withModelObservationScope(
        {
          sessionId: 'sess-lcg-otel',
          source: 'main',
          observe: () => undefined,
          observationFailed: () => undefined,
        },
        async () => {
          const stream = await generator.generateContentStream(
            {
              model: 'gemini-2.5-pro',
              contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
            },
            'prompt-early-1',
          );
          const iterator = stream[Symbol.asyncIterator]();
          if (chunks) await iterator.next();
          await iterator.return?.(undefined);
          await iterator.return?.(undefined);
        },
      );

      await forceFlushTraces();
      const { records } = await readLocalSessionLlmRecords(
        dir,
        'sess-lcg-otel',
      );
      expect(records).toHaveLength(1);
      expect(records[0]?.failureReason).toBeUndefined();
      expect(records[0]?.errorType).toBeUndefined();
      const aggregate = aggregatePerRequestTelemetry(records);
      expect(aggregate.attempts[0]?.outcome).toBe('interrupted');
      expect(aggregate.usageHistory.minutes).toEqual([]);
      expect(aggregate.usageHistory.turns).toEqual([]);
      expect(aggregate.failuresByModel).toEqual({});
      expect(aggregate.timingSamplesByModel).toEqual({});
    },
  );
});
