/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { PermissionManager } from './permission-manager.js';
import type { PermissionCheckContext } from './types.js';

function monitorManager(
  allow: string[],
  ask: string[] = [],
  deny: string[] = [],
) {
  const manager = new PermissionManager({
    getPermissionsAllow: () => allow,
    getPermissionsAsk: () => ask,
    getPermissionsDeny: () => deny,
  });
  manager.initialize();
  return manager;
}

describe('Monitor wrapper rule matching', () => {
  it.each([
    ["pwsh -Command 'Get-Location'", 'Monitor(Get-Location)'],
    ['cmd /c "cd"', 'Monitor(cd)'],
  ])('keeps Bash continuation matching after %s', async (script, innerRule) => {
    const ctx: PermissionCheckContext = {
      toolName: 'monitor',
      shellType: 'bash',
      command: script + ' && pwd \\\n  -P',
    };
    const outerRule = 'Monitor(pwd -P)';
    const manager = monitorManager([innerRule, outerRule]);
    expect(await manager.evaluate(ctx)).toBe('allow');
    expect(await manager.hasMatchingAllowRule(ctx)).toBe(true);

    const asking = monitorManager([innerRule], [outerRule]);
    expect(asking.hasMatchingAskRule(ctx)).toBe(true);
    expect(await asking.evaluate(ctx)).toBe('ask');

    const denying = monitorManager([innerRule], [], [outerRule]);
    expect(denying.hasRelevantRules(ctx)).toBe(true);
    expect(denying.findMatchingDenyRule(ctx)).toBe(outerRule);
    expect(await denying.evaluate(ctx)).toBe('deny');
  });

  it.each([
    'pwsh -Command "Get-Loca\\\ntion"',
    'pwsh -Command Get-Loca\\\ntion',
    'pwsh -Command Get-Item \\\n  README.md',
    'pwsh -Command "Get-Item \\\n  README.md"',
  ])(
    'keeps continuations consumed by the Bash launcher in %j',
    async (command) => {
      const rule = command.includes('Get-Item')
        ? 'Monitor(Get-Item README.md)'
        : 'Monitor(Get-Location)';
      const ctx: PermissionCheckContext = {
        toolName: 'monitor',
        shellType: 'bash',
        command,
      };
      const manager = monitorManager([rule]);
      expect(await manager.evaluate(ctx)).toBe('allow');
      expect(await manager.evaluate({ ...ctx, shellType: null })).toBe('ask');
    },
  );

  it.each(['cost $ 5', 'cost $', 'cost $.'])(
    'keeps a literal dollar in a static PowerShell argument: %s',
    async (message) => {
      const rule = 'Monitor(Write-Output)';
      const ctx: PermissionCheckContext = {
        toolName: 'monitor',
        shellType: 'bash',
        command: 'pwsh -Command "Write-Out\\\nput \'' + message + '\'"',
      };
      expect(await monitorManager([rule]).evaluate(ctx)).toBe('allow');
      expect(await monitorManager([], [], [rule]).evaluate(ctx)).toBe('deny');
    },
  );
});
