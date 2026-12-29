/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from './config.js';
import { parseArguments } from './parse-arguments.js';

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn().mockReturnValue({ isTrusted: true }),
  getTrustFileDecisionBelowIdeRoot: vi.fn().mockReturnValue(undefined),
}));

describe('loadCliConfig AUTO external read approval policy', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  it('keeps requireExternalReadApprovalInAuto when AUTO came only from workspace settings', async () => {
    const workspaceLoaded = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      { path: '/user', settings: {}, originalSettings: {} },
      {
        path: '/ws',
        settings: { tools: { approvalMode: ApprovalMode.AUTO } },
        originalSettings: { tools: { approvalMode: ApprovalMode.AUTO } },
      },
      true,
      new Set(),
    );
    const userLoaded = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      {
        path: '/user',
        settings: { tools: { approvalMode: ApprovalMode.AUTO } },
        originalSettings: { tools: { approvalMode: ApprovalMode.AUTO } },
      },
      { path: '/ws', settings: {}, originalSettings: {} },
      true,
      new Set(),
    );
    const userAndWorkspaceLoaded = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      {
        path: '/user',
        settings: { tools: { approvalMode: ApprovalMode.AUTO } },
        originalSettings: { tools: { approvalMode: ApprovalMode.AUTO } },
      },
      {
        path: '/ws',
        settings: { tools: { approvalMode: ApprovalMode.AUTO } },
        originalSettings: { tools: { approvalMode: ApprovalMode.AUTO } },
      },
      true,
      new Set(),
    );

    process.argv = ['node', 'script.js', '-p', 'read'];
    const argv = await parseArguments();
    const workspaceConfig = await loadCliConfig(
      workspaceLoaded.merged,
      argv,
      undefined,
      [],
    );
    const userConfig = await loadCliConfig(
      userLoaded.merged,
      argv,
      undefined,
      [],
    );
    const userAndWorkspaceConfig = await loadCliConfig(
      userAndWorkspaceLoaded.merged,
      argv,
      undefined,
      [],
    );
    expect(workspaceConfig.requireExternalReadApprovalInAuto).toBe(true);
    expect(userConfig.requireExternalReadApprovalInAuto).toBe(false);
    expect(userAndWorkspaceConfig.requireExternalReadApprovalInAuto).toBe(
      false,
    );
  });
});
