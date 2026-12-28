/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionGenerationEvent } from './types.js';

export function parseSessionGenerationEvent(
  value: unknown,
): DaemonSessionGenerationEvent | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const event = value as Record<string, unknown>;
  if (event['v'] !== 1 || typeof event['type'] !== 'string') return undefined;

  const requestId = event['requestId'];
  const modelSource = event['modelSource'];
  const validRequestId = typeof requestId === 'string' && requestId.length > 0;
  const validModelSource = modelSource === 'fast' || modelSource === 'main';
  const validTokenCount = (count: unknown) =>
    count === undefined ||
    (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0);

  if (event['type'] === 'started') {
    if (
      !validRequestId ||
      typeof event['model'] !== 'string' ||
      !validModelSource
    ) {
      return undefined;
    }
  } else if (event['type'] === 'thinking') {
    if (!validRequestId) return undefined;
  } else if (event['type'] === 'delta') {
    if (
      !validRequestId ||
      !Number.isSafeInteger(event['seq']) ||
      (event['seq'] as number) < 0 ||
      typeof event['text'] !== 'string' ||
      event['text'].length === 0
    ) {
      return undefined;
    }
  } else if (event['type'] === 'done') {
    if (
      !validRequestId ||
      typeof event['model'] !== 'string' ||
      !validModelSource ||
      !validTokenCount(event['inputTokens']) ||
      !validTokenCount(event['outputTokens'])
    ) {
      return undefined;
    }
  } else if (event['type'] === 'error') {
    if (
      typeof event['code'] !== 'string' ||
      typeof event['message'] !== 'string'
    ) {
      return undefined;
    }
  } else {
    return undefined;
  }

  return event as unknown as DaemonSessionGenerationEvent;
}
