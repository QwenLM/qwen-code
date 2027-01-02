/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { translateLegacyArgv } from './legacy-argv.js';

function translated(...argv: string[]): string[] {
  const result = translateLegacyArgv(argv);
  if ('error' in result) throw new Error(result.error);
  return result.argv;
}

function rejected(...argv: string[]): string {
  const result = translateLegacyArgv(argv);
  if (!('error' in result)) throw new Error(`accepted: ${result.argv}`);
  return result.error;
}

describe('translateLegacyArgv', () => {
  it('leaves current argv untouched', () => {
    const argv = [
      '--yolo',
      '-m',
      'm1',
      '-p',
      'say hi',
      '--output-format',
      'json',
    ];
    expect(translated(...argv)).toEqual(argv);
  });

  it('turns -y into --yolo wherever it appears', () => {
    expect(translated('-y', '-p', 'go')).toEqual(['--yolo', '-p', 'go']);
    expect(translated('-p', 'go', '-y')).toEqual(['-p', 'go', '--yolo']);
  });

  it.each([
    ['default', 'default'],
    ['plan', 'plan'],
    ['auto-edit', 'accept_edits'],
    ['auto', 'auto'],
    ['yolo', 'bypass_permissions'],
  ])('maps --approval-mode %s to --permission-mode %s', (legacy, mode) => {
    expect(translated('--approval-mode', legacy, '-p', 'go')).toEqual([
      `--permission-mode=${mode}`,
      '-p',
      'go',
    ]);
    expect(translated(`--approval-mode=${legacy}`)).toEqual([
      `--permission-mode=${mode}`,
    ]);
  });

  it('rejects approval modes 0.28 did not have', () => {
    expect(rejected('--approval-mode', 'dont_ask')).toMatch(
      /Argument: approval-mode, Given: "dont_ask"/,
    );
    expect(rejected('--approval-mode')).toMatch(/argument missing/);
  });

  it.each(['CI', 'VSCode', 'ACP', 'desktop', 'daemon', 'managed'])(
    'drops --channel %s',
    (channel) => {
      expect(translated(`--channel=${channel}`, '-p', 'go')).toEqual([
        '-p',
        'go',
      ]);
      expect(translated('--channel', channel, '-p', 'go')).toEqual([
        '-p',
        'go',
      ]);
    },
  );

  it('rejects the 0.x SDK channel and unknown channels', () => {
    expect(rejected('--channel=SDK')).toMatch(/SDK[\s\S]*0\.x release/);
    expect(rejected('--channel', 'SDK')).toMatch(/SDK/);
    expect(rejected('--channel=web')).toMatch(/Argument: channel/);
  });

  it('drops OpenAI auth types and rejects the rest', () => {
    expect(translated('--auth-type', 'openai', '-p', 'go')).toEqual([
      '-p',
      'go',
    ]);
    expect(translated('--auth-type=openai-responses')).toEqual([]);
    expect(rejected('--auth-type', 'qwen-oauth')).toMatch(
      /--auth-type qwen-oauth is not supported/,
    );
    expect(rejected('--auth-type', 'nope')).toMatch(/Argument: auth-type/);
  });

  it('adds one --add-dir per --include-directories directory', () => {
    expect(
      translated('--include-directories', '/a,/b', '/c', '-p', 'go'),
    ).toEqual(['--add-dir=/a', '--add-dir=/b', '--add-dir=/c', '-p', 'go']);
    expect(translated('--include-directories=/a')).toEqual(['--add-dir=/a']);
  });

  it('maps --max-session-turns onto --max-turns', () => {
    expect(translated('--max-session-turns=3')).toEqual(['--max-turns=3']);
    expect(translated('--max-session-turns', '-1', '-p', 'go')).toEqual([
      '--max-turns=0',
      '-p',
      'go',
    ]);
    expect(rejected('--max-session-turns', '0')).toMatch(
      /--max-session-turns 0 is not supported/,
    );
    expect(rejected('--max-session-turns', '2.5')).toMatch(
      /--max-session-turns must be an integer/,
    );
  });

  it.each([
    '--approval-mode',
    '--channel',
    '--auth-type',
    '--include-directories',
    '--max-session-turns',
    '--exclude-tools',
    '--core-tools',
  ])('does not take a following flag as the value of %s', (flag) => {
    expect(rejected(flag, '-p', 'go')).toMatch(/argument missing/);
  });

  it('renames the tool filters one rule per flag', () => {
    expect(translated('--exclude-tools', 'WebFetch,Agent', '-p', 'go')).toEqual(
      ['--disallowed-tools=WebFetch', '--disallowed-tools=Agent', '-p', 'go'],
    );
    expect(translated('--core-tools', 'Read', '-p', 'go')).toEqual([
      '--tools=Read',
      '-p',
      'go',
    ]);
    expect(translated('--exclude-tools', 'Bash(git push), Agent')).toEqual([
      '--disallowed-tools=Bash(git push)',
      '--disallowed-tools=Agent',
    ]);
    expect(translated('--core-tools', '', '-p', 'go')).toEqual([
      '--tools=',
      '-p',
      'go',
    ]);
  });

  it('takes every value up to the next flag, like 0.28 arrays', () => {
    expect(
      translated('--exclude-tools', 'Agent', 'WebFetch,Glob', '-p', 'go'),
    ).toEqual([
      '--disallowed-tools=Agent',
      '--disallowed-tools=WebFetch',
      '--disallowed-tools=Glob',
      '-p',
      'go',
    ]);
    expect(
      rejected('--exclude-tools', 'Read', 'run_shell_command', '-p', 'go'),
    ).toMatch(/`run_shell_command`.*`Bash`/);
  });

  it('expands the 0.28 Edit, Read and Bash categories in --exclude-tools', () => {
    expect(translated('--exclude-tools', 'Edit,Read', 'Bash')).toEqual([
      '--disallowed-tools=Edit',
      '--disallowed-tools=Write',
      '--disallowed-tools=NotebookEdit',
      '--disallowed-tools=Read',
      '--disallowed-tools=Grep',
      '--disallowed-tools=Glob',
      '--disallowed-tools=Bash',
      '--disallowed-tools=Monitor',
    ]);
    expect(translated('--exclude-tools', 'Edit(src/**)')).toEqual([
      '--disallowed-tools=Edit(src/**)',
    ]);
    expect(translated('--core-tools', 'Edit')).toEqual(['--tools=Edit']);
    expect(translated('--disallowed-tools', 'Edit')).toEqual([
      '--disallowed-tools',
      'Edit',
    ]);
  });

  it('splits the comma lists 0.28 accepted into one flag per value', () => {
    expect(
      translated('--allowed-tools', 'Read,Bash(git add a,b)', '-p', 'go'),
    ).toEqual([
      '--allowed-tools=Read',
      '--allowed-tools=Bash(git add a,b)',
      '-p',
      'go',
    ]);
    expect(translated('--allowed-mcp-server-names=github, jira')).toEqual([
      '--allowed-mcp-server-names=github',
      '--allowed-mcp-server-names=jira',
    ]);
    expect(translated('--add-dir', '/a,/b', 'fix it')).toEqual([
      '--add-dir=/a',
      '--add-dir=/b',
      'fix it',
    ]);
    expect(translated('--allowed-mcp-server-names', '')).toEqual([
      '--allowed-mcp-server-names=',
    ]);
    expect(
      rejected('--allowed-tools', 'Read,run_shell_command', '-p', 'go'),
    ).toMatch(/`run_shell_command`.*`Bash`/);
  });

  it('rejects -s instead of letting it join the prompt', () => {
    expect(rejected('-s', '-p', 'go')).toBe("error: unknown option '-s'");
  });

  it.each([
    ['--exclude-tools', 'run_shell_command', /`run_shell_command`.*`Bash`/],
    ['--core-tools', 'Read,read_file', /`read_file`.*`Read`/],
    ['--allowed-tools', 'run_shell_command(git status)', /`Bash`/],
    ['--disallowed-tools', 'Shell', /`Shell`.*`Bash`/],
    ['--tools', 'list_directory', /`list_directory`.*not supported/],
    ['--exclude-tools', 'get_goal', /`get_goal`.*`GetGoal`/],
    ['--exclude-tools', 'exec', /`exec`.*`CodeMode`/],
    ['--core-tools', 'LoopWakeup', /`LoopWakeup`.*`ScheduleWakeup`/],
    ['--exclude-tools', 'omni_ocr_image', /`omni_ocr_image`.*not supported/],
    ['--exclude-tools', 'ShellTool', /`ShellTool`.*`Bash`/],
    ['--allowed-tools', 'ReadFileTool', /`ReadFileTool`.*`Read`/],
    ['--tools', 'GrepTool', /`GrepTool`.*`Grep`/],
  ])('rejects the 0.28 tool name in %s %s', (flag, value, pattern) => {
    expect(rejected(flag, value, '-p', 'go')).toMatch(pattern);
    expect(rejected(`${flag}=${value}`, '-p', 'go')).toMatch(pattern);
  });

  it('checks every value the variadic --tools takes', () => {
    expect(rejected('--tools', 'Read', 'write_file', '-p', 'go')).toMatch(
      /`write_file`/,
    );
    expect(translated('--tools', 'Read', 'Bash', '-p', 'go')).toEqual([
      '--tools',
      'Read',
      'Bash',
      '-p',
      'go',
    ]);
  });

  it('normalizes specifier-qualified entries in --core-tools and --tools to base tool names (#23692)', () => {
    expect(
      translated(
        '--core-tools',
        'Write,Bash(gh issue view),Bash(gh label list)',
        '-p',
        'go',
      ),
    ).toEqual(['--tools=Write', '--tools=Bash', '-p', 'go']);
    expect(
      translated(
        '--tools',
        'Write',
        'Bash(gh issue view)',
        'Bash(gh label list)',
        '-p',
        'go',
      ),
    ).toEqual(['--tools=Write', '--tools=Bash', '-p', 'go']);
    expect(translated('--tools=Write,Bash(git:*,npm:*)', '-p', 'go')).toEqual([
      '--tools=Write',
      '--tools=Bash',
      '-p',
      'go',
    ]);
    expect(
      rejected('--tools', 'run_shell_command(gh issue view)', '-p', 'go'),
    ).toMatch(/`run_shell_command`.*`Bash`/);
  });

  it('passes --tools with a flag-shaped value to the kernel unchanged', () => {
    expect(translated('--tools', '-p', 'go')).toEqual(['--tools', '-p', 'go']);
  });

  it('does not read option values as flags', () => {
    const argv = ['--prompt', '-y', '--system-prompt', '-s', '-m', '-y'];
    expect(translated(...argv)).toEqual(argv);
  });

  it('stops at --', () => {
    expect(translated('-y', '--', '-s', '-y')).toEqual([
      '--yolo',
      '--',
      '-s',
      '-y',
    ]);
  });

  it('leaves subcommand arguments alone', () => {
    const add = ['mcp', 'add', '-s', 'user', '--exclude-tools', 'x', 'srv'];
    expect(translated('-y', ...add)).toEqual(['--yolo', ...add]);
    expect(translated('-p', 'mcp', '-y')).toEqual(['-p', 'mcp', '--yolo']);
  });

  it.each(['plugin', 'skill', 'agent', 'hook', 'daemon'])(
    'leaves the %s subcommand arguments alone',
    (alias) => {
      const argv = [alias, 'install', 'foo', '-s', 'project'];
      expect(translated(...argv)).toEqual(argv);
    },
  );

  it('does not read an option value as a headless flag', () => {
    const add = ['mcp', 'add', '-s', 'user', 'demo'];
    expect(translated('--system-prompt', '-p', ...add)).toEqual([
      '--system-prompt',
      '-p',
      ...add,
    ]);
    expect(translated('--system-prompt=-p', ...add)).toEqual([
      '--system-prompt=-p',
      ...add,
    ]);
    expect(rejected('-f', 'stream-json', 'mcp', '-s')).toBe(
      "error: unknown option '-s'",
    );
  });

  it('only treats the first operand as a subcommand', () => {
    expect(translated('fix', 'the', 'mcp', '-y')).toEqual([
      'fix',
      'the',
      'mcp',
      '--yolo',
    ]);
  });

  it('reports the last -m / --model value', () => {
    const model = (...argv: string[]) => {
      const result = translateLegacyArgv(argv);
      if ('error' in result) throw new Error(result.error);
      return result.model;
    };
    expect(model('-m', 'a', '-p', 'hi')).toBe('a');
    expect(model('--model', 'a', '-p', 'hi')).toBe('a');
    expect(model('--model=a', '-p', 'hi')).toBe('a');
    expect(model('-m', 'a', '--model=b', '-m', 'c', '-p', 'hi')).toBe('c');
    expect(model('-p', 'hi')).toBeUndefined();
    // A value of another option, the prompt, and anything after -- are not -m.
    expect(model('--system-prompt', '-m', '-p', 'hi')).toBeUndefined();
    expect(model('-p', 'use -m x')).toBeUndefined();
    expect(model('-p', 'hi', '--', '-m', 'x')).toBeUndefined();
    expect(model('mcp', 'add', '-m', 'x')).toBeUndefined();
  });

  it('reports whether the argv asks for a headless run', () => {
    const headless = (...argv: string[]) => {
      const result = translateLegacyArgv(argv);
      if ('error' in result) throw new Error(result.error);
      return result.headless;
    };
    expect(headless('-p', 'hi')).toBe(true);
    expect(headless('--prompt=hi')).toBe(true);
    expect(headless('--input-format', 'stream-json')).toBe(true);
    expect(headless('-m', 'x')).toBe(false);
    expect(headless('--system-prompt', '-p')).toBe(false);
  });

  it('reports whether the argv asks for ACP mode', () => {
    const acp = (...argv: string[]) => {
      const result = translateLegacyArgv(argv);
      if ('error' in result) throw new Error(result.error);
      return result.acp;
    };
    expect(acp('--acp')).toBe(true);
    expect(acp('--ACP')).toBe(false);
    expect(acp('--yolo', '--acp')).toBe(true);
    expect(acp('--acp', '--sdk')).toBe(false);
    expect(acp('-p', 'hi')).toBe(false);
    expect(acp('--system-prompt', '--acp')).toBe(false);
    expect(acp('--', '--acp')).toBe(false);
    expect(acp('mcp', 'add', '--acp')).toBe(false);
  });

  it('leaves options after intercepted 0.x local management subcommands untouched', () => {
    expect(translated('sessions', 'list', '-s')).toEqual([
      'sessions',
      'list',
      '-s',
    ]);
    expect(translated('extensions', 'list', '-y')).toEqual([
      'extensions',
      'list',
      '-y',
    ]);
    expect(translated('worker', 'status', '-s')).toEqual([
      'worker',
      'status',
      '-s',
    ]);
    expect(translated('review', 'parse-args', '-y')).toEqual([
      'review',
      'parse-args',
      '-y',
    ]);
  });
});
