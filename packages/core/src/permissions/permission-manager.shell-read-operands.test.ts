/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { PermissionManager } from './permission-manager.js';
import type { PermissionCheckContext } from './types.js';

vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  return {
    ...actual,
    getShellConfiguration: () => ({
      ...actual.getShellConfiguration(),
      shell: 'bash',
    }),
  };
});

function makePm(
  rules: { permissionsDeny?: string[]; permissionsAsk?: string[] } = {},
) {
  const pm = new PermissionManager({
    getPermissionsAllow: () => [],
    getPermissionsAsk: () => rules.permissionsAsk,
    getPermissionsDeny: () => rules.permissionsDeny,
    getProjectRoot: () => '/project',
    getCwd: () => '/project',
  });
  pm.initialize();
  return pm;
}

const sh = (command: string): PermissionCheckContext => ({
  toolName: 'run_shell_command',
  command,
});

describe('PermissionManager shell read operands', () => {
  it.each([
    ['git --no-pager diff --no-index notes.txt other.txt', 'deny'],
    ['git diff --no-index notes.txt other.txt --stat', 'deny'],
    ['git -c color.ui=false diff --no-index notes.txt other.txt', 'deny'],
    ['git -C sub diff --no-index no*.txt other.txt', 'ask'],
    ['rg -f notes.txt other.txt', 'deny'],
    ['rg --file=notes.txt other.txt', 'deny'],
    ['rg --ignore-file notes.txt pattern other.txt', 'deny'],
    ['rg -e -fnotes.txt other.txt', 'allow'],
    ['rg --replace -fnotes.txt pattern other.txt', 'allow'],
    ["bash -c 'cat < no*.txt'", 'ask'],
    ["zsh -c 'cat < no*.txt'", 'ask'],
    ['cat < no*.txt', 'ask'],
    ['cat <no*.txt', 'ask'],
    ["cat < 'no*.txt'", 'allow'],
    ['git diff --no-index notes.txt other.txt', 'deny'],
    ['git diff --stat --no-index -- notes.txt other.txt', 'deny'],
    ['git diff --no-index other.txt notes.txt', 'deny'],
    ['grep -f notes.txt other.txt', 'deny'],
    ['grep -ifnotes.txt other.txt', 'deny'],
    ['grep --file=notes.txt other.txt', 'deny'],
    ['grep --exclude-from notes.txt pattern other.txt', 'deny'],
    ['cat no*.txt', 'ask'],
    ['env cat no*.txt', 'ask'],
    ["bash -c 'cat no*.txt'", 'ask'],
    ['cat no?es.txt', 'ask'],
    ['cat [nm]otes.txt', 'ask'],
    ['cat "no"*.txt', 'ask'],
    ["cat 'no*.txt'", 'allow'],
    ['cat no\\*.txt', 'allow'],
    ['grep -e -fnotes.txt other.txt', 'allow'],
    ['grep --regexp notes.txt other.txt', 'allow'],
  ])(
    'checks file operands against Read rules: %s',
    async (command, decision) => {
      const rules = ['Read(./notes.txt)'];
      const deny = makePm({ permissionsDeny: rules });
      const ask = makePm({ permissionsAsk: rules });
      const ctx = sh(command);
      expect(await deny.evaluate(ctx)).toBe(decision);
      expect(await ask.evaluate(ctx)).toBe(
        decision === 'deny' ? 'ask' : decision,
      );
      expect(deny.hasRelevantRules(ctx)).toBe(decision !== 'allow');
      expect(ask.hasMatchingAskRule(ctx)).toBe(decision !== 'allow');
    },
  );

  it('does not escalate glob reads without a restrictive Read rule', async () => {
    expect(await makePm().evaluate(sh('cat no*.txt'))).toBe('allow');
  });
});
