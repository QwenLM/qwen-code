/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';
import { AuthType } from './contentGenerator.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import type { Config } from '../config/config.js';
import { modelChunk, streamOf } from '../test-utils/model-fixtures.js';
import { startModelInvocationObservation } from '../telemetry/model-observation.js';

export function createHarness(
  generatorConfig: Record<string, unknown> = {},
  configOverrides:
    | Record<string, unknown>
    | ((
        generateContentStream: ReturnType<typeof vi.fn>,
      ) => Record<string, unknown>) = {},
  recording?: ChatRecordingService,
): {
  chat: LlmChat;
  generateContentStream: ReturnType<typeof vi.fn>;
} {
  const generateContentStream = vi.fn();
  const overrides =
    typeof configOverrides === 'function'
      ? configOverrides(generateContentStream)
      : configOverrides;
  const config = {
    getSessionId: () => 'retry-backoff-test',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      authType: AuthType.USE_OPENAI,
      model: 'test-model',
      ...generatorConfig,
    }),
    getModel: () => 'test-model',
    getModelRouteIdentity: () => 'test-model@test',
    setModel: () => {},
    getProjectRoot: () => '/tmp/retry-backoff',
    getTargetDir: () => '/tmp/retry-backoff',
    getCliVersion: () => '1.0.0',
    storage: { getProjectTempDir: () => '/tmp/retry-backoff' },
    getToolRegistry: () => ({ getTool: () => undefined }),
    getContentGenerator: () => ({ generateContentStream }),
    getEffectiveInputModalities: () => ({ image: true }),
    getBaseLlmClient: () => undefined,
    getModelFallbacks: () => [],
    isModelAvailabilityTrackingEnabled: () => false,
    getModelAvailabilityService: () => undefined,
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
    getAllConfiguredModels: () => [
      { authType: AuthType.USE_OPENAI, id: 'test-model' },
    ],
    getCurrentModelRegistryBaseUrl: () => undefined,
    getActiveRuntimeModelSnapshot: () => undefined,
    ...overrides,
  } as unknown as Config;
  return {
    chat: new LlmChat(config, {}, [], recording),
    generateContentStream,
  };
}

export function endObservation(
  executionId: string,
  outcome: 'success' | 'error',
  error?: unknown,
) {
  const observation = startModelInvocationObservation({
    sessionId: 'retry-backoff-test',
    executionId,
    model: 'test-model',
    startedAt: Date.now(),
    retryAttempt: 1,
  });
  if (outcome === 'success') {
    observation?.update(undefined, { ttftMs: 42 });
  }
  observation?.finish(outcome, error);
}
export const streamThenThrow = (error: unknown) =>
  (async function* () {
    yield* [] as GenerateContentResponse[];
    throw error;
  })() as AsyncGenerator<GenerateContentResponse>;

export const textStream = (text: string) =>
  streamOf(modelChunk([{ text }], 'STOP'));

export const send = (chat: LlmChat, promptId: string) =>
  chat.sendMessageStream('test-model', { message: 'test' }, promptId);

export const retryInfosOf = (events: StreamEvent[]) =>
  events
    .filter(
      (event): event is Extract<StreamEvent, { type: StreamEventType.RETRY }> =>
        event.type === StreamEventType.RETRY,
    )
    .flatMap((event) => (event.retryInfo ? [event.retryInfo] : []));

export const hasChunkText = (events: StreamEvent[], text: string) =>
  events.some(
    (event) =>
      event.type === StreamEventType.CHUNK &&
      event.value.candidates?.[0]?.content?.parts?.[0]?.text === text,
  );

export async function collectWithTimerAdvance(
  stream: AsyncGenerator<StreamEvent>,
  steps: number[],
): Promise<{ events: StreamEvent[]; caughtError: unknown; elapsedMs: number }> {
  const startedAt = Date.now();
  let settledAt = startedAt;
  let settled = false;
  const events: StreamEvent[] = [];
  let caughtError: unknown;
  const collecting = (async () => {
    try {
      for await (const event of stream) events.push(event);
    } catch (error) {
      caughtError = error;
    } finally {
      settled = true;
      settledAt = Date.now();
    }
  })();
  await vi.advanceTimersByTimeAsync(0);
  for (const step of steps) {
    if (settled) break;
    await vi.advanceTimersByTimeAsync(step);
  }
  await collecting;
  return { events, caughtError, elapsedMs: settledAt - startedAt };
}
