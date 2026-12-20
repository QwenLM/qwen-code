/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { RequestError } from '@agentclientprotocol/sdk';
import type { SessionModelUsage } from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { Session } from './session/Session.js';
import { logApiResponse } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { ApiResponseEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';

const MAX_MODEL_LENGTH = 256;
const MAX_TOKENS = 1_000_000_000;
const MAX_DURATION_MS = 86_400_000;

function bounded(value: unknown, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= max
  );
}

/** Validate `qwen/control/session/model-usage` params; undefined if invalid. */
export function parseSessionModelUsage(
  params: Record<string, unknown>,
): SessionModelUsage | undefined {
  const { model, source, durationMs } = params;
  const tokens = [
    params['inputTokens'],
    params['outputTokens'],
    params['cachedTokens'],
    params['totalTokens'],
  ];
  if (
    typeof model !== 'string' ||
    model.length === 0 ||
    model.length > MAX_MODEL_LENGTH ||
    (source !== 'live' && source !== 'voice') ||
    !bounded(durationMs, MAX_DURATION_MS) ||
    !tokens.every((value) => bounded(value, MAX_TOKENS))
  ) {
    return undefined;
  }
  const [inputTokens, outputTokens, cachedTokens, totalTokens] =
    tokens as number[];
  return {
    model,
    source,
    inputTokens: inputTokens!,
    outputTokens: outputTokens!,
    cachedTokens: Math.min(cachedTokens!, inputTokens!),
    totalTokens: totalTokens!,
    durationMs,
  };
}

/**
 * Record a daemon-side model call as one session API response. No first-token
 * or generation time is set, so it stays out of the speed figures.
 */
export function recordSessionModelUsage(
  config: Config,
  usage: SessionModelUsage,
): void {
  logApiResponse(
    config,
    new ApiResponseEvent(
      `${usage.source}-${randomUUID()}`,
      usage.model,
      usage.durationMs,
      usage.source,
      undefined,
      {
        promptTokenCount: usage.inputTokens,
        candidatesTokenCount: usage.outputTokens,
        cachedContentTokenCount: usage.cachedTokens,
        totalTokenCount: usage.totalTokens,
      },
    ),
  );
}

export function handleSessionModelUsage(
  params: Record<string, unknown>,
  getSession: (sessionId: string) => { getConfig(): Config },
): { sessionId: string } {
  const sessionId = params['sessionId'];
  const usage = parseSessionModelUsage(params);
  if (typeof sessionId !== 'string' || !usage) {
    throw RequestError.invalidParams(undefined, 'Invalid model usage');
  }
  recordSessionModelUsage(getSession(sessionId).getConfig(), usage);
  return { sessionId };
}

export async function handleSessionLiveTranscript(
  params: Record<string, unknown>,
  append: (
    sessionId: string,
    transcript: Parameters<Session['appendLiveConversationTranscript']>[0],
    model: string,
  ) => ReturnType<Session['appendLiveConversationTranscript']>,
): Promise<{ sessionId: string; persisted: number }> {
  const sessionId = params['sessionId'];
  const entries = params['entries'];
  const model = params['model'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  if (typeof model !== 'string' || model.length === 0 || model.length > 256) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing realtime model',
    );
  }
  if (!Array.isArray(entries) || entries.length > 128) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid realtime transcript entries',
    );
  }
  const transcript: Array<{
    role: 'user' | 'assistant';
    text: string;
  }> = [];
  let totalLength = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid realtime transcript entry',
      );
    }
    const role = (entry as Record<string, unknown>)['role'];
    const text = (entry as Record<string, unknown>)['text'];
    if (
      (role !== 'user' && role !== 'assistant') ||
      typeof text !== 'string' ||
      text.length === 0 ||
      text.length > 32_768
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid realtime transcript entry',
      );
    }
    totalLength += text.length;
    if (totalLength > 131_072) {
      throw RequestError.invalidParams(
        undefined,
        'Realtime transcript is too large',
      );
    }
    transcript.push({ role, text });
  }
  await append(sessionId, transcript, model);
  return { sessionId, persisted: transcript.length };
}
