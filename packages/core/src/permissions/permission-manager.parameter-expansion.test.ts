/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { PermissionManager } from './permission-manager.js';
import type { PermissionManagerConfig } from './permission-manager.js';
import type { PermissionCheckContext } from './types.js';

type PmOpts = Partial<{
  permissionsAllow: string[];
  permissionsAsk: string[];
  permissionsDeny: string[];
  projectRoot: string;
  cwd: string;
  approvalMode: string;
}>;

function makeConfig(opts: PmOpts = {}): PermissionManagerConfig {
  return {
    getPermissionsAllow: () => opts.permissionsAllow,
    getPermissionsAsk: () => opts.permissionsAsk,
    getPermissionsDeny: () => opts.permissionsDeny,
    getProjectRoot: () => opts.projectRoot ?? '/project',
    getCwd: () => opts.cwd ?? '/project',
    getApprovalMode: () => opts.approvalMode ?? 'default',
  };
}

function makePm(opts?: PmOpts): PermissionManager {
  const manager = new PermissionManager(makeConfig(opts));
  manager.initialize();
  return manager;
}

const sh = (command: string): PermissionCheckContext => ({
  toolName: 'run_shell_command',
  command,
});

describe('PermissionManager — parameter expansions and scoped aliases (#19760)', () => {
  it('retains deny coverage when an unset expansion prefixes, concatenates, or separates command tokens', async () => {
    const pmDenyGitPush = makePm({
      permissionsAllow: ['Bash(git:*)'],
      permissionsDeny: ['Bash(git push:*)'],
    });
    expect(
      await pmDenyGitPush.evaluate(sh('git ${X}push --force origin main')),
    ).toBe('deny');
    expect(
      await pmDenyGitPush.evaluate(sh('git ${X} push --force origin main')),
    ).toBe('deny');

    const pmDenyRm = makePm({
      permissionsDeny: ['Bash(rm -rf *)'],
    });
    expect(await pmDenyRm.evaluate(sh('${IFS}rm -rf /'))).toBe('deny');
  });

  it('allows scoped Bash rules with ${VAR:-default} expansions without allowing other subcommands', async () => {
    const pm = makePm({
      permissionsAllow: ['Bash(${QWEN_CODE_CLI:-qwen} review:*)'],
    });
    expect(
      await pm.evaluate(
        sh('"${QWEN_CODE_CLI:-qwen}" review capture-local --effort high'),
      ),
    ).toBe('allow');
    expect(
      await pm.evaluate(sh('"${QWEN_CODE_CLI:-qwen}" autofix-pr push 7')),
    ).not.toBe('allow');

    const quotedPm = makePm({
      permissionsAllow: ['Bash("${QWEN_CODE_CLI:-qwen}" review:*)'],
    });
    expect(
      await quotedPm.evaluate(
        sh('"${QWEN_CODE_CLI:-qwen}" review capture-local --effort high'),
      ),
    ).toBe('allow');
    expect(
      await quotedPm.evaluate(sh('"${QWEN_CODE_CLI:-qwen}" status')),
    ).not.toBe('allow');
  });

  it('allows only matching commands for scoped Bash alias rules', async () => {
    const pm = makePm({
      permissionsAllow: ['Bash(qwen review:*)'],
    });
    expect(await pm.evaluate(sh('qwen review capture-local'))).toBe('allow');
    expect(await pm.evaluate(sh('rm -rf build'))).not.toBe('allow');
    // The `/review` skill's mandated spelling needs `Bash(${QWEN_CODE_CLI:-qwen} review:*)`.
    expect(
      await pm.evaluate(sh('"${QWEN_CODE_CLI:-qwen}" review capture-local')),
    ).not.toBe('allow');
  });

  it('does not let allow rules collapse leading unresolved expansions', async () => {
    const pm = makePm({
      permissionsAllow: ['Bash(git status:*)'],
    });
    expect(await pm.evaluate(sh('"${SHELL}" git status'))).not.toBe('allow');
  });

  it('allows only matching paths for scoped Write alias rules', async () => {
    const pm = makePm({
      permissionsAllow: ['Write(./src/**)'],
    });
    expect(
      await pm.evaluate({
        toolName: 'write_file',
        filePath: '/project/src/a.ts',
      }),
    ).toBe('allow');
    expect(
      await pm.evaluate({
        toolName: 'write_file',
        filePath: '/project/other/a.ts',
      }),
    ).not.toBe('allow');
  });
});
