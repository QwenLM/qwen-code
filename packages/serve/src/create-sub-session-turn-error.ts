/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_RESULT_CHARS,
  truncateUtf16,
} from './sub-session-completion-notification.js';

export interface FormattedSubSessionTurnError {
  message: string;
  isStructuredTurnStop: boolean;
}

function readSubSessionErrorData(
  error: unknown,
): Record<string, unknown> | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const direct = (error as { data?: unknown }).data;
  if (typeof direct === 'object' && direct !== null) {
    return direct as Record<string, unknown>;
  }
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause === 'object' && cause !== null) {
    const nested = (cause as { data?: unknown }).data;
    if (typeof nested === 'object' && nested !== null) {
      return nested as Record<string, unknown>;
    }
  }
  return undefined;
}

export function formatSubSessionTurnErrorData(
  data: Record<string, unknown> | undefined,
  fallbackMessage?: string,
): FormattedSubSessionTurnError {
  const errorKind =
    typeof data?.['errorKind'] === 'string' ? data['errorKind'] : undefined;
  const loopType =
    typeof data?.['loopType'] === 'string' ? data['loopType'] : undefined;
  const loopReason =
    typeof data?.['loopReason'] === 'string' ? data['loopReason'] : undefined;
  const toolCallLimit =
    typeof data?.['toolCallLimit'] === 'number' &&
    Number.isFinite(data['toolCallLimit'])
      ? data['toolCallLimit']
      : undefined;
  const rawSummary =
    typeof data?.['toolCallSummary'] === 'string'
      ? data['toolCallSummary'].replace(/\s+/g, ' ').trim().replace(/\.+$/, '')
      : '';
  const toolCallSummary = rawSummary.length > 0 ? rawSummary : undefined;

  if (
    loopType === 'turn_tool_call_cap' ||
    (errorKind === 'loop_detected' &&
      (loopReason === 'default_cap' || loopReason === 'explicit_cap'))
  ) {
    const summaryPart = toolCallSummary
      ? ` Tool calls: ${toolCallSummary}.`
      : '';
    const lead =
      loopReason === 'default_cap'
        ? `Sub-session paused at the default per-turn safety limit${toolCallLimit !== undefined ? ` (${toolCallLimit} tool calls)` : ''}.`
        : loopReason === 'explicit_cap'
          ? `Sub-session paused at the configured per-turn tool-call limit (\`model.maxToolCallsPerTurn\`${toolCallLimit !== undefined ? ` = ${toolCallLimit}` : ''}).`
          : `Sub-session paused at the per-turn tool-call limit${toolCallLimit !== undefined ? ` (${toolCallLimit} tool calls)` : ''}.`;
    return {
      message: `${lead}${summaryPart} The sub-session is still open; send a follow-up instruction to continue or summarize progress.`,
      isStructuredTurnStop: true,
    };
  }

  if (errorKind === 'loop_detected') {
    const base =
      fallbackMessage?.trim() || 'Tool-call loop protection stopped this turn.';
    const tags = [loopType, loopReason].filter(
      (tag): tag is string => Boolean(tag) && !base.includes(tag!),
    );
    const suffix = tags.length > 0 ? ` (${tags.join(': ')})` : '';
    const summaryPart =
      toolCallSummary && !base.includes(toolCallSummary)
        ? ` Tool calls: ${toolCallSummary}.`
        : '';
    return {
      message: `${base}${suffix}${summaryPart}`,
      isStructuredTurnStop: true,
    };
  }

  return {
    message: fallbackMessage || 'turn_error',
    isStructuredTurnStop: false,
  };
}

export function formatSubSessionRejectedTurnError(
  error: unknown,
): FormattedSubSessionTurnError {
  const rawMessage = error instanceof Error ? error.message : String(error);
  return formatSubSessionTurnErrorData(
    readSubSessionErrorData(error),
    rawMessage,
  );
}

export function appendStructuredTurnError(
  acc: string,
  errorMessage: string,
  alreadyTruncated: boolean,
  maxResultChars = MAX_RESULT_CHARS,
): string {
  const tail = `[turn error] ${errorMessage}`;
  if (!alreadyTruncated) {
    const suffix = `${acc ? '\n' : ''}${tail}`;
    if (acc.length + suffix.length <= maxResultChars) {
      return `${acc}${suffix}`;
    }
  }
  const marker = '\n[…output truncated]\n';
  const budget = maxResultChars - marker.length - tail.length;
  if (budget > 0 && acc.length > 0) {
    return `${truncateUtf16(acc, budget)}${marker}${tail}`;
  }
  return truncateUtf16(tail, maxResultChars);
}

export function applySubSessionTurnError(
  acc: string,
  truncated: boolean,
  data: ({ message?: string } & Record<string, unknown>) | undefined,
  maxResultChars = MAX_RESULT_CHARS,
): { acc: string; truncated: boolean } {
  const formatted = formatSubSessionTurnErrorData(data, data?.message);
  if (formatted.isStructuredTurnStop) {
    return {
      acc: appendStructuredTurnError(
        acc,
        formatted.message,
        truncated,
        maxResultChars,
      ),
      truncated: false,
    };
  }
  if (data?.message && !truncated) {
    const suffix = `${acc ? '\n' : ''}[turn error] ${data.message}`;
    if (acc.length + suffix.length <= maxResultChars) {
      return { acc: `${acc}${suffix}`, truncated: false };
    }
    return { acc, truncated: true };
  }
  return { acc, truncated };
}

export function toSubSessionDispatchError(error: unknown): Error {
  const formatted = formatSubSessionRejectedTurnError(error);
  return new Error(
    formatted.isStructuredTurnStop
      ? formatted.message
      : `sub-session dispatch failed: ${formatted.message}`,
  );
}
