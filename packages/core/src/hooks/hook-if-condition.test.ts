/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  hookIfMatches,
  hookIfProblem,
  hookRunsForIf,
} from './hook-if-condition.js';
import { HookEventName, HookType, type HookConfig } from './types.js';

const root = '/repo';

function runs(
  condition: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  eventName: string = HookEventName.PreToolUse,
): boolean {
  return hookIfMatches(
    condition,
    eventName,
    { cwd: root, tool_name: toolName, tool_input: toolInput },
    root,
  );
}

describe('hookIfMatches', () => {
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
  ])('%s on %j → %s', (condition, command, expected) => {
    const tool = condition.startsWith('Monitor')
      ? 'monitor'
      : 'run_shell_command';
    expect(runs(condition, tool, { command })).toBe(expected);
  });

  it('runs on a command substitution only for a shell rule', () => {
    expect(runs('Edit', 'run_shell_command', { command: 'echo $(x)' })).toBe(
      false,
    );
    expect(
      runs('Monitor(x *)', 'run_shell_command', { command: 'echo $(x)' }),
    ).toBe(false);
    expect(runs('Bash(x *)', 'monitor', { command: 'echo $(x)' })).toBe(true);
  });

  it('matches file tools by path', () => {
    expect(runs('Edit(*.ts)', 'edit', { file_path: '/repo/a.ts' })).toBe(true);
    expect(runs('Edit(*.ts)', 'edit', { file_path: '/repo/src/a.ts' })).toBe(
      false,
    );
    expect(
      runs('Edit(**/*.ts)', 'write_file', { file_path: '/repo/src/a.ts' }),
    ).toBe(true);
    expect(runs('Edit(src/**)', 'edit', { file_path: '/repo/src/a.md' })).toBe(
      true,
    );
    expect(runs('Edit(src/**)', 'edit', { file_path: '/repo/lib/a.md' })).toBe(
      false,
    );
  });

  it('does not match another tool', () => {
    expect(runs('Bash(git *)', 'edit', { file_path: '/repo/a.ts' })).toBe(
      false,
    );
    expect(runs('Edit', 'run_shell_command', { command: 'ls' })).toBe(false);
  });

  it('matches MCP tools by name', () => {
    expect(
      runs('mcp__github__create_issue', 'mcp__github__create_issue', {}),
    ).toBe(true);
    expect(runs('mcp__github__*', 'mcp__github__create_issue', {})).toBe(true);
    expect(runs('mcp__github__*', 'mcp__jira__create_issue', {})).toBe(false);
  });

  it('is evaluated on every tool event', () => {
    for (const eventName of [
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolUseFailure,
      HookEventName.PermissionRequest,
      HookEventName.PermissionDenied,
    ]) {
      expect(
        runs(
          'Bash(git *)',
          'run_shell_command',
          { command: 'git push' },
          eventName,
        ),
      ).toBe(true);
    }
  });

  it('never matches on other events or without a tool', () => {
    expect(
      runs(
        'Bash(git *)',
        'run_shell_command',
        { command: 'git push' },
        HookEventName.PostToolBatch,
      ),
    ).toBe(false);
    expect(
      hookIfMatches(
        'Bash',
        HookEventName.UserPromptSubmit,
        { cwd: root },
        root,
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
    hookRunsForIf(hook(condition), eventName, input, () => root);

  it('runs a hook without a condition or with an empty one', () => {
    expect(runsOn(undefined, HookEventName.Stop)).toBe(true);
    expect(runsOn('', HookEventName.PreToolUse)).toBe(true);
  });

  it('ignores a condition that is not a rule', () => {
    expect(runsOn('Bash(rm *', HookEventName.PreToolUse)).toBe(true);
    expect(runsOn(7, HookEventName.PreToolUse)).toBe(true);
  });

  it('applies a rule on tool events and never runs elsewhere', () => {
    expect(runsOn('Bash(git *)', HookEventName.PreToolUse)).toBe(true);
    expect(runsOn('Bash(rm *)', HookEventName.PreToolUse)).toBe(false);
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
