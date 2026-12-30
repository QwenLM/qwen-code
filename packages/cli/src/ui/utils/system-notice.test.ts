/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatShortContextFileLabel,
  getSystemNoticeGroup,
  isSameContextFileSet,
  parseSystemNotice,
  summarizeStartupWarning,
} from './system-notice.js';

describe('system-notice', () => {
  it('parses Read context files announcements into compact labels and full paths', () => {
    const parsed = parseSystemNotice(
      'Read context files: /repo/AGENTS.md, /repo/packages/cli/AGENTS.md',
      '/repo',
    );
    expect(parsed).toEqual({
      kind: 'context-files',
      files: ['/repo/AGENTS.md', '/repo/packages/cli/AGENTS.md'],
      shortLabels: ['AGENTS.md', 'packages/cli/AGENTS.md'],
    });
  });

  it('parses singular and plural extension update notices into interactive rows', () => {
    expect(
      parseSystemNotice(
        'You have 1 extension with an update available, run "/extensions list" for more information.',
      ),
    ).toEqual({
      kind: 'extension-update',
      count: 1,
      summary: '1 extension available',
      command: '/extensions list',
    });

    expect(
      parseSystemNotice(
        'You have 3 extensions with an update available, run "/extensions list" for more information.',
      ),
    ).toEqual({
      kind: 'extension-update',
      count: 3,
      summary: '3 extensions available',
      command: '/extensions list',
    });
  });

  it('parses concise single-line operational notices containing a slash command', () => {
    expect(
      parseSystemNotice(
        'Failed to refresh extension content. Run /reload-plugins to apply updates.',
      ),
    ).toEqual({
      kind: 'command-notice',
      tag: 'notice',
      body: 'Failed to refresh extension content',
      command: '/reload-plugins',
    });
  });

  it('keeps multi-line or plain notices as plain text', () => {
    expect(parseSystemNotice('Session saved cleanly.')).toEqual({
      kind: 'plain',
      text: 'Session saved cleanly.',
    });
    const multiLine = 'Line 1\nRun /help for details';
    expect(parseSystemNotice(multiLine)).toEqual({
      kind: 'plain',
      text: multiLine,
    });
  });

  it('shortens paths relative to workingDirectory when inside workspace', () => {
    expect(
      formatShortContextFileLabel('/workspace/docs/AGENTS.md', '/workspace'),
    ).toBe('docs/AGENTS.md');
  });

  it('parses multi-line model switch receipts into a single collapsible model-switch notice', () => {
    const parsed = parseSystemNotice(
      [
        'authType: anthropic',
        'Using model: claude-opus-5-5',
        'Provider: IdeaLab',
        'Base URL: https://idealab.alibaba-inc.com/api/anthropic',
        'API key: sk-…1234',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      kind: 'model-switch',
      model: 'claude-opus-5-5',
      isRuntime: false,
      scopeSuffix: undefined,
      authType: 'anthropic',
      provider: 'IdeaLab',
      baseUrl: 'https://idealab.alibaba-inc.com/api/anthropic',
      apiKey: 'sk-…1234',
    });
    expect(getSystemNoticeGroup('Using model: claude-opus-5-5')).toBe('model');
  });

  it('parses two-line git-clone Qwen Code update notices into a single app-update row', () => {
    const parsed = parseSystemNotice(
      'Qwen Code update available! 0.34.0 → 0.35.0\nRunning from a local git clone. Please update with "git pull".',
    );
    expect(parsed).toEqual({
      kind: 'app-update',
      summary: '0.34.0 → 0.35.0 available',
      actionHint: 'git pull',
      command: undefined,
    });
  });

  it('classifies quiet model and config notices into tagged-info groups', () => {
    expect(parseSystemNotice('Kept model as qwen4-max')).toEqual({
      kind: 'tagged-info',
      tag: 'model',
      body: 'Kept model as qwen4-max',
    });
    expect(
      parseSystemNotice('Status line preset saved to workspace settings.'),
    ).toEqual({
      kind: 'tagged-info',
      tag: 'config',
      body: 'Status line preset saved to workspace settings.',
    });
    expect(
      isSameContextFileSet(
        ['/repo/AGENTS.md', '/home/.qwen/output-language.md'],
        ['/home/.qwen/output-language.md', '/repo/AGENTS.md'],
      ),
    ).toBe(true);
  });

  it('summarizes long always-on context warnings with the exact token count and threshold', () => {
    const result = summarizeStartupWarning(
      "Warning: Loaded always-on context (QWEN.md context files + auto-memory) uses about 14,299 tokens, more than 10,000 tokens — the smaller of that and 15% of this model's 1,000,000 token context window.",
    );
    expect(result).toEqual({
      summary: 'Always-on context is 14,299 tokens (>10,000 limit)',
      hasMore: true,
    });
  });
});
