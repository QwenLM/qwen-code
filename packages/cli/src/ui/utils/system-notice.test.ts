/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatShortContextFileLabel,
  parseSystemNotice,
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
});
