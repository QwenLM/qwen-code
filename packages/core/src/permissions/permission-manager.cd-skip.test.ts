/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  _resetParser,
  _setParserFailedForTesting,
} from '../utils/shellAstParser.js';
import { PermissionManager } from './permission-manager.js';

const cwd = path.resolve('/project').replaceAll(path.sep, '/');

function evaluate(
  command: string,
  options: {
    allow?: string[];
    ask?: string[];
    deny?: string[];
    rulesOnly?: boolean;
  } = {},
) {
  const pm = new PermissionManager({
    getCwd: () => cwd,
    getShellExecutionSandbox: () => options.rulesOnly,
    getPermissionsAllow: () => options.allow ?? ['Bash(safe-cmd *)'],
    getPermissionsAsk: () => options.ask,
    getPermissionsDeny: () => options.deny,
  });
  pm.initialize();
  return pm.evaluate({ toolName: 'run_shell_command', command });
}

describe('PermissionManager leading cd', () => {
  it.each([
    ['cd CWD && safe-cmd', 'allow'],
    ['cd "CWD" && safe-cmd', 'allow'],
    ['cd . && safe-cmd && pwd', 'allow'],
    ['cd . && safe-cmd; safe-cmd', 'allow'],
    ['cd . && echo a | safe-cmd', 'allow'],
    ['cd . && two-cmd', 'ask'],
    ['cd . && safe-cmd && two-cmd', 'ask'],
    ['cd . || safe-cmd', 'ask'],
    ['cd . | safe-cmd', 'ask'],
    ['cd . && cd /tmp && safe-cmd', 'ask'],
    ['cd . && cd /tmp && git status', 'ask'],
    ['cd /tmp && safe-cmd', 'ask'],
    ['cd sub && safe-cmd', 'ask'],
    ['cd .. && safe-cmd', 'ask'],
    ['cd $(two-cmd) && safe-cmd', 'ask'],
    ['cd . > out.txt && safe-cmd', 'ask'],
  ])('evaluates %s as %s', async (command, expected) => {
    expect(await evaluate(command.replace('CWD', cwd))).toBe(expected);
  });

  it.each(['deny', 'ask'] as const)(
    'keeps %s rules for cd',
    async (decision) => {
      expect(
        await evaluate('cd . && safe-cmd', {
          allow: ['Bash(safe-cmd *)'],
          [decision]: ['Bash(cd *)'],
        }),
      ).toBe(decision);
    },
  );

  it('skips a same-directory cd covered by an allow rule', async () => {
    expect(
      await evaluate('cd . && npm test && pwd', {
        allow: ['Bash(cd *)', 'Bash(npm test)'],
      }),
    ).toBe('allow');
  });

  it('asks about an unmatched cd during rule-only evaluation', async () => {
    expect(await evaluate('cd . && safe-cmd', { rulesOnly: true })).toBe('ask');
  });

  it('asks normally when the shell parser is unavailable', async () => {
    _setParserFailedForTesting();
    try {
      await expect(evaluate('cd . && safe-cmd')).resolves.toBe('ask');
    } finally {
      _resetParser();
    }
  });
});
