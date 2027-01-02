/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type {
  SessionTitleParams,
  SessionTitleResult,
  SessionTitleSource,
} from '@qwen-code/acp-protocol/child/families/generation.js';
import { asWireRecord } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export const SESSION_TITLE_MAX_LENGTH = 200;

export type { SessionTitleSource };

export interface SessionTitleHost {
  isLive(sessionId: string): boolean;
  getCurrentTitle(sessionId: string): string | undefined;
  setTitle(sessionId: string, title: string): Promise<void>;
  persistTitle(sessionId: string, title: string): Promise<boolean>;
  markTitleSource?(sessionId: string, source: SessionTitleSource): void;
}

export async function handleSessionTitle(
  params: SessionTitleParams,
  host: SessionTitleHost,
): Promise<SessionTitleResult> {
  const raw = asWireRecord(params);
  const rawSessionId = raw['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }

  const initial =
    raw['displayName'] === undefined && raw['initialDisplayName'] !== undefined;
  const displayName = raw[initial ? 'initialDisplayName' : 'displayName'];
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

  const rawTitleSource = raw['titleSource'];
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
