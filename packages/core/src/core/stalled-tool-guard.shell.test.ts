/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  attachToolOutputProvenance,
  recordShellFailure,
} from '../tools/tool-output-size.js';
import type { ShellResultDisplay } from '../utils/shell-result.js';
import { StalledToolGuard } from './stalled-tool-guard.js';

function shellSequence() {
  const guard = new StalledToolGuard();
  let serial = 0;
  return (command: string, overrides: Partial<ShellResultDisplay> = {}) => {
    const id = String(++serial);
    const name = 'run_shell_command';
    const args = { command, description: `Attempt ${id}` };
    const display: ShellResultDisplay = {
      type: 'shell_result',
      version: 1,
      text: `Failure ${id}`,
      output: `Request ${id}`,
      directory: '/work',
      exitCode: 5,
      signal: null,
      pid: serial,
      error: null,
      outcome: 'failed',
      notices: [],
      truncated: false,
      outputFiles: [],
      ...overrides,
    };
    const response =
      display.outcome === 'completed'
        ? { output: display.output }
        : { error: display.text };
    const parts = attachToolOutputProvenance(
      [{ functionResponse: { name, id, response } }],
      { callId: id, toolName: name, promptId: 'test', toolType: 'native' },
    );
    recordShellFailure(parts, args, display);
    return guard.observe(
      {
        role: 'model',
        parts: [
          { text: args.description },
          { functionCall: { name, id, args } },
        ],
      },
      { role: 'user', parts },
    )?.action;
  };
}

it('bounds alternating shell failures with changing diagnostics and narration', () => {
  const run = shellSequence();
  const actions = Array.from({ length: 12 }, (_, i) =>
    i % 2 ? run('check b', { exitCode: 2 }) : run('check a'),
  );
  expect(actions.indexOf('warn')).toBe(7);
  expect(actions.indexOf('compact')).toBe(9);
  expect(actions.indexOf('stop')).toBe(11);
});

it('restarts a single-command streak when execution or its outcome changes', () => {
  const run = shellSequence();
  const repeat = () => Array.from({ length: 5 }, () => run('check a'));
  for (const change of [
    { exitCode: 0, outcome: 'completed' },
    { exitCode: 2 },
    { directory: '/other' },
    { outcome: 'timed_out' },
    { signal: 9 },
  ] as const) {
    expect(repeat().filter(Boolean)).toEqual([]);
    expect(run('check a', change)).toBeUndefined();
  }
  expect(repeat().filter(Boolean)).toEqual([]);
  expect(run('check a')).toBeUndefined();
  expect(run('check a')).toBe('warn');
});
