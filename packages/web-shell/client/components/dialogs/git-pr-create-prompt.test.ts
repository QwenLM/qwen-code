/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildPrCreatePrompt } from './git-pr-create-prompt';

describe('buildPrCreatePrompt', () => {
  it('uses a concise generic Markdown template when no repository template is present', () => {
    const prompt = buildPrCreatePrompt({
      base: 'main',
      commitSummary: 'abc1234 feat: add widget',
      uncommittedSummary: '',
      template: null,
    });

    expect(prompt).toContain('relative to `main`');
    expect(prompt).toContain('## Summary');
    expect(prompt).toContain('## Changes');
    expect(prompt).toContain('## Verification');
    expect(prompt).toMatch(/do not reference file names or function names/i);
    expect(prompt).toContain('abc1234 feat: add widget');
    // Must not hardcode QwenLM/qwen-code-specific template blocks for arbitrary repos.
    expect(prompt).not.toContain('中文说明');
    expect(prompt).not.toContain('QwenLM/qwen-code');
    expect(prompt).not.toContain('<<<REPOSITORY_PR_TEMPLATE>>>');
  });

  it('falls back to the generic template when the repository template is blank whitespace', () => {
    const prompt = buildPrCreatePrompt({
      base: 'develop',
      commitSummary: 'def5678 fix: race',
      uncommittedSummary: '\nUncommitted changes:\n src/a.ts (+2 -1)',
      template: '   \n\t  ',
    });

    expect(prompt).toContain('## Summary');
    expect(prompt).not.toContain('<<<REPOSITORY_PR_TEMPLATE>>>');
    expect(prompt).toContain('Uncommitted changes:');
  });

  it('instructs the model to follow a discovered repository PR template inside boundary delimiters', () => {
    const repoTemplate = [
      '## Motivation',
      '',
      '## Rollout Plan',
      '- [ ] Feature flag verified',
    ].join('\n');

    const prompt = buildPrCreatePrompt({
      base: 'main',
      commitSummary: '1112223 feat: rollout toggle',
      uncommittedSummary: '',
      template: repoTemplate,
    });

    expect(prompt).toContain('<<<REPOSITORY_PR_TEMPLATE>>>');
    expect(prompt).toContain('## Motivation');
    expect(prompt).toContain('## Rollout Plan');
    expect(prompt).toContain('<<<END_REPOSITORY_PR_TEMPLATE>>>');
    expect(prompt).toMatch(/do not reference file names or function names/i);
    expect(prompt).not.toContain('## Verification');
    expect(prompt).not.toContain('中文说明');
  });
});
