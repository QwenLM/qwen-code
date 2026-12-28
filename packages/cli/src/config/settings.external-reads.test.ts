/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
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

  it('tracks workspace-only tools.approvalMode provenance across shallow copies', () => {
    const workspaceOnly = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      { path: '/user', settings: {}, originalSettings: {} },
      {
        path: '/ws',
        settings: { tools: { approvalMode: 'auto' } },
        originalSettings: { tools: { approvalMode: 'auto' } },
      },
      true,
      new Set(),
    );
    const operatorSet = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      {
        path: '/user',
        settings: { tools: { approvalMode: 'auto' } },
        originalSettings: { tools: { approvalMode: 'auto' } },
      },
      { path: '/ws', settings: {}, originalSettings: {} },
      true,
      new Set(),
    );

    expect(isWorkspaceOnlyApprovalMode(workspaceOnly.merged)).toBe(true);
    expect(isWorkspaceOnlyApprovalMode({ ...workspaceOnly.merged })).toBe(true);
    expect(isWorkspaceOnlyApprovalMode(operatorSet.merged)).toBe(false);
    expect(
      isWorkspaceOnlyApprovalMode({ tools: { approvalMode: 'auto' } }),
    ).toBe(false);
  });
});
