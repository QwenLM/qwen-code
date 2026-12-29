/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  hookIfMatches,
  hookIfProblem,
  hookRunsForIf,
} from './hook-if-condition.js';
import { HookEventName, HookType, type HookConfig } from './types.js';
import type { ShellType } from '../utils/shell-utils.js';
import {
  isShellCommandReadOnlyAST,
  isShellCommandReadOnlyASTInDirectory,
} from '../utils/shellAstParser.js';

vi.mock('../utils/shellAstParser.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shellAstParser.js')>();
  return {
    ...actual,
    isShellCommandReadOnlyAST: vi.fn(actual.isShellCommandReadOnlyAST),
    isShellCommandReadOnlyASTInDirectory: vi.fn(
      actual.isShellCommandReadOnlyASTInDirectory,
    ),
  };
});

const root = '/repo';
const runtime = {
  getProjectRoot: () => root,
  getShellType: () => 'bash' as const,
};

function runs(
  condition: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  eventName: string = HookEventName.PreToolUse,
): Promise<boolean> {
  return hookIfMatches(
    condition,
    eventName,
    { cwd: root, tool_name: toolName, tool_input: toolInput },
    runtime,
  );
}

describe('hookIfMatches', () => {
  it.each<{ shellType: ShellType | null; matches: boolean }>([
    { shellType: 'bash', matches: true },
    { shellType: 'cmd', matches: false },
    { shellType: 'powershell', matches: false },
    { shellType: null, matches: false },
  ])(
    'matches a continued command with a variable in shell type $shellType',
    async ({ shellType, matches }) => {
      for (const [condition, tool_name] of [
        ['Bash(npm test)', 'run_shell_command'],
        ['Monitor(npm test)', 'monitor'],
      ] as const) {
        const input = {
          cwd: root,
          tool_name,
          tool_input: { command: 'npm test -- "$TEST_FILE"' },
        };
        const invocationRuntime = { ...runtime, getShellType: () => shellType };
        expect(
          await hookIfMatches(
            condition,
            HookEventName.PreToolUse,
            input,
            invocationRuntime,
          ),
        ).toBe(true);
        expect(
          await hookIfMatches(
            condition,
            HookEventName.PreToolUse,
            {
              ...input,
              tool_input: { command: 'npm \\\n  test -- "$TEST_FILE"' },
            },
            invocationRuntime,
          ),
        ).toBe(matches);
      }
    },
  );

  it.each<{ shellType: ShellType | null; matches: boolean }>([
    { shellType: 'bash', matches: true },
    { shellType: 'cmd', matches: false },
    { shellType: 'powershell', matches: false },
    { shellType: null, matches: false },
  ])(
    'matches a Bash-wrapped Monitor script in $shellType',
    async ({ shellType, matches }) => {
      expect(
        await hookIfMatches(
          'Monitor(pwd -P)',
          HookEventName.PreToolUse,
          {
            cwd: root,
            tool_name: 'monitor',
            tool_input: { command: "bash -c 'pwd \\\n  -P'" },
          },
          { ...runtime, getShellType: () => shellType },
        ),
      ).toBe(matches);
    },
  );

  it.each(["pwsh -Command 'Get-Location'", 'cmd /c "cd"'])(
    'uses the launch shell for a command after %s',
    async (wrapper) => {
      expect(
        await runs('Monitor(pwd -P)', 'monitor', {
          command: wrapper + ' && pwd \\\n  -P',
        }),
      ).toBe(true);
    },
  );

  it('does not classify an unmatched shell command as allow or ask', async () => {
    expect(
      await runs('Bash(rm *)', 'run_shell_command', { command: 'git status' }),
    ).toBe(false);
    expect(
      await runs('Bash(rm *)', 'run_shell_command', {
        command: 'git status && git diff',
      }),
    ).toBe(false);
    expect(isShellCommandReadOnlyAST).not.toHaveBeenCalled();
    expect(isShellCommandReadOnlyASTInDirectory).not.toHaveBeenCalled();
  });

  it.each([
    ['Bash(git *)', 'FOO=bar git push', true],
    ['Bash(git *)', 'npm test && git push', true],
    ['Bash(git *)', 'npm test', false],
    ['Bash(git *)', 'npm test; git push', true],
    ['Bash(git *)', 'cat log | git apply', true],
    ['Bash(git *)', 'npm test\ngit push', true],
    ['Bash(rm *)', 'echo $(rm -rf /tmp/x)', true],
    ['Bash(rm *)', 'echo `rm -rf /tmp/x`', true],
    ['Bash(rm *)', 'echo $(date)', true],
    ['Bash(rm *)', 'echo date', false],
    ['Bash(rm *)', "bash -c 'rm -rf /tmp/x'", false],
    ['Bash', 'ls', true],
    ['Monitor(tail *)', 'tail -f log', true],
  ])('%s on %j → %s', async (condition, command, expected) => {
    const tool = condition.startsWith('Monitor')
      ? 'monitor'
      : 'run_shell_command';
    expect(await runs(condition, tool, { command })).toBe(expected);
  });

  it('checks a shell pattern against each complete segment', async () => {
    const condition = 'Bash(echo *second)';
    expect(
      await runs(condition, 'run_shell_command', {
        command: 'echo first && printf second',
      }),
    ).toBe(false);
    expect(
      await runs(condition, 'run_shell_command', {
        command: 'printf first && echo second',
      }),
    ).toBe(true);
  });

  it('runs on a command substitution only for a shell rule', async () => {
    expect(
      await runs('Edit', 'run_shell_command', { command: 'echo $(x)' }),
    ).toBe(false);
    expect(
      await runs('Monitor(x *)', 'run_shell_command', { command: 'echo $(x)' }),
    ).toBe(false);
    expect(await runs('Bash(x *)', 'monitor', { command: 'echo $(x)' })).toBe(
      true,
    );
  });

  it('matches file tools by path', async () => {
    expect(await runs('Edit(*.ts)', 'edit', { file_path: '/repo/a.ts' })).toBe(
      true,
    );
    expect(
      await runs('Edit(*.ts)', 'edit', { file_path: '/repo/src/a.ts' }),
    ).toBe(false);
    expect(
      await runs('Edit(**/*.ts)', 'write_file', {
        file_path: '/repo/src/a.ts',
      }),
    ).toBe(true);
    expect(
      await runs('Edit(src/**)', 'edit', { file_path: '/repo/src/a.md' }),
    ).toBe(true);
    expect(
      await runs('Edit(src/**)', 'edit', { file_path: '/repo/lib/a.md' }),
    ).toBe(false);
  });

  it('does not match another tool', async () => {
    expect(await runs('Bash(git *)', 'edit', { file_path: '/repo/a.ts' })).toBe(
      false,
    );
    expect(await runs('Edit', 'run_shell_command', { command: 'ls' })).toBe(
      false,
    );
  });

  it('matches MCP tools by name', async () => {
    expect(
      await runs('mcp__github__create_issue', 'mcp__github__create_issue', {}),
    ).toBe(true);
    expect(await runs('mcp__github__*', 'mcp__github__create_issue', {})).toBe(
      true,
    );
    expect(await runs('mcp__github__*', 'mcp__jira__create_issue', {})).toBe(
      false,
    );
  });

  it.each([
    'npm \\\n  test -- "$TEST_FILE"',
    'npm \\\n  test -- "$TEST_FILE" # run the selected fixture',
  ])('is evaluated on every tool event for %j', async (command) => {
    for (const eventName of [
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolUseFailure,
      HookEventName.PermissionRequest,
      HookEventName.PermissionDenied,
    ]) {
      expect(
        await runs(
          'Bash(npm test)',
          'run_shell_command',
          { command },
          eventName,
        ),
      ).toBe(true);
    }
  });

  it('never matches on other events or without a tool', async () => {
    expect(
      await runs(
        'Bash(git *)',
        'run_shell_command',
        { command: 'git push' },
        HookEventName.PostToolBatch,
      ),
    ).toBe(false);
    expect(
      await hookIfMatches(
        'Bash',
        HookEventName.UserPromptSubmit,
        { cwd: root },
        runtime,
      ),
    ).toBe(false);
  });
});

