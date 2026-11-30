/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { SHELL_SCRIPT, runQwen, type Observation } from './helpers/run-qwen.js';

// Usages this version drops must fail loudly: non-zero exit, a stderr
// message naming the usage, and no model request.
function expectRejected(r: Observation, stderrPattern: RegExp): void {
  expect(r.timedOut, 'timed out').toBe(false);
  expect(r.exitCode, 'exit code').not.toBe(0);
  expect(r.stderr, 'stderr').toMatch(stderrPattern);
  expect(r.model.requests, 'model requests').toHaveLength(0);
}

const initialize = `${JSON.stringify({
  type: 'control_request',
  request_id: '1',
  request: { subtype: 'initialize' },
})}\n${JSON.stringify({
  type: 'user',
  message: { role: 'user', content: 'say hi' },
})}\n`;

describe('0.x SDKs', () => {
  pending(
    '[H-CTL-initialize][H-ARG-channel] the old SDK launch signature names the SDK and the 0.28 fallback',
    [/to match \/SDK\//, /unknown option '--channel'/],
    async () => {
      const r = await runQwen({
        args: [
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--channel=SDK',
        ],
        stdin: initialize,
        model: [reply('hi')],
      });
      expectRejected(r, /SDK/);
      expect(r.stderr).toMatch(/0\.28/);
    },
  );

  pending(
    '[H-IN-sj-control] a control_request line in stream-json input is an error',
    [/exit code: expected \+0 not to be \+0/, /"subtype":"init"/],
    async () => {
      const r = await runQwen({
        args: [
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
        ],
        stdin: initialize,
        model: [reply('hi')],
      });
      expectRejected(r, /control_request/);
    },
  );
});

describe('removed flags', () => {
  pending(
    '[H-ARG-sandbox] -s is rejected instead of joining the prompt',
    [/exit code: expected \+0 not to be \+0/, /^hi$/m],
    async () => {
      const r = await runQwen({
        args: ['-s', '-p', 'say hi'],
        model: [reply('hi')],
      });
      expectRejected(r, /-s\b/);
    },
  );

  it.each([
    ['H-ARG-sandbox', ['--sandbox']],
    ['H-ARG-max-tool-calls', ['--max-tool-calls', '5']],
    ['H-ARG-json-schema', ['--json-schema', '{}']],
    ['H-ARG-input-file', ['--input-file', 'prompt.txt']],
    ['H-ARG-safe-mode', ['--safe-mode']],
    ['H-ARG-insecure', ['--insecure']],
  ])('[%s] %j is rejected', async (_id, flag) => {
    const r = await runQwen({
      args: [...flag, '-p', 'say hi'],
      model: [reply('hi')],
    });
    expectRejected(r, new RegExp(flag[0]!));
  });
});

// 0.28 tool names are not supported. Silently matching nothing would loosen
// deny lists and hooks, so naming one must be a startup error that points
// at the new name.
describe('0.28 tool names', () => {
  pending(
    '[H-ARG-exclude-tools][H-PERM-tool-filters] --exclude-tools run_shell_command is rejected',
    [/unknown option '--exclude-tools'/],
    async () => {
      const r = await runQwen({
        args: ['--exclude-tools', 'run_shell_command', '-p', 'say hi'],
        model: [reply('hi')],
      });
      expectRejected(r, /run_shell_command[\s\S]*Bash/);
    },
  );

  pending(
    '[H-ARG-allowed-tools][H-PERM-tool-filters] --allowed-tools run_shell_command is rejected',
    [/exit code: expected \+0 not to be \+0/, /^done$/m],
    async () => {
      const r = await runQwen({
        args: ['--allowed-tools', 'run_shell_command', '-p', 'go'],
        model: SHELL_SCRIPT,
      });
      expectRejected(r, /run_shell_command[\s\S]*Bash/);
    },
  );

  pending(
    '[H-PERM-settings-rules] a permissions.deny rule naming run_shell_command is rejected',
    [/exit code: expected \+0 not to be \+0/, /^done$/m],
    async () => {
      const r = await runQwen({
        args: ['--yolo', '-p', 'go'],
        settings: { permissions: { deny: ['run_shell_command'] } },
        model: SHELL_SCRIPT,
      });
      expectRejected(r, /run_shell_command[\s\S]*Bash/);
    },
  );

  pending(
    '[H-HOOK-PreToolUse] a PreToolUse matcher naming run_shell_command is rejected',
    [/exit code: expected \+0 not to be \+0/, /^done$/m],
    async () => {
      const r = await runQwen({
        args: ['--yolo', '-p', 'go'],
        settings: {
          hooks: {
            PreToolUse: [
              {
                matcher: 'run_shell_command',
                hooks: [{ type: 'command', command: 'exit 2' }],
              },
            ],
          },
        },
        model: SHELL_SCRIPT,
      });
      expectRejected(r, /run_shell_command[\s\S]*Bash/);
    },
  );
});
