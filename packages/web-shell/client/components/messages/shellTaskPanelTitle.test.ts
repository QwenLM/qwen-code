/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { shellTaskPanelTitle } from './TasksStatusMessage';

describe('shellTaskPanelTitle', () => {
  it('uses the executable basename instead of the full command', () => {
    expect(
      shellTaskPanelTitle(
        '/opt/homebrew/opt/mariadb@10.11/bin/mariadbd --datadir=/tmp/fg12d-db',
      ),
    ).toBe('mariadbd');
  });

  it('skips leading environment assignments', () => {
    expect(shellTaskPanelTitle('FOO=1 BAR=2 node server.js')).toBe('node');
  });

  it('returns an empty string for an empty command', () => {
    expect(shellTaskPanelTitle('')).toBe('');
  });

  it('keeps a quoted executable together', () => {
    expect(shellTaskPanelTitle('"my script.sh" --flag')).toBe('my script.sh');
  });

  it('skips quoted environment assignments', () => {
    expect(shellTaskPanelTitle('FOO="a b" node server.js')).toBe('node');
  });

  it('prefers a distinct human-readable description over the executable name', () => {
    expect(
      shellTaskPanelTitle(
        'sleep 590 # intentional-sleep: review-pr stage 20\ngh run view 46228674086',
        'Capture review-pr completion (stage 20)',
      ),
    ).toBe('Capture review-pr completion (stage 20)');
  });

  it('truncates long descriptions cleanly and falls back when description equals command', () => {
    const longDesc =
      'Capture review-pr completion for a very long workflow run stage 20';
    const title = shellTaskPanelTitle('sleep 590', longDesc);
    expect(title.length).toBe(48);
    expect(title.endsWith('…')).toBe(true);
    expect(shellTaskPanelTitle('npm test', 'npm test')).toBe('npm');
  });

  it('truncates astral emoji descriptions by Unicode code points without stranding a lone surrogate', () => {
    const emojiDesc = 'a'.repeat(46) + '🚀'.repeat(10);
    const title = shellTaskPanelTitle('sleep 590', emojiDesc);
    expect(Array.from(title)).toHaveLength(48);
    expect(title.endsWith('…')).toBe(true);
    expect(title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(title).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});
