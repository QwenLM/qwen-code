/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createEarlyPromptCommit } from './early-prompt-commit';
import { replyQuote } from '../test/replyQuoteHelper';

function createCommit(text: string, commit = vi.fn()) {
  return createEarlyPromptCommit({
    startedWithoutSession: true,
    deferred: false,
    commit,
    text,
    getText: () => text,
    getInputAnnotations: () => undefined,
    getEditor: () => null,
    owner: { sessionId: undefined, sourceVersion: 1 },
    getCurrentSessionId: () => undefined,
    getCurrentSourceVersion: () => 1,
    getAllocatedSessionId: () => 'allocated',
  });
}

describe('createEarlyPromptCommit', () => {
  it('commits prose when starting without a session', () => {
    const commit = vi.fn();
    expect(createCommit('hello', commit).committed).toBe(true);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it.each(['/help', '!pwd', '！pwd', ' ！pwd', '！git\nstatus'])(
    'defers the early commit for command %j',
    (text) => {
      const commit = vi.fn();
      expect(createCommit(text, commit).committed).toBe(false);
      expect(commit).not.toHaveBeenCalled();
    },
  );

  it('restores draft quotes and body-coordinate annotations from the early snapshot', () => {
    const quote = replyQuote('a-early', 'Quoted excerpt');
    const annotation = {
      type: 'reference' as const,
      start: 4,
      end: 15,
      text: '@report.txt',
      reference: { id: 'file:@report.txt' },
    };
    const editor = {
      hasInput: vi.fn(() => false),
      setText: vi.fn(),
      addTags: vi.fn(),
      replaceReplyQuotes: vi.fn(),
      restoreInputAnnotations: vi.fn(),
    };
    createEarlyPromptCommit({
      startedWithoutSession: true,
      deferred: false,
      commit: vi.fn(),
      text: '> [Quoted reply](qwen-quote://v1/a-early)\n> Quoted excerpt\n\nSee @report.txt now',
      draftText: 'See @report.txt now',
      draftReplyQuotes: [quote],
      draftInputAnnotations: [annotation],
      getText: () => 'expanded',
      getInputAnnotations: () => [{ ...annotation, start: 59, end: 70 }],
      getEditor: () => editor,
      owner: { sessionId: undefined, sourceVersion: 1 },
      getCurrentSessionId: () => undefined,
      getCurrentSourceVersion: () => 1,
      getAllocatedSessionId: () => 'allocated',
    }).restore();
    expect(editor.setText).toHaveBeenCalledWith('See @report.txt now');
    expect(editor.replaceReplyQuotes).toHaveBeenCalledWith([quote]);
    expect(editor.restoreInputAnnotations).toHaveBeenCalledWith([annotation]);
  });
});
