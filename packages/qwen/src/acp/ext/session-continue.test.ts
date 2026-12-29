/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  classifySessionContinuation,
  evaluateSessionContinue,
  getSessionRecoveryStatus,
  handleSessionContinue,
  type SessionContinueHost,
} from './session-continue.js';
import type { TurnResultRecord } from './session-turn-status.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

function userMessage(
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'user',
    uuid: 'u-1',
    message: { role: 'user', content },
    ...extra,
  };
}

function assistantMessage(
  content: unknown[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid: 'a-1',
    message: { role: 'assistant', content },
    ...extra,
  };
}

function makeHost(
  overrides: Partial<SessionContinueHost> = {},
): SessionContinueHost {
  return {
    isLive: (id) => id === SESSION_ID,
    hasActivePrompt: () => false,
    isTurnRunning: () => false,
    hasQueuedCommands: () => false,
    getConversationMessages: () => [],
    getLatestTurnResult: () => null,
    ...overrides,
  };
}

describe('classifySessionContinuation', () => {
  it('returns none for empty history or a cleanly completed turn', () => {
    expect(classifySessionContinuation([])).toBe('none');
    expect(
      classifySessionContinuation([
        userMessage('hello'),
        assistantMessage([{ type: 'text', text: 'hi there' }]),
      ]),
    ).toBe('none');
  });

  it('classifies an unanswered trailing user prompt as interrupted_prompt', () => {
    expect(classifySessionContinuation([userMessage('write a haiku')])).toBe(
      'interrupted_prompt',
    );
  });

  it('ignores thinking-only assistants, API error markers, system/virtual records, and empty meta user messages', () => {
    expect(
      classifySessionContinuation([
        userMessage('analyze this'),
        assistantMessage([
          { type: 'thinking', thinking: 'hmm', signature: '' },
        ]),
        assistantMessage([{ type: 'text', text: '[API Error: 500]' }], {
          isApiErrorMessage: true,
        }),
        { type: 'system', subtype: 'error', content: 'boom' },
        userMessage([], { isMeta: true }),
        userMessage('virtual', { isVirtual: true }),
      ]),
    ).toBe('interrupted_prompt');
  });

  it('does not treat a trailing meta or compaction summary user message as interrupted', () => {
    expect(
      classifySessionContinuation([
        userMessage('hello'),
        assistantMessage([{ type: 'text', text: 'done' }]),
        userMessage('Operation stopped by hook', { isMeta: true }),
        userMessage([], { isMeta: true }),
      ]),
    ).toBe('none');
    expect(
      classifySessionContinuation([
        userMessage('Compacted conversation summary', {
          isCompactSummary: true,
        }),
        userMessage('Retained prefix', { isCompactionPrefix: true }),
      ]),
    ).toBe('none');
  });

  it('classifies a trailing assistant message with tool_use as interrupted_turn', () => {
    expect(
      classifySessionContinuation([
        userMessage('run tests'),
        assistantMessage([{ type: 'text', text: 'Running tests...' }]),
        assistantMessage([
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} },
        ]),
      ]),
    ).toBe('interrupted_turn');
  });

  it('classifies partial tool results as interrupted_turn and completed tool results as interrupted_prompt', () => {
    const toolTurn = [
      userMessage('check files'),
      assistantMessage([
        { type: 'tool_use', id: 'tu-1', name: 'Read', input: {} },
        { type: 'tool_use', id: 'tu-2', name: 'Read', input: {} },
      ]),
    ];

    expect(
      classifySessionContinuation([
        ...toolTurn,
        userMessage([
          { type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' },
        ]),
      ]),
    ).toBe('interrupted_turn');

    expect(
      classifySessionContinuation([
        ...toolTurn,
        userMessage([
          { type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'tu-2', content: 'ok' },
        ]),
      ]),
    ).toBe('interrupted_prompt');
  });
});

