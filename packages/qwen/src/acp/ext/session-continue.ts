/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type {
  SessionContinueParams,
  SessionContinueResult,
} from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { asWireRecord } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';
import type { TurnResultRecord } from './session-turn-status.js';

export type SessionContinuationInterruption =
  SessionContinueResult['interruption'];

export type SessionContinueDecision = SessionContinueResult;

export interface SessionRecoveryStatus {
  kind: 'clean' | 'interrupted_prompt' | 'interrupted_turn';
  canContinue: boolean;
  cancellationConfirmationId?: string;
}

export interface SessionContinueHost {
  isLive(sessionId: string): boolean;
  hasActivePrompt(sessionId: string): boolean;
  isTurnRunning(sessionId: string): boolean;
  hasQueuedCommands?(sessionId: string): boolean;
  getConversationMessages(sessionId: string): readonly unknown[];
  getLatestTurnResult?(sessionId: string): TurnResultRecord | null;
}

interface ContentBlockLike {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly id?: unknown;
  readonly tool_use_id?: unknown;
}

interface MessageLike {
  readonly uuid?: unknown;
  readonly type?: unknown;
  readonly isVirtual?: unknown;
  readonly isMeta?: unknown;
  readonly isVisibleInTranscriptOnly?: unknown;
  readonly isCompactSummary?: unknown;
  readonly isCompactionPrefix?: unknown;
  readonly isApiErrorMessage?: unknown;
  readonly message?: {
    readonly role?: unknown;
    readonly model?: unknown;
    readonly content?: unknown;
  };
}

function asMessage(value: unknown): MessageLike | undefined {
  return value && typeof value === 'object'
    ? (value as MessageLike)
    : undefined;
}

function asContentBlocks(content: unknown): readonly ContentBlockLike[] {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (block): block is ContentBlockLike =>
      block !== null && typeof block === 'object',
  );
}

function isSyntheticApiErrorAssistant(msg: MessageLike): boolean {
  return msg.type === 'assistant' && msg.isApiErrorMessage === true;
}

function extractToolUseIds(msg: MessageLike): string[] {
  const ids: string[] = [];
  for (const block of asContentBlocks(msg.message?.content)) {
    if (
      block.type === 'tool_use' &&
      typeof block.id === 'string' &&
      block.id.length > 0
    ) {
      ids.push(block.id);
    }
  }
  return ids;
}

function extractToolResultIds(msg: MessageLike): string[] {
  const ids: string[] = [];
  for (const block of asContentBlocks(msg.message?.content)) {
    if (
      block.type === 'tool_result' &&
      typeof block.tool_use_id === 'string' &&
      block.tool_use_id.length > 0
    ) {
      ids.push(block.tool_use_id);
    }
  }
  return ids;
}

function hasVisibleAssistantContent(msg: MessageLike): boolean {
  const blocks = asContentBlocks(msg.message?.content);
  return blocks.some(
    (block) =>
      block.type === 'tool_use' ||
      (block.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.trim().length > 0),
  );
}

function hasNonEmptyUserPayload(msg: MessageLike): boolean {
  const content = msg.message?.content;
  if (typeof content === 'string') return content.trim().length > 0;
  const blocks = asContentBlocks(content);
  return blocks.some((block) => {
    if (block.type === 'text') {
      return typeof block.text === 'string' && block.text.trim().length > 0;
    }
    return block.type === 'image' || block.type === 'tool_result';
  });
}

function isMeaningfulUserMessage(msg: MessageLike): boolean {
  if (msg.type !== 'user') return false;
  if (extractToolResultIds(msg).length > 0) return true;
  if (
    msg.isMeta === true ||
    msg.isVisibleInTranscriptOnly === true ||
    msg.isCompactSummary === true ||
    msg.isCompactionPrefix === true
  ) {
    return false;
  }
  return hasNonEmptyUserPayload(msg);
}

function isMeaningfulAssistantMessage(msg: MessageLike): boolean {
  if (msg.type !== 'assistant') return false;
  if (isSyntheticApiErrorAssistant(msg)) return false;
  return hasVisibleAssistantContent(msg);
}

/**
 * Classifies whether a session's conversation history ends in an unfinished
 * turn that can be continued without injecting a synthetic user prompt:
 * - `interrupted_prompt`: ends with a user prompt or completed `tool_result`
 *   run that the model never answered.
 * - `interrupted_turn`: ends with an assistant turn whose `tool_use` call(s)
 *   do not all have matching `tool_result` responses.
 * - `none`: empty history or a clean assistant response.
 */
