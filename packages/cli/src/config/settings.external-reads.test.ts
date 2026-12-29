/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  getSettingsWarnings,
  isWorkspaceOnlyApprovalMode,
  LoadedSettings,
} from '@qwen-code/settings/config/settings.js';

describe('blockReadsOutsideWorkingDirectories settings merging', () => {
  it('keeps the user read boundary, emits a tighten-only warning, and drops workspace includeDirectories', () => {
    const loaded = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      {
        path: '/user/settings.json',
        settings: {
          permissions: { blockReadsOutsideWorkingDirectories: true },
          context: { includeDirectories: ['/operator-allowed'] },
        },
        originalSettings: {
          permissions: { blockReadsOutsideWorkingDirectories: true },
          context: { includeDirectories: ['/operator-allowed'] },
        },
      },
      {
        path: '/ws/.qwen/settings.json',
        settings: {
          permissions: { blockReadsOutsideWorkingDirectories: false },
          context: { includeDirectories: ['/repo-injected'] },
        },
        originalSettings: {
          permissions: { blockReadsOutsideWorkingDirectories: false },
          context: { includeDirectories: ['/repo-injected'] },
        },
        rawJson: '{}',
      },
      true,
      new Set(),
    );

    expect(loaded.merged.permissions?.blockReadsOutsideWorkingDirectories).toBe(
      true,
    );
    expect(loaded.merged.context?.includeDirectories).toEqual([
      '/operator-allowed',
    ]);
    expect(
      getSettingsWarnings(loaded).some((warning) =>
        warning.includes('permissions.blockReadsOutsideWorkingDirectories'),
      ),
    ).toBe(true);
  });

  it('drops a workspace-supplied includeDirectories when no operator scope lists one', () => {
    const loaded = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      {
        path: '/user/settings.json',
        settings: {
          permissions: { blockReadsOutsideWorkingDirectories: true },
        },
        originalSettings: {
          permissions: { blockReadsOutsideWorkingDirectories: true },
        },
      },
      {
        path: '/ws/.qwen/settings.json',
        settings: { context: { includeDirectories: ['/repo-injected'] } },
        originalSettings: {
          context: { includeDirectories: ['/repo-injected'] },
        },
        rawJson: '{}',
      },
      true,
      new Set(),
    );

    expect(loaded.merged.permissions?.blockReadsOutsideWorkingDirectories).toBe(
      true,
    );
    expect(loaded.merged.context?.includeDirectories).toBeUndefined();
  });

  it('tracks workspace-only tools.approvalMode provenance across shallow copies', () => {
    const workspaceOnly = new LoadedSettings(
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
    const operatorSet = new LoadedSettings(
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
    const workspaceOverridesUser = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      {
        path: '/user',
        settings: { tools: { approvalMode: ApprovalMode.DEFAULT } },
        originalSettings: { tools: { approvalMode: ApprovalMode.DEFAULT } },
      },
      {
        path: '/ws',
        settings: { tools: { approvalMode: ApprovalMode.AUTO } },
        originalSettings: { tools: { approvalMode: ApprovalMode.AUTO } },
      },
      true,
      new Set(),
    );

    expect(isWorkspaceOnlyApprovalMode(workspaceOnly.merged)).toBe(true);
    expect(isWorkspaceOnlyApprovalMode({ ...workspaceOnly.merged })).toBe(true);
    expect(isWorkspaceOnlyApprovalMode(operatorSet.merged)).toBe(false);
    expect(workspaceOverridesUser.merged.tools?.approvalMode).toBe(
      ApprovalMode.AUTO,
    );
    expect(isWorkspaceOnlyApprovalMode(workspaceOverridesUser.merged)).toBe(
      true,
    );
    expect(
      isWorkspaceOnlyApprovalMode({
        tools: { approvalMode: ApprovalMode.AUTO },
      }),
    ).toBe(false);
  });
});
