/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ACPToolCall } from '../../adapters/types.js';
import { getTranslator } from '../../i18n.js';
import {
  collapsedReadDescription,
  getCollapsedToolResult,
} from './toolFormatting.js';

const shell = {
  type: 'shell_result',
  version: 1,
  text: 'private',
  output: 'private',
  directory: '.',
  exitCode: 0,
  signal: null,
  pid: null,
  error: null,
  outcome: 'completed',
  notices: [],
  truncated: false,
  outputFiles: [],
};
const diffStat = {
  model_added_lines: 3,
  model_removed_lines: 0,
  user_added_lines: 0,
  user_removed_lines: 0,
};
function summary(
  toolName: string,
  overrides: Partial<ACPToolCall>,
  description = 'action',
) {
  return getCollapsedToolResult(
    { callId: 'id', status: 'completed', toolName, ...overrides },
    description,
    getTranslator('en'),
  );
}

describe('collapsed single-tool evidence', () => {
  it('moves only a matching machine suffix out of the shrinking path', () => {
    const tool: ACPToolCall = {
      callId: 'read',
      toolName: 'read_file',
      status: 'completed',
      args: { file_path: 'probe.txt', offset: 10, limit: 4 },
    };
    const title = 'probe.txt (lines 11-14)';
    const path = collapsedReadDescription(tool, title);
    expect(path).toBe('probe.txt');
    expect(summary('read_file', tool, path)).toBe('L11–14');
    expect(
      collapsedReadDescription({ ...tool, titleIsMachine: false }, title),
    ).toBe(title);
    const literal = { ...tool, args: { ...tool.args, file_path: title } };
    expect(collapsedReadDescription(literal, title)).toBe(title);
    const other = 'probe.txt (lines 11-15)';
    expect(collapsedReadDescription(tool, other)).toBe(other);
  });
  it('shows the requested range once, without estimating from output', () => {
    const args = { offset: 0, limit: 10 };
    expect(summary('read_file', { args })).toBe('L1–10');
    expect(summary('read_file', { args: { limit: 5 } })).toBe('L1–5');
    expect(summary('read_file', { args }, 'a.ts (lines 1-10)')).toBe('');
    expect(summary('read', { args: { range: [4, 7] } })).toBe('L4–7');
    for (const args of [
      { offset: -1, limit: 3 },
      { offset: 1, limit: 0 },
      { range: [4, 3] },
      { range: [0, 1] },
      { range: [1, 2], pages: '1' },
      {},
    ]) {
      expect(summary('read_file', { args, rawOutput: 'private\ntext' })).toBe(
        '',
      );
    }
  });
  it('accepts only canonical Grep results and retains truncation', () => {
    expect(summary('grep_search', { rawOutput: 'Found 1 match' })).toBe(
      '1 match',
    );
    expect(summary('grep', { rawOutput: 'Found 2 matches (truncated)' })).toBe(
      '2 matches…',
    );
    for (const rawOutput of [
      'Found 2 matches (incomplete)',
      'Found 2 matches (truncated, incomplete)',
    ]) {
      expect(summary('grep', { rawOutput })).toBe('2 matches…');
    }
    expect(summary('grep', { rawOutput: 'Search incomplete' })).toBe('');
    expect(summary('search', { rawOutput: 'No matches found' })).toBe(
      '0 matches',
    );
    for (const rawOutput of [
      'Found 2 matches\nprivate',
      'Found 999999999999999999 matches',
      { stdout: 'Found 3 matches' },
      'a\nb',
    ])
      expect(summary('grep', { rawOutput })).toBe('');
    expect(summary('glob', { rawOutput: 'a\nb' })).toBe('');
  });
  it('rejects incomplete, invalid or user-revised model stats', () => {
    expect(summary('edit', { rawOutput: { diffStat } })).toBe('+3 −0');
    expect(summary('writefile', { rawOutput: { diffStat } })).toBe('+3 −0');
    for (const override of [
      { model_added_lines: -1 },
      { model_removed_lines: undefined },
      { user_added_lines: 1 },
      { user_removed_lines: 2 },
    ])
      expect(
        summary('write_file', {
          rawOutput: { diffStat: { ...diffStat, ...override } },
        }),
      ).toBe('');
    expect(
      summary('edit', {
        args: { old_string: 'private', new_string: 'secret' },
      }),
    ).toBe('');
  });
  it('does not promote a failed, running or cancelled call to success', () => {
    for (const state of [
      { status: 'failed' },
      { status: 'in_progress' },
      { wasCancelled: true },
    ] as const) {
      expect(summary('grep', { rawOutput: 'Found 1 match', ...state })).toBe(
        '',
      );
      expect(summary('edit', { rawOutput: { diffStat }, ...state })).toBe('');
      expect(summary('shell', { rawOutput: shell, ...state })).toBe('');
    }
  });
  it('only shows verified foreground exit codes', () => {
    expect(summary('run_shell_command', { rawOutput: shell })).toBe('exit 0');
    expect(
      summary('bash', {
        status: 'failed',
        rawOutput: { ...shell, outcome: 'failed', exitCode: 7 },
      }),
    ).toBe('exit 7');
    for (const rawOutput of [
      'Exit Code: 0',
      { exitCode: 0 },
      { ...shell, exitCode: null },
      { ...shell, outcome: 'failed' },
      { ...shell, outcome: 'cancelled', exitCode: 1 },
      { ...shell, outcome: 'timed_out' },
      { ...shell, signal: 9 },
      { ...shell, error: 'private' },
    ])
      expect(summary('shell', { rawOutput })).toBe('');
    expect(
      summary('shell', { rawOutput: shell, args: { is_background: true } }),
    ).toBe('');
    expect(
      summary('shell', { rawOutput: shell, executionMode: 'background' }),
    ).toBe('');
    expect(
      summary('shell', { rawOutput: shell, backgroundResultPending: true }),
    ).toBe('');
    expect(summary('unknown', { rawOutput: shell })).toBe('');
  });
});