export function classifySessionContinuation(
  messages: readonly unknown[],
): SessionContinuationInterruption {
  const meaningful: MessageLike[] = [];
  for (const raw of messages) {
    const msg = asMessage(raw);
    if (!msg || msg.isVirtual === true) continue;
    if (isMeaningfulUserMessage(msg) || isMeaningfulAssistantMessage(msg)) {
      meaningful.push(msg);
    }
  }
  if (meaningful.length === 0) return 'none';

  const last = meaningful[meaningful.length - 1]!;
  if (last.type === 'assistant') {
    for (let i = meaningful.length - 1; i >= 0; i -= 1) {
      const current = meaningful[i]!;
      if (current.type !== 'assistant') break;
      if (extractToolUseIds(current).length > 0) {
        return 'interrupted_turn';
      }
    }
    return 'none';
  }

  // Tail is one or more user messages. Collect any trailing tool_result IDs
  // and check whether the immediately preceding assistant turn still has
  // unanswered tool_use calls (partial tool execution interruption).
  const trailingToolResultIds = new Set<string>();
  let idx = meaningful.length - 1;
  while (idx >= 0 && meaningful[idx]!.type === 'user') {
    for (const id of extractToolResultIds(meaningful[idx]!)) {
      trailingToolResultIds.add(id);
    }
    idx -= 1;
  }

  if (idx >= 0 && meaningful[idx]!.type === 'assistant') {
    const precedingToolUseIds: string[] = [];
    while (idx >= 0 && meaningful[idx]!.type === 'assistant') {
      precedingToolUseIds.push(...extractToolUseIds(meaningful[idx]!));
      idx -= 1;
    }
    if (
      precedingToolUseIds.length > 0 &&
      precedingToolUseIds.some((id) => !trailingToolResultIds.has(id))
    ) {
      return 'interrupted_turn';
    }
  }

  return 'interrupted_prompt';
}

function isTurnSupersededByLaterMessage(
  messages: readonly unknown[],
  promptId: string,
): boolean {
  let matchedIndex = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = asMessage(messages[i]);
    if (msg?.uuid === promptId) {
      matchedIndex = i;
      break;
    }
  }
  if (matchedIndex < 0) return false;
  for (let i = matchedIndex + 1; i < messages.length; i += 1) {
    const msg = asMessage(messages[i]);
    if (!msg || msg.isVirtual === true) continue;
    if (isMeaningfulUserMessage(msg) || isMeaningfulAssistantMessage(msg)) {
      return true;
    }
  }
  return false;
}

function resolveTurnCancellation(
  latestTurn: TurnResultRecord | null | undefined,
  messages: readonly unknown[],
): { blocked: true } | { blocked: false; confirmationId?: string } {
  if (!latestTurn || latestTurn.state !== 'cancelled') {
    return { blocked: false };
  }
  if (isTurnSupersededByLaterMessage(messages, latestTurn.promptId)) {
    return { blocked: false };
  }
  if (latestTurn.cancelReason === 'user') {
    return { blocked: true };
  }
  if (latestTurn.cancelledAt !== undefined) {
    return { blocked: false, confirmationId: latestTurn.promptId };
  }
  return { blocked: false };
}

export function getSessionRecoveryStatus(
  sessionId: string,
  host: SessionContinueHost,
): SessionRecoveryStatus {
  const messages = host.getConversationMessages(sessionId);
  const interruption = classifySessionContinuation(messages);
  if (interruption === 'none') {
    return { kind: 'clean', canContinue: false };
  }
  const busy =
    host.hasActivePrompt(sessionId) ||
    host.isTurnRunning(sessionId) ||
    host.hasQueuedCommands?.(sessionId) === true;
  if (busy) {
    return { kind: interruption, canContinue: false };
  }
  const cancellation = resolveTurnCancellation(
    host.getLatestTurnResult?.(sessionId),
    messages,
  );
  if (cancellation.blocked) {
    return { kind: interruption, canContinue: false };
  }
  return {
    kind: interruption,
    canContinue: true,
    ...(cancellation.confirmationId !== undefined
      ? { cancellationConfirmationId: cancellation.confirmationId }
      : {}),
  };
}

export function evaluateSessionContinue(
  sessionId: string,
  confirmCancellation: unknown,
  host: SessionContinueHost,
): SessionContinueDecision {
  const recovery = getSessionRecoveryStatus(sessionId, host);
  const interruption: SessionContinuationInterruption =
    recovery.kind === 'interrupted_prompt' ||
    recovery.kind === 'interrupted_turn'
      ? recovery.kind
      : 'none';
  if (
    confirmCancellation !== undefined &&
    typeof confirmCancellation !== 'string'
  ) {
    return { accepted: false, interruption };
  }
  return {
    accepted:
      recovery.canContinue &&
      confirmCancellation === recovery.cancellationConfirmationId,
    interruption,
  };
}

export function handleSessionContinue(
  params: SessionContinueParams,
  host: SessionContinueHost,
): SessionContinueResult {
  const raw = asWireRecord(params);
  const rawSessionId = raw['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }
  const rawConfirm = raw['confirmCancellation'];
  if (rawConfirm !== undefined && typeof rawConfirm !== 'string') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid confirmCancellation: expected string',
    );
  }
  return evaluateSessionContinue(sessionId, rawConfirm, host);
}
