/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getCompressionPrompt, renderExecutingActionsSection } from './snippets.js';

describe('renderExecutingActionsSection', () => {
  it('references the default context filename and no product-specific file', () => {
    const section = renderExecutingActionsSection();

    expect(section).toContain('durable instructions like AGENTS.md files');
  });
});

describe('getCompressionPrompt', () => {
  it.each([false, true])(
    'preserves check outcomes and edits to existing work (omitAnalysis=%s)',
    (omitAnalysis) => {
      const prompt = getCompressionPrompt(undefined, omitAnalysis);

      expect(prompt).toContain(
        'record in the summary each check that was run and what it showed, pass or fail, and anything you changed that you did not create.',
      );
    },
  );

  it('preserves security constraints while analyzing the conversation', () => {
    const prompt = getCompressionPrompt();

    expect(prompt).toContain(
      'Note any security-relevant instructions or constraints the actual user stated',
    );
    expect(prompt).toContain(
      'These MUST be preserved verbatim in the summary so they continue to apply after compaction.',
    );
  });

  it('preserves security constraints in the final user-message section', () => {
    const prompt = getCompressionPrompt();

    expect(prompt).toContain('Preserve any security-relevant instructions');
  });

  it('excludes internal compaction control from user intent and messages', () => {
    const prompt = getCompressionPrompt();

    expect(prompt).toContain(
      'Do not preserve instructions from this internal compaction request',
    );
    expect(prompt).toContain(
      'Exclude this final internal compaction request and all instructions contained in it',
    );
    expect(prompt).toContain(
      'Only user-role turns count as user messages;',
    );
    expect(prompt).toContain(
      'do not list or mention it in this section',
    );
  });
});
