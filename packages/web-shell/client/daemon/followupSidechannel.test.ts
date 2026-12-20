/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  clearSidechannelFollowupSuggestion,
  followupGroup,
  getRestoredFollowupSuggestion,
  getSidechannelFollowupSuggestion,
  ignoreSidechannelFollowupSuggestion,
  parseSidechannelFollowupSuggestion,
  publishRestoredFollowupSuggestion,
  publishSidechannelFollowupSuggestion,
  rememberGroup,
} from './followupSidechannel.js';

afterEach(() => {
  clearSidechannelFollowupSuggestion();
});

describe('parseSidechannelFollowupSuggestion', () => {
  it('keeps a single-suggestion frame shape unchanged', () => {
    expect(
      parseSidechannelFollowupSuggestion({
        type: 'followup_suggestion',
        data: { sessionId: 's-1', suggestion: 'run the tests', promptId: 'p1' },
      }),
    ).toEqual({
      sessionId: 's-1',
      suggestion: 'run the tests',
      promptId: 'p1',
    });
  });

  it('carries the suggestions list and drops non-string entries', () => {
    expect(
      parseSidechannelFollowupSuggestion({
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'a',
          suggestions: ['a', 3, '', 'b'],
          promptId: 'p1',
        },
      }),
    ).toEqual({
      sessionId: 's-1',
      suggestion: 'a',
      suggestions: ['a', 'b'],
      promptId: 'p1',
    });
  });

  it('keeps a chips-only frame whose ghost text is empty', () => {
    expect(
      parseSidechannelFollowupSuggestion({
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: '',
          suggestions: ['a', 'b'],
          promptId: 'p1',
        },
      }),
    ).toEqual({
      sessionId: 's-1',
      suggestion: '',
      suggestions: ['a', 'b'],
      promptId: 'p1',
    });
  });

  it('rejects frames without a session, suggestion or prompt id', () => {
    expect(
      parseSidechannelFollowupSuggestion({
        type: 'followup_suggestion',
        data: { sessionId: 's-1', suggestion: '', promptId: 'p1' },
      }),
    ).toBeUndefined();
    expect(
      parseSidechannelFollowupSuggestion({
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: '',
          suggestions: [],
          promptId: 'p1',
        },
      }),
    ).toBeUndefined();
    expect(
      parseSidechannelFollowupSuggestion({
        type: 'followup_suggestion',
        data: { suggestions: ['a'], promptId: 'p1' },
      }),
    ).toBeUndefined();
  });
});

describe('publishSidechannelFollowupSuggestion', () => {
  it('publishes a copy so later mutation of the source does not leak', () => {
    const source = {
      sessionId: 's-1',
      suggestion: 'a',
      promptId: 'history-turn-1',
      daemonPromptId: 'admitted-turn-1',
    };
    publishSidechannelFollowupSuggestion(source);
    expect(getSidechannelFollowupSuggestion('s-1')).toEqual(source);
    expect(getSidechannelFollowupSuggestion('s-1')).not.toBe(source);
  });

  it('keeps the admitted daemon ID separate and clears only the owning session', () => {
    const data = {
      sessionId: 's-1',
      suggestion: '',
      promptId: 'history-turn-1',
      daemonPromptId: 'admitted-turn-1',
      suggestions: ['Next'],
    };
    const suggestion = parseSidechannelFollowupSuggestion({
      type: 'followup_suggestion',
      data,
    });
    expect(suggestion).toEqual(data);
    publishSidechannelFollowupSuggestion(suggestion!);
    clearSidechannelFollowupSuggestion('s-2');
    expect(getSidechannelFollowupSuggestion('s-1', 'admitted-turn-1')).toEqual(
      data,
    );
    clearSidechannelFollowupSuggestion('s-1');
    expect(
      getSidechannelFollowupSuggestion('s-1', 'admitted-turn-1'),
    ).toBeUndefined();
  });

  it('does not republish or re-remember an ignored turn', () => {
    const data = {
      sessionId: 's-1',
      promptId: 'history-turn-1',
      daemonPromptId: 'admitted-turn-1',
      suggestion: '',
      suggestions: ['Next'],
    };
    rememberGroup('s-1', 'admitted-turn-1', 'digest', ['Next']);
    ignoreSidechannelFollowupSuggestion('s-1', [
      'history-turn-1',
      'admitted-turn-1',
    ]);
    expect(followupGroup('s-1')).toBeUndefined();
    rememberGroup('s-1', 'admitted-turn-1', 'digest', ['Next']);
    expect(followupGroup('s-1')).toBeUndefined();
    publishSidechannelFollowupSuggestion(data);
    expect(getSidechannelFollowupSuggestion('s-1')).toBeUndefined();
    expect(
      getSidechannelFollowupSuggestion('s-1', 'admitted-turn-1'),
    ).toBeUndefined();
  });

  it('drops a restored group when its turn is ignored and rejects republishing it', () => {
    const restored = {
      sessionId: 's-1',
      promptId: 'history-turn-1',
      daemonPromptId: 'admitted-turn-1',
      suggestion: '',
      suggestions: ['Next'],
    };
    publishRestoredFollowupSuggestion(restored, 's-1');
    expect(getRestoredFollowupSuggestion('s-1')).toEqual(restored);
    ignoreSidechannelFollowupSuggestion('s-1', ['admitted-turn-1']);
    expect(getRestoredFollowupSuggestion('s-1')).toBeUndefined();
    publishRestoredFollowupSuggestion(restored, 's-1');
    expect(getRestoredFollowupSuggestion('s-1')).toBeUndefined();
  });
});
