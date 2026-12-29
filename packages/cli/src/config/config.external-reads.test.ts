/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  LoadedSettings,
  type Settings,
} from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from './config.js';
import { parseArguments } from './parse-arguments.js';

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn().mockReturnValue({ isTrusted: true }),
  getTrustFileDecisionBelowIdeRoot: vi.fn().mockReturnValue(undefined),
}));

describe('loadCliConfig AUTO external read approval policy', () => {
  const originalArgv = process.argv;
  const originalStdinIsTTY = process.stdin.isTTY;
  const streamArgs = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    process.stdin.isTTY = false;
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.stdin.isTTY = originalStdinIsTTY;
  });

  it.each([
    { label: 'headless default AUTO', args: ['-p', 'read'], expected: true },
    {
      label: 'interactive default AUTO (-i)',
      args: ['-i', 'read'],
      expected: false,
    },
    { label: 'ACP default AUTO (non-TTY)', args: ['--acp'], expected: false },
    {
      label: 'stream-json default AUTO with a TTY',
      args: streamArgs,
      tty: true,
      expected: true,
    },
    {
      label: 'stream-json parent explicitly in default mode',
      args: [...streamArgs, '--approval-mode', 'default'],
      expected: true,
    },
    {
      label: 'stream-json parent explicitly in AUTO',
      args: [...streamArgs, '--approval-mode', 'auto'],
      expected: false,
    },
    {
      label: 'headless CLI --approval-mode auto',
      args: ['-p', 'read', '--approval-mode', 'auto'],
      expected: false,
    },
    {
      label: 'headless workspace-only AUTO',
      args: ['-p', 'read'],
      workspaceMode: ApprovalMode.AUTO,
      expected: true,
    },
    {
      label: 'headless user AUTO',
      args: ['-p', 'read'],
      userMode: ApprovalMode.AUTO,
      expected: false,
    },
    {
      label: 'headless user + workspace AUTO',
      args: ['-p', 'read'],
      userMode: ApprovalMode.AUTO,
      workspaceMode: ApprovalMode.AUTO,
      expected: false,
    },
  ])(
    'computes requireExternalReadApprovalInAuto=$expected for $label',
    async ({ args, userMode, workspaceMode, tty, expected }) => {
      process.stdin.isTTY = tty ?? false;
      const scope = (filePath: string, settings: Settings = {}) => ({
        path: filePath,
        settings,
        originalSettings: settings,
      });
      const loaded = new LoadedSettings(
        scope('/sys'),
        scope('/sys-defaults'),
        scope('/user', {
          permissions: { blockReadsOutsideWorkingDirectories: true },
          ...(userMode ? { tools: { approvalMode: userMode } } : {}),
        }),
        scope(
          '/ws',
          workspaceMode ? { tools: { approvalMode: workspaceMode } } : {},
        ),
        true,
        new Set(),
      );
      process.argv = ['node', 'script.js', ...args];
      const config = await loadCliConfig(
        loaded.merged,
        await parseArguments(),
        undefined,
        [],
      );
      expect(config.requireExternalReadApprovalInAuto).toBe(expected);
      expect(config.blockReadsOutsideWorkingDirectories).toBe(true);
    },
  );
});