describe('getSessionRecoveryStatus & evaluateSessionContinue', () => {
  const interruptedMessages = [userMessage('unfinished prompt')];

  it('accepts an idle interrupted_prompt with no cancellation record', () => {
    const host = makeHost({
      getConversationMessages: () => interruptedMessages,
    });
    expect(getSessionRecoveryStatus(SESSION_ID, host)).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
    expect(evaluateSessionContinue(SESSION_ID, undefined, host)).toEqual({
      accepted: true,
      interruption: 'interrupted_prompt',
    });
    expect(evaluateSessionContinue(SESSION_ID, 'unexpected', host)).toEqual({
      accepted: false,
      interruption: 'interrupted_prompt',
    });
    expect(evaluateSessionContinue(SESSION_ID, 123, host)).toEqual({
      accepted: false,
      interruption: 'interrupted_prompt',
    });
  });

  it.each([
    ['active prompt', { hasActivePrompt: () => true }],
    ['running turn', { isTurnRunning: () => true }],
    ['queued commands', { hasQueuedCommands: () => true }],
  ])('vetoes continuation when session is busy (%s)', (_label, override) => {
    const host = makeHost({
      getConversationMessages: () => interruptedMessages,
      ...override,
    });
    expect(getSessionRecoveryStatus(SESSION_ID, host)).toEqual({
      kind: 'interrupted_prompt',
      canContinue: false,
    });
    expect(evaluateSessionContinue(SESSION_ID, undefined, host)).toEqual({
      accepted: false,
      interruption: 'interrupted_prompt',
    });
  });

  it('blocks continuation when the latest turn was explicitly cancelled by the user', () => {
    const latestTurn: TurnResultRecord = {
      promptId: 'prompt-1',
      state: 'cancelled',
      cancelledAt: 2_000,
      cancelReason: 'user',
      endedAt: 2_100,
    };
    const host = makeHost({
      getConversationMessages: () => interruptedMessages,
      getLatestTurnResult: () => latestTurn,
    });
    expect(getSessionRecoveryStatus(SESSION_ID, host)).toEqual({
      kind: 'interrupted_prompt',
      canContinue: false,
    });
    expect(evaluateSessionContinue(SESSION_ID, undefined, host)).toEqual({
      accepted: false,
      interruption: 'interrupted_prompt',
    });
    expect(evaluateSessionContinue(SESSION_ID, 'prompt-1', host)).toEqual({
      accepted: false,
      interruption: 'interrupted_prompt',
    });
  });

  it('ignores a stale user-cancelled ledger entry once a newer turn appears in history', () => {
    const latestTurn: TurnResultRecord = {
      promptId: 'u-1',
      state: 'cancelled',
      cancelledAt: 2_000,
      cancelReason: 'user',
      endedAt: 2_100,
    };
    const host = makeHost({
      getConversationMessages: () => [
        userMessage('first cancelled turn', { uuid: 'u-1' }),
        userMessage('later crashed turn', { uuid: 'u-2' }),
      ],
      getLatestTurnResult: () => latestTurn,
    });
    expect(getSessionRecoveryStatus(SESSION_ID, host)).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
    expect(evaluateSessionContinue(SESSION_ID, undefined, host)).toEqual({
      accepted: true,
      interruption: 'interrupted_prompt',
    });
  });

  it('requires confirmCancellation when the latest turn had an unknown cancellation reason', () => {
    const latestTurn: TurnResultRecord = {
      promptId: 'prompt-unknown',
      state: 'cancelled',
      cancelledAt: 2_000,
      endedAt: 2_100,
    };
    const host = makeHost({
      getConversationMessages: () => interruptedMessages,
      getLatestTurnResult: () => latestTurn,
    });
    expect(getSessionRecoveryStatus(SESSION_ID, host)).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
      cancellationConfirmationId: 'prompt-unknown',
    });
    expect(evaluateSessionContinue(SESSION_ID, undefined, host)).toEqual({
      accepted: false,
      interruption: 'interrupted_prompt',
    });
    expect(evaluateSessionContinue(SESSION_ID, 'stale', host)).toEqual({
      accepted: false,
      interruption: 'interrupted_prompt',
    });
    expect(evaluateSessionContinue(SESSION_ID, 'prompt-unknown', host)).toEqual(
      {
        accepted: true,
        interruption: 'interrupted_prompt',
      },
    );
  });
});

describe('handleSessionContinue', () => {
  it.each([{}, { sessionId: '' }, { sessionId: 42 }])(
    'rejects invalid sessionId %j with -32602',
    (params) => {
      expect(() => handleSessionContinue(params, makeHost())).toThrow(
        expect.objectContaining({ code: -32602 }),
      );
    },
  );

  it('rejects non-live sessions and non-string confirmCancellation with -32602', () => {
    expect(() =>
      handleSessionContinue(
        { sessionId: SESSION_ID },
        makeHost({ isLive: () => false }),
      ),
    ).toThrow(expect.objectContaining({ code: -32602 }));

    expect(() =>
      handleSessionContinue(
        { sessionId: SESSION_ID, confirmCancellation: 123 },
        makeHost(),
      ),
    ).toThrow(expect.objectContaining({ code: -32602 }));
  });

  it('returns accepted: false, interruption: none for a clean live session', () => {
    expect(
      handleSessionContinue(
        { sessionId: SESSION_ID.toUpperCase() },
        makeHost(),
      ),
    ).toEqual({
      accepted: false,
      interruption: 'none',
    });
  });
});
