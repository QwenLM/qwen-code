/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildPermissionRules,
  matchesPathPattern,
  matchesToolPattern,
  splitCompoundCommandSegments,
} from './rule-parser.js';
import type { CompoundCommandSegment } from './rule-parser.js';

describe('root directory permissions', () => {
  it.each([
    ['read_file', '/notes.txt'],
    ['list_directory', '/'],
    ['read_file', '/a/../notes.txt'],
    ['list_directory', '/./'],
    ['read_file', 'D:\\notes.txt'],
    ['read_file', 'D:/notes.txt'],
    ['glob', 'D:\\'],
  ])('does not persist %s on %s', (toolName, filePath) => {
    expect(buildPermissionRules({ toolName, filePath })).toEqual([]);
  });

  it.each([
    ['///**', '/'],
    ['//D://**', 'D:/'],
    ['D:\\/**', 'D:/'],
  ])('ignores legacy %s for allows only', (pattern, root) => {
    expect(matchesPathPattern(pattern, root, '/p', '/p')).toBe(false);
    expect(matchesPathPattern(pattern, root, '/p', '/p', 'canonical')).toBe(
      true,
    );
  });

  it('keeps explicit whole-volume patterns and ordinary directories', () => {
    expect(matchesPathPattern('//**', '/notes.txt', '/p', '/p')).toBe(true);
    expect(matchesPathPattern('//D:/**', 'D:/notes.txt', '/p', '/p')).toBe(
      true,
    );
    expect(
      buildPermissionRules({
        toolName: 'read_file',
        filePath: '/docs/notes.txt',
      }),
    ).toEqual(['Read(//docs/**)']);
  });
});

// A pathless glob search prompts with no concrete path in its permission
// context. `Read` is a meta-category covering every read tool, so persisting it
// there would allow reads of any path; the prompt has to stay one-time.
describe('path tools without a concrete path', () => {
  it.each(['glob', 'grep_search'])(
    'does not persist a tool-wide rule for %s',
    (toolName) => {
      expect(buildPermissionRules({ toolName })).toEqual([]);
    },
  );
});

// A lone CR right after a clobber operator is the whole redirect target: bash
// writes a file named `\r`, so the CR stays in the segment instead of being
// dropped as a line ending. `1>|` and `2>|` name it exactly as `>|` does.
describe('splitCompoundCommandSegments', () => {
  it.each<[title: string, command: string, expected: CompoundCommandSegment[]]>(
    [
      [
        '1>|',
        'cat 1>|\r\necho hi',
        [
          { command: 'cat 1>|\r', terminator: '\n' },
          { command: 'echo hi', terminator: '' },
        ],
      ],
      [
        '2>|',
        'cat 2>|\r\necho hi',
        [
          { command: 'cat 2>|\r', terminator: '\n' },
          { command: 'echo hi', terminator: '' },
        ],
      ],
    ],
  )('keeps the CR target behind %s', (_title, command, expected) => {
    expect(splitCompoundCommandSegments(command)).toEqual(expected);
  });
});

// The predicate a subagent's declaration filter applies to each deny entry,
// and that callers predicting the filter share.
describe('matchesToolPattern', () => {
  it.each([
    ['an exact built-in name', 'run_shell_command', 'run_shell_command', true],
    ['another built-in name', 'write_file', 'run_shell_command', false],
    [
      'an exact MCP tool name',
      'mcp__github__create_issue',
      'mcp__github__create_issue',
      true,
    ],
    [
      'a server-level MCP pattern',
      'mcp__github',
      'mcp__github__create_issue',
      true,
    ],
    [
      'an MCP server wildcard',
      'mcp__github__*',
      'mcp__github__create_issue',
      true,
    ],
    ['another MCP server', 'mcp__slack', 'mcp__github__create_issue', false],
  ])('%s', (_label, pattern, toolName, expected) => {
    expect(matchesToolPattern(pattern, toolName)).toBe(expected);
  });

  // Patterns are an MCP-only form: a built-in tool is matched by exact name.
  it('does not treat a pattern-shaped entry as a pattern for a built-in tool', () => {
    expect(matchesToolPattern('run_*', 'run_shell_command')).toBe(false);
  });
});
