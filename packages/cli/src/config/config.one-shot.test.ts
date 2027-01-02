/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { isWorkspaceTrusted } from '@qwen-code/settings/config/trustedFolders.js';
import { loadCliConfig } from './config.js';
import { parseArguments } from './parse-arguments.js';

vi.mock(
  '@qwen-code/settings/config/trustedFolders.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/settings/config/trustedFolders.js')
    >()),
    isWorkspaceTrusted: vi.fn(),
  }),
);

describe('one-shot CLI configuration', () => {
  const originalArgv = process.argv;
  const originalIsTTY = process.stdin.isTTY;
  let root: string;
  let workspace: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qwen-one-shot-config-'));
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
    process.stdin.isTTY = false;
    vi.stubEnv('GEMINI_API_KEY', 'test-api-key');
    vi.mocked(isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.stdin.isTTY = originalIsTTY;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { tty: true, args: [], mode: ApprovalMode.AUTO },
    { args: ['-i', 'test'], mode: ApprovalMode.AUTO },
    { args: ['--acp'], mode: ApprovalMode.AUTO },
    { args: ['-p', 'test'], mode: ApprovalMode.DEFAULT },
    { tty: true, args: ['-p', 'test'], mode: ApprovalMode.DEFAULT },
    { tty: true, args: ['test'], mode: ApprovalMode.DEFAULT },
    { args: [], mode: ApprovalMode.DEFAULT },
    {
      args: ['-p', 'test', '--approval-mode', 'auto'],
      mode: ApprovalMode.AUTO,
    },
    {
      args: ['-p', 'test'],
      setting: ApprovalMode.AUTO,
      mode: ApprovalMode.AUTO,
    },
  ])(
    'should start in $mode with $args (terminal: $tty, setting: $setting)',
    async ({ tty = false, args, setting, mode }) => {
      process.stdin.isTTY = tty;
      process.argv = ['node', 'script.js', ...args];
      const argv = await parseArguments();
      const settings = setting ? { tools: { approvalMode: setting } } : {};
      const config = await loadCliConfig(settings, argv, workspace, []);
      expect(config.getApprovalMode()).toBe(mode);
    },
  );

  it.each([
    { where: 'an untrusted folder', isTrusted: false },
    { where: 'safe mode', args: ['--safe-mode'] },
    {
      where: 'safe mode with auto-edit',
      args: ['--safe-mode', '--approval-mode', 'auto-edit'],
    },
    { where: 'the execution sandbox', sandbox: true },
    {
      where: 'the execution sandbox with auto',
      args: ['--approval-mode', 'auto'],
      sandbox: true,
    },
  ])(
    'should exclude Shell and Monitor from a one-shot run in $where unless a rule names them',
    async ({ isTrusted = true, args = [], sandbox }) => {
      vi.mocked(isWorkspaceTrusted).mockReturnValue({
        isTrusted,
        source: 'file',
      });
      const shellExecutionSandbox = sandbox
        ? {
            workspace,
            installation: join(root, 'installation'),
            state: join(root, 'state'),
            filesystem: 'workspace-write' as const,
            network: 'closed' as const,
          }
        : undefined;
      if (shellExecutionSandbox) {
        mkdirSync(shellExecutionSandbox.installation);
        mkdirSync(shellExecutionSandbox.state);
      }
      const deny = async (...rule: string[]) => {
        process.argv = ['node', 'script.js', '-p', 'test', ...args, ...rule];
        const config = await loadCliConfig(
          {},
          await parseArguments(),
          workspace,
          [],
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          { shellExecutionSandbox },
        );
        return config.getPermissionsDeny();
      };
      expect(await deny()).toEqual([ToolNames.SHELL, ToolNames.MONITOR]);
      expect(await deny('--allowed-tools', 'Shell(npm test)')).toEqual([
        ToolNames.MONITOR,
      ]);
      expect(await deny('--allowed-tools', 'Monitor(npm test)')).toEqual([
        ToolNames.SHELL,
      ]);
    },
  );
});
