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
    expect(rejected('--channel=SDK')).toMatch(/SDK[\s\S]*0\.28/);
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

  it('renames --include-directories and --max-session-turns', () => {
    expect(translated('--include-directories', '/a,/b')).toEqual([
      '--add-dir=/a,/b',
    ]);
    expect(translated('--max-session-turns=3')).toEqual(['--max-turns=3']);
  });

  it('renames the tool filters one rule per flag', () => {
    expect(translated('--exclude-tools', 'Bash,Read', 'go')).toEqual([
      '--disallowed-tools=Bash',
      '--disallowed-tools=Read',
      'go',
    ]);
    expect(translated('--core-tools', 'Read', 'go')).toEqual([
      '--tools=Read',
      'go',
    ]);
    expect(translated('--exclude-tools', 'Bash(git push), Read')).toEqual([
      '--disallowed-tools=Bash(git push)',
      '--disallowed-tools=Read',
    ]);
    expect(translated('--core-tools', '', 'go')).toEqual(['--tools=', 'go']);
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

  it('only treats the first operand as a subcommand', () => {
    expect(translated('fix', 'the', 'mcp', '-y')).toEqual([
      'fix',
      'the',
      'mcp',
      '--yolo',
    ]);
  });
});
