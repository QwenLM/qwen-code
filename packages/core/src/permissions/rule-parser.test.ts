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
  normalizeBashRuleContinuedCommand,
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

describe('normalizeBashRuleContinuedCommand', () => {
  const continued = 'npm \\\n  test -- ';

  it.each([
    '$TEST_FILE',
    '"$TEST_FILE"',
    '${TEST_FILE}',
    '"${TEST_FILE}"',
    '"${TEST_FILE:-fixture}"',
    '"${TEST_FILE:+named fixture}"',
    '"$1"',
    '"${10}"',
    '"$?"',
    '"$$"',
    "'fixture\\\nname'",
    '"$TEST_FILE" # run the selected fixture',
  ])('keeps the spelling of the argument %j', (argument) => {
    expect(normalizeBashRuleContinuedCommand(continued + argument)).toBe(
      'npm test -- ' + argument,
    );
  });

  it.each([
    '"$(printf fixture)"',
    '"${TEST_FILE:-$DEFAULT_FILE}"',
    '"fixture" > output.txt',
    '"fixture"#literal',
    '"fixture" # comment\nprintf ready',
  ])('keeps the original command for non-simple syntax %j', (argument) => {
    const command = continued + argument;
    expect(normalizeBashRuleContinuedCommand(command)).toBe(command);
  });

  it('preserves the comment when the continuation joins it to the command', () => {
    expect(
      normalizeBashRuleContinuedCommand('npm test \\\n# run the fixture'),
    ).toBe('npm test # run the fixture');
  });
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
          { command: 'cat 1>|\r', startIndex: 0, terminator: '\n' },
          { command: 'echo hi', startIndex: 9, terminator: '' },
        ],
      ],
      [
        '2>|',
        'cat 2>|\r\necho hi',
        [
          { command: 'cat 2>|\r', startIndex: 0, terminator: '\n' },
          { command: 'echo hi', startIndex: 9, terminator: '' },
        ],
      ],
    ],
  )('keeps the CR target behind %s', (_title, command, expected) => {
    expect(splitCompoundCommandSegments(command)).toEqual(expected);
  });

  it('locates each trimmed segment in the original input', () => {
    expect(splitCompoundCommandSegments('  cd src &&\t head file  ')).toEqual([
      { command: 'cd src', startIndex: 2, terminator: '&&' },
      { command: 'head file', startIndex: 13, terminator: '' },
    ]);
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
