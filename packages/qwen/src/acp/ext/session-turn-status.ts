/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { normalizeSessionId } from '../session-id.js';

const TURN_STATUS_SCHEMA_VERSION = 1;
const MAX_LEDGER_ENTRIES_PER_SESSION = 64;
const MAX_TEXT_CHARS = 16_384;

export interface TurnResultError {
  message: string;
  code?: string | number;
}

export interface TurnResultRecord {
  promptId: string;
  state: 'completed' | 'cancelled' | 'error';
  stopReason?: string;
  error?: TurnResultError;
  startedAt?: number;
  cancelledAt?: number;
  cancelReason?: 'user';
  endedAt: number;
  promptText?: string;
  promptTextTruncated?: boolean;
  resultText?: string;
  resultTruncated?: boolean;
  originatorClientId?: string;
}

/**
 * Bounded per-session ledger of settled turns observed by `QwenAcpServer`.
 * The harness kernel does not persist legacy `system/turn_result` JSONL
 * records, so `qwen/control/session/turn_status` serves settled records here.
 */
export class SessionTurnLedger {
  private readonly bySession = new Map<string, TurnResultRecord[]>();

  record(sessionId: string, entry: TurnResultRecord): void {
    let entries = this.bySession.get(sessionId);
    if (!entries) {
      entries = [];
      this.bySession.set(sessionId, entries);
    }
    const existingIndex = entries.findIndex(
      (item) => item.promptId === entry.promptId,
    );
    if (existingIndex >= 0) {
      entries[existingIndex] = entry;
    } else {
      entries.push(entry);
      if (entries.length > MAX_LEDGER_ENTRIES_PER_SESSION) {
        entries.shift();
      }
    }
  }

  find(sessionId: string, promptId?: string): TurnResultRecord | null {
    const entries = this.bySession.get(sessionId);
    if (!entries || entries.length === 0) return null;
    if (promptId === undefined) {
      return entries[entries.length - 1] ?? null;
    }
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]!.promptId === promptId) return entries[i]!;
    }
    return null;
  }

  truncateFrom(sessionId: string, promptId: string): void {
    const entries = this.bySession.get(sessionId);
    if (!entries || entries.length === 0) return;
    const index = entries.findIndex((item) => item.promptId === promptId);
    if (index < 0) {
      this.bySession.delete(sessionId);
      return;
    }
    if (index === 0) {
      this.bySession.delete(sessionId);
    } else {
      entries.splice(index);
    }
  }

  clearSession(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}

export function truncateTurnText(text: string | undefined): {
  text?: string;
  truncated?: boolean;
} {
  if (!text) return {};
  if (text.length <= MAX_TEXT_CHARS) return { text };
  return { text: text.slice(0, MAX_TEXT_CHARS), truncated: true };
}

export interface SessionTurnStatusHost {
  isLive(sessionId: string): boolean;
  findTurnResult(sessionId: string, promptId?: string): TurnResultRecord | null;
}

export async function handleSessionTurnStatus(
  params: Record<string, unknown>,
  host: SessionTurnStatusHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const rawPromptId = params['promptId'];
  if (
    rawPromptId !== undefined &&
    (typeof rawPromptId !== 'string' || rawPromptId.length === 0)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing promptId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }
  const turnResult = host.findTurnResult(sessionId, rawPromptId);
  return {
    v: TURN_STATUS_SCHEMA_VERSION,
    sessionId,
    turnResult,
  };
}
