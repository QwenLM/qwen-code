/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonArtifactLibrarySessionEnvelope,
  DaemonArtifactLibrarySessionMetadata,
  DaemonSessionGenerationEvent,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from './types.js';

export function parseArtifactLibraryStreamEvent(
  eventName: string | undefined,
  data: Record<string, unknown>,
): DaemonWorkspaceArtifactLibraryStreamEvent | undefined {
  if (data['v'] !== 1) return undefined;
  switch (eventName) {
    case 'start':
      if (
        typeof data['total'] !== 'number' ||
        !Number.isSafeInteger(data['total']) ||
        data['total'] < 0
      ) {
        return undefined;
      }
      return { type: 'start', v: 1, total: data['total'] };
    case 'session': {
      const session = data['session'];
      const limits = data['limits'];
      if (
        typeof data['sessionId'] !== 'string' ||
        !Array.isArray(data['artifacts']) ||
        typeof data['generatedAt'] !== 'string' ||
        typeof session !== 'object' ||
        session === null ||
        Array.isArray(session) ||
        typeof limits !== 'object' ||
        limits === null
      ) {
        return undefined;
      }
      const meta = session as Record<string, unknown>;
      if (
        typeof meta['createdAt'] !== 'string' ||
        (meta['archiveState'] !== 'active' &&
          meta['archiveState'] !== 'archived') ||
        typeof meta['sourceType'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'session',
        v: 1,
        sessionId: data['sessionId'],
        artifacts: data[
          'artifacts'
        ] as DaemonArtifactLibrarySessionEnvelope['artifacts'],
        generatedAt: data['generatedAt'],
        limits: limits as DaemonArtifactLibrarySessionEnvelope['limits'],
        session: meta as unknown as DaemonArtifactLibrarySessionMetadata,
        ...(Array.isArray(data['warnings'])
          ? { warnings: data['warnings'] as string[] }
          : {}),
        ...(Array.isArray(data['warningDetails'])
          ? {
              warningDetails: data[
                'warningDetails'
              ] as DaemonArtifactLibrarySessionEnvelope['warningDetails'],
            }
          : {}),
      };
    }
    case 'session_error':
      if (
        typeof data['sessionId'] !== 'string' ||
        typeof data['status'] !== 'number' ||
        typeof data['code'] !== 'string' ||
        typeof data['message'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'session_error',
        v: 1,
        sessionId: data['sessionId'],
        status: data['status'],
        code: data['code'],
        message: data['message'],
      };
    case 'complete':
      if (
        typeof data['total'] !== 'number' ||
        typeof data['succeeded'] !== 'number' ||
        typeof data['failed'] !== 'number' ||
        typeof data['skipped'] !== 'number'
      ) {
        return undefined;
      }
      return {
        type: 'complete',
        v: 1,
        total: data['total'],
        succeeded: data['succeeded'],
        failed: data['failed'],
        skipped: data['skipped'],
      };
    case 'error':
      if (
        typeof data['status'] !== 'number' ||
        typeof data['code'] !== 'string' ||
        typeof data['message'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'error',
        v: 1,
        status: data['status'],
        code: data['code'],
        message: data['message'],
      };
    default:
      return undefined;
  }
}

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
