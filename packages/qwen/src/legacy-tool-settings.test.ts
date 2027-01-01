/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { findLegacyToolNamesInSettings } from './legacy-tool-settings.js';

describe('findLegacyToolNamesInSettings', () => {
  it('reports 0.28 names in permission rules and tool lists', () => {
    expect(
      findLegacyToolNamesInSettings({
        permissions: {
          allow: ['Read'],
          ask: ['write_file'],
          deny: ['Bash(rm)', 'run_shell_command(rm)'],
        },
        tools: { core: ['read_file'], exclude: ['save_memory'] },
      }),
    ).toEqual([
      'permissions.ask[0]: `write_file` is a 0.28 tool name; use `Write` instead.',
      'permissions.deny[1]: `run_shell_command` is a 0.28 tool name; use `Bash` instead.',
      'tools.core[0]: `read_file` is a 0.28 tool name; use `Read` instead.',
      'tools.exclude[0]: `save_memory` is a 0.28 tool name and is not supported in this version.',
    ]);
  });

  it('checks each alternative of a tool hook matcher', () => {
    expect(
      findLegacyToolNamesInSettings({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash' },
            { matcher: '^run_shell_command$|Read' },
          ],
          PostToolUse: [{ matcher: 'Edit|write_file' }],
          // Not a tool event: its matcher is not a tool name.
          SessionStart: [{ matcher: 'Shell' }],
        },
      }),
    ).toEqual([
      'hooks.PreToolUse[1].matcher: `run_shell_command` is a 0.28 tool name; use `Bash` instead.',
      'hooks.PostToolUse[0].matcher: `write_file` is a 0.28 tool name; use `Write` instead.',
    ]);
  });

  it('reads a hook matcher as the kernel does, as an unanchored regex', () => {
    const matched = (matcher: string) =>
      findLegacyToolNamesInSettings({ hooks: { PreToolUse: [{ matcher }] } });

    expect(matched('^(run_shell_command|write_file)$')).toEqual([
      'hooks.PreToolUse[0].matcher: `run_shell_command` is a 0.28 tool name; use `Bash` instead.',
      'hooks.PreToolUse[0].matcher: `write_file` is a 0.28 tool name; use `Write` instead.',
    ]);
    expect(matched('run_shell_command.*')).toHaveLength(1);
    expect(matched('(read_file)|Bash')).toHaveLength(1);
    // Not a regex: the kernel compares the whole matcher by name.
    expect(matched('read_file(')).toHaveLength(1);

    // Still fires on the new tool, so nothing is lost.
    expect(matched('^(run_shell_command|Bash)$')).toEqual([]);
    expect(matched('[Ee]dit|Write')).toEqual([]);
    expect(matched('.*')).toEqual([]);
    // MCP tools: only part of `grep_search` / `save_memory` matches.
    expect(matched('search')).toEqual([]);
    expect(matched('mcp__.*__memory')).toEqual([]);
  });

  it('rejects `Task` and `Shell`, naming the current tools they match', () => {
    const matched = (matcher: string) =>
      findLegacyToolNamesInSettings({ hooks: { PreToolUse: [{ matcher }] } });

    expect(matched('Task')).toEqual([
      expect.stringMatching(
        /^hooks\.PreToolUse\[0\]\.matcher: `Task` is a 0\.28 tool name; use `Agent` instead\. To match .*`TaskCreate`.*, name them instead\.$/,
      ),
    ]);
    expect(matched('Shell')).toEqual([
      expect.stringContaining('use `Bash` instead. To match `PowerShell`'),
    ]);
    // `Goal` still matches its replacement `GetGoal`.
    expect(matched('Goal')).toEqual([]);
  });

  it('accepts current names and unexpected shapes', () => {
    expect(
      findLegacyToolNamesInSettings({
        permissions: { deny: ['Bash', 'create_sub_session', 42] },
        tools: { core: 'Read' },
        hooks: { PreToolUse: [null, { matcher: 'Bash|Read' }] },
      }),
    ).toEqual([]);
    expect(
      findLegacyToolNamesInSettings({
        permissions: { deny: ['CreateSubSession', 'CreateSubSessionTool'] },
      }),
    ).toEqual([
      'permissions.deny[0]: `CreateSubSession` is a 0.28 tool name; use `create_sub_session` instead.',
      'permissions.deny[1]: `CreateSubSessionTool` is a 0.28 tool name; use `create_sub_session` instead.',
    ]);
    expect(findLegacyToolNamesInSettings(undefined)).toEqual([]);
  });
});
