/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { StalledToolError } from './stalled-tool-guard.js';

/**
 * Internal sentinel for the one-shot tool-free wind-down request. It rides
 * LlmChat's stalled-answer mode (tool-free params, single attempt, no model
 * fallback, no compaction, suppressed chunks) while allowing callers to tell
 * wind-down failures apart from stalled tool recovery.
 */
export class TurnToolCallWindDownError extends StalledToolError {}

export function is(error: unknown): error is TurnToolCallWindDownError {
  return error instanceof TurnToolCallWindDownError;
}

export function containsXmlToolCallAttempt(text: string): boolean {
  return /<(?:tool_call|function_calls)(?=[\s>])|<invoke\s+name=["']|<function=[^\s<>]+>/.test(
    text,
  );
}

export interface TurnToolCallWindDownState {
  readonly active: boolean;
  prepare(
    effectiveTokens: number,
    hard: number,
    contextWindowForClamp: number,
  ): StalledToolError | undefined;
  trackPushed(history: Content[], userContent: Content): void;
  markCommitted(): void;
  rollback(chat: { truncateHistory(keepCount: number): void }): boolean;
}

export function createState(
  options: { turnToolCallWindDown?: boolean } | undefined,
): TurnToolCallWindDownState {
  const active = options?.turnToolCallWindDown === true;
  let committed = false;
  let history: Content[] | undefined;
  let pushed: Content | undefined;
  return {
    active,
    prepare(effectiveTokens, hard, contextWindowForClamp) {
      if (!active) return undefined;
      if (
        !Number.isFinite(contextWindowForClamp) ||
        contextWindowForClamp <= 0 ||
        effectiveTokens >= hard
      ) {
        throw new StalledToolError(
          'Turn tool-call wind-down skipped: no remaining context window budget.',
        );
      }
      return new TurnToolCallWindDownError(
        'Turn tool-call wind-down did not produce a usable text summary.',
      );
    },
    trackPushed(nextHistory, userContent) {
      if (!active) return;
      history = nextHistory;
      pushed = userContent;
    },
    markCommitted() {
      if (active) committed = true;
    },
    rollback(chat) {
      if (
        !active ||
        committed ||
        history === undefined ||
        pushed === undefined
      ) {
        return false;
      }
      const index = history.indexOf(pushed);
      if (index < 0) return false;
      chat.truncateHistory(index);
      return true;
    },
  };
}
