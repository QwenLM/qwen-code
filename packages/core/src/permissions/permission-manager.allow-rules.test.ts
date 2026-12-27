/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { evaluatePermissionRules } from '../core/permission-helpers.js';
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

describe('PermissionManager.hasMatchingAllowRule', () => {
  const createPm = (rules: {
    allow?: string[];
    ask?: string[];
    deny?: string[];
  }) => {
    const pm = new PermissionManager({
      getPermissionsAllow: () => rules.allow,
      getPermissionsAsk: () => rules.ask,
      getPermissionsDeny: () => rules.deny,
      getProjectRoot: () => '/repo',
      getCwd: () => '/repo',
    });
    pm.initialize();
    return pm;
  };

  it('distinguishes explicit allow rules from default readonly shell allows', async () => {
    const denyOnlyPm = createPm({ deny: ['Bash(rm *)'] });
    const echoCtx: PermissionCheckContext = {
      toolName: 'run_shell_command',
      command: 'echo safe',
      cwd: '/repo',
    };
    expect(await denyOnlyPm.evaluate(echoCtx)).toBe('allow');
    expect(await denyOnlyPm.hasMatchingAllowRule(echoCtx)).toBe(false);

    const allowPm = createPm({ allow: ['Bash(chmod *)'] });
    const chmodCtx: PermissionCheckContext = {
      toolName: 'run_shell_command',
      command: 'chmod +x script.sh',
      cwd: '/repo',
    };
    expect(await allowPm.evaluate(chmodCtx)).toBe('allow');
    expect(await allowPm.hasMatchingAllowRule(chmodCtx)).toBe(true);
  });

  it.each([
    ['npm test && echo ok', 'allow', true],
    ['npm test && npm test', 'allow', true],
    ['npm run build && npm test', 'ask', false],
    ['echo confirm && npm test', 'ask', false],
    ['echo forbid && npm test', 'deny', false],
  ])(
    'retains explicit authorization only for an allowed compound command: %s',
    async (command, permission, explicitAllow) => {
      const pm = createPm({
        allow: ['Bash(npm test)'],
        ask: ['Bash(echo confirm)'],
        deny: ['Bash(echo forbid)'],
      });
      const decision = await evaluatePermissionRules(pm, 'ask', {
        toolName: 'run_shell_command',
        command,
        cwd: '/repo',
      });
      expect(decision.finalPermission).toBe(permission);
      expect(decision.pmExplicitAllow ?? false).toBe(explicitAllow);
    },
  );
});
