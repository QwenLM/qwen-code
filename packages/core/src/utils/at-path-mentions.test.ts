/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseAtCommands, parseAtMentions } from './at-path-mentions.js';

describe('parseAtMentions', () => {
  it('extracts file paths and skips URLs, lone @ and prefixed refs', () => {
    expect(parseAtMentions('Check @data.txt, then @../notes.txt')).toEqual([
      'data.txt',
      '../notes.txt',
    ]);
    expect(parseAtMentions('see @https://example.com/a?b=1, ok')).toEqual([]);
    expect(
      parseAtMentions('mail @ and @ext:foo @session:bar @mcp:baz'),
    ).toEqual([]);
    expect(parseAtMentions('@data.txt @data.txt')).toEqual(['data.txt']);
  });

  it.skipIf(process.platform === 'win32')(
    'handles escaped spaces, tilde paths and punctuation boundaries',
    () => {
      expect(parseAtMentions('@my\\ notes.txt')).toEqual(['my notes.txt']);
      expect(parseAtMentions('@~/my_data.txt.')).toEqual(['~/my_data.txt']);
      expect(parseAtMentions('(@a.txt; @b.txt)')).toEqual(['a.txt', 'b.txt']);
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'keeps backslashes unescaped on Windows',
    () => {
      expect(parseAtMentions('@my\\ notes.txt')).toEqual(['my\\ notes.txt']);
    },
  );
});

describe('parseAtCommands', () => {
  it('splits adjacent @session references when requested', () => {
    expect(
      parseAtCommands(
        '@session:Notes@Work@session:Prior',
        true,
        'session:',
      ).flatMap((part) =>
        part.type === 'atPath' ? [part.content.slice(1)] : [],
      ),
    ).toEqual(['session:Notes@Work', 'session:Prior']);
  });

  it('keeps escaped spaces inside a session title', () => {
    expect(
      parseAtCommands(
        '@session:Notes\\ @session:Work @session:Prior',
        true,
        'session:',
      )
        .filter((part) => part.type === 'atPath')
        .map((part) => part.content),
    ).toEqual(['@session:Notes @session:Work', '@session:Prior']);
  });

  it('keeps full URLs and stops at CJK punctuation', () => {
    const url = 'https://example.com/a?x=1&y=2';
    expect(
      parseAtCommands(`@${url}。分析一下`)
        .filter((part) => part.type === 'atPath')
        .map((part) => part.content),
    ).toEqual([`@${url}`]);
  });
});
