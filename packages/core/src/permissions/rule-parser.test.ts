/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildPermissionRules,
  matchesCommandPattern,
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

describe('matchesCommandPattern parameter expansion preservation', () => {
  it('preserves ${VAR:-default} parameter expansions instead of collapsing them to empty strings', () => {
    expect(
      matchesCommandPattern(
        '${QWEN_CODE_CLI:-qwen} review *',
        '"${QWEN_CODE_CLI:-qwen}" review capture-local --effort high',
      ),
    ).toBe(true);
    expect(
      matchesCommandPattern(
        '${QWEN_CODE_CLI:-qwen} review *',
        '"${QWEN_CODE_CLI:-qwen}" status',
      ),
    ).toBe(false);
  });

  it('keeps legacy collapsed expansion matching only for restrictive (deny/ask) rules', () => {
    expect(
      matchesCommandPattern('rm -rf *', '${NOTHING}rm -rf /', {
        restrictive: true,
      }),
    ).toBe(true);
    expect(
      matchesCommandPattern('git push *', 'git ${X}push --force origin main', {
        restrictive: true,
      }),
    ).toBe(true);
    expect(
      matchesCommandPattern('git push *', 'git ${X} push --force origin main', {
        restrictive: true,
      }),
    ).toBe(true);

    // Non-restrictive (allow) matching must not drop unresolved expansions.
    expect(matchesCommandPattern('git status *', '"${SHELL}" git status')).toBe(
      false,
    );
    expect(matchesCommandPattern('npm run build *', 'npm ${X} run build')).toBe(
      false,
    );
    expect(matchesCommandPattern('git push *', 'git ${X}push --force')).toBe(
      false,
    );
  });

  it('keeps quoted literals and multi-word quoted arguments literal', () => {
    expect(matchesCommandPattern('"*"', 'rm -rf /')).toBe(false);
    expect(matchesCommandPattern('"git *"', 'git push --force')).toBe(false);
    expect(
      matchesCommandPattern(
        'git log --grep "fix*"',
        'git log --grep fixANYTHING',
      ),
    ).toBe(false);
    expect(
      matchesCommandPattern('git commit -m "a b"', 'git commit -m a b'),
    ).toBe(false);
    expect(matchesCommandPattern('"$X *"', 'anything here')).toBe(false);
  });

  it('normalizes quoted and brace-less variable patterns to match invocations', () => {
    expect(
      matchesCommandPattern(
        '"${QWEN_CODE_CLI:-qwen}" review *',
        '"${QWEN_CODE_CLI:-qwen}" review capture-local',
      ),
    ).toBe(true);
    expect(
      matchesCommandPattern(
        '"${QWEN_CODE_CLI:-qwen}" review *',
        '"${QWEN_CODE_CLI:-qwen}" status',
      ),
    ).toBe(false);
    expect(
      matchesCommandPattern(
        '$HOME/bin/qwen review *',
        '$HOME/bin/qwen review capture-local',
      ),
    ).toBe(true);
    expect(
      matchesCommandPattern('$HOME/bin/qwen review *', '$HOME/bin/qwen status'),
    ).toBe(false);
    expect(matchesCommandPattern('ls *', 'lsof')).toBe(false);
    expect(matchesCommandPattern('git commit', 'gitcommit')).toBe(false);
  });

  it('keeps command substitution and special/positional parameters unchanged', () => {
    expect(matchesCommandPattern('echo $(date)', 'echo "$(date)"')).toBe(true);
    expect(matchesCommandPattern('echo $?', 'echo "$?"')).toBe(true);
  });
});
