/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { normalizeSessionId } from '../session-id.js';

export const SESSION_TITLE_MAX_LENGTH = 200;

export type SessionTitleSource = 'manual' | 'auto';

export interface SessionTitleHost {
  isLive(sessionId: string): boolean;
  getCurrentTitle(sessionId: string): string | undefined;
  setTitle(sessionId: string, title: string): Promise<void>;
  persistTitle(sessionId: string, title: string): Promise<boolean>;
  markTitleSource?(sessionId: string, source: SessionTitleSource): void;
}

export async function handleSessionTitle(
  params: Record<string, unknown>,
  host: SessionTitleHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }

  const initial =
    params['displayName'] === undefined &&
    params['initialDisplayName'] !== undefined;
  const displayName = params[initial ? 'initialDisplayName' : 'displayName'];
  if (typeof displayName !== 'string') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing displayName',
    );
  }
  if (displayName.trim().length === 0) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing displayName',
    );
  }
  if (displayName.length > SESSION_TITLE_MAX_LENGTH) {
    throw RequestError.invalidParams(
      undefined,
      `Title too long (max ${SESSION_TITLE_MAX_LENGTH} chars)`,
    );
  }

  const rawTitleSource = params['titleSource'];
  if (
    rawTitleSource !== undefined &&
    rawTitleSource !== 'manual' &&
    rawTitleSource !== 'auto'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid titleSource; allowed: manual, auto',
    );
  }

  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const source: SessionTitleSource =
    initial || rawTitleSource === 'auto' ? 'auto' : 'manual';

  if (initial && host.getCurrentTitle(sessionId)) {
    return {
      sessionId,
      displayName,
      titleSource: source,
      persisted: false,
    };
  }

  host.markTitleSource?.(sessionId, source);
  await host.setTitle(sessionId, displayName);
  const persisted = await host.persistTitle(sessionId, displayName);
  return {
    sessionId,
    displayName,
    titleSource: source,
    persisted,
  };
}