describe('hookRunsForIf', () => {
  const input = {
    cwd: root,
    tool_name: 'run_shell_command',
    tool_input: { command: 'git push' },
  };
  const hook = (condition: unknown) =>
    ({ type: HookType.Command, command: 'a.sh', if: condition }) as HookConfig;
  const runsOn = (condition: unknown, eventName: string) =>
    hookRunsForIf(hook(condition), eventName, input, runtime);

  it('runs a hook without a condition or with an empty one', () => {
    expect(runsOn(undefined, HookEventName.Stop)).toBe(true);
    expect(runsOn('', HookEventName.PreToolUse)).toBe(true);
  });

  it('ignores a condition that is not a rule', async () => {
    expect(await runsOn('Bash(rm *', HookEventName.PreToolUse)).toBe(true);
    expect(await runsOn(7, HookEventName.PreToolUse)).toBe(true);
    expect(await runsOn('(notes.md)', HookEventName.PreToolUse)).toBe(true);
  });

  it('applies a rule on tool events and never runs elsewhere', async () => {
    expect(await runsOn('Bash(git *)', HookEventName.PreToolUse)).toBe(true);
    expect(await runsOn('Bash(rm *)', HookEventName.PreToolUse)).toBe(false);
    expect(runsOn('Bash(git *)', HookEventName.Stop)).toBe(false);
  });
});

describe('hookIfProblem', () => {
  it('accepts a rule on a tool event', () => {
    expect(hookIfProblem(undefined, HookEventName.Stop)).toBeUndefined();
    expect(hookIfProblem('', HookEventName.Stop)).toBeUndefined();
    expect(
      hookIfProblem('Bash(git *)', HookEventName.PermissionDenied),
    ).toBeUndefined();
  });

  it.each([
    [42],
    ['  '],
    ['Bash(git *'],
    ['Bash)'],
    ['Bash git'],
    ['Bash(git *))'],
    ['Bash(git *) && Bash(rm *)'],
    ['(notes.md)'],
  ])('rejects %j as invalid', (condition) => {
    expect(hookIfProblem(condition, HookEventName.PreToolUse)).toBe('invalid');
  });

  it('accepts parentheses that a path or tool specifier can contain', () => {
    for (const condition of ['Edit(src/(a).ts)', 'mcp__x__y(foo)', 'Read']) {
      expect(
        hookIfProblem(condition, HookEventName.PreToolUse),
      ).toBeUndefined();
    }
  });

  it('flags a rule on an event without a tool', () => {
    expect(hookIfProblem('Bash', HookEventName.Stop)).toBe('event');
    expect(hookIfProblem('Bash', HookEventName.PostToolBatch)).toBe('event');
  });
});
