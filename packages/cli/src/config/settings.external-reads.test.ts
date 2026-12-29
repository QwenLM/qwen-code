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

  it.each([
    ['unset', {}],
    [
      'explicitly false',
      { permissions: { blockReadsOutsideWorkingDirectories: false } },
    ],
  ])(
    'preserves a trusted workspace read boundary when system is %s and drops workspace includeDirectories',
    (_label, systemSettings) => {
      const loaded = new LoadedSettings(
        {
          path: '/sys',
          settings: systemSettings,
          originalSettings: systemSettings,
        },
        { path: '/sys-defaults', settings: {}, originalSettings: {} },
        { path: '/user/settings.json', settings: {}, originalSettings: {} },
        {
          path: '/ws/.qwen/settings.json',
          settings: {
            permissions: { blockReadsOutsideWorkingDirectories: true },
            context: { includeDirectories: ['/repo-injected'] },
          },
          originalSettings: {
            permissions: { blockReadsOutsideWorkingDirectories: true },
            context: { includeDirectories: ['/repo-injected'] },
          },
          rawJson: '{}',
        },
        true,
        new Set(),
      );

      expect(
        loaded.merged.permissions?.blockReadsOutsideWorkingDirectories,
      ).toBe(true);
      expect(loaded.merged.context?.includeDirectories).toBeUndefined();
    },
  );

  it('keeps untrusted workspace read boundaries and includeDirectories excluded', () => {
    const loaded = new LoadedSettings(
      { path: '/sys', settings: {}, originalSettings: {} },
      { path: '/sys-defaults', settings: {}, originalSettings: {} },
      { path: '/user/settings.json', settings: {}, originalSettings: {} },
      {
        path: '/ws/.qwen/settings.json',
        settings: {
          permissions: { blockReadsOutsideWorkingDirectories: true },
          context: { includeDirectories: ['/repo-injected'] },
        },
        originalSettings: {
          permissions: { blockReadsOutsideWorkingDirectories: true },
          context: { includeDirectories: ['/repo-injected'] },
        },
        rawJson: '{}',
      },
      false,
      new Set(),
    );

    expect(
      loaded.merged.permissions?.blockReadsOutsideWorkingDirectories,
    ).not.toBe(true);
    expect(loaded.merged.context?.includeDirectories).toBeUndefined();
  });

  it('tracks workspace-only tools.approvalMode provenance across shallow copies', () => {
    const scope = (filePath: string, approvalMode?: ApprovalMode) => {
      const settings = approvalMode ? { tools: { approvalMode } } : {};
      return { path: filePath, settings, originalSettings: settings };
    };
    const mergedFor = (modes: {
      systemDefaults?: ApprovalMode;
      user?: ApprovalMode;
      workspace?: ApprovalMode;
    }) =>
      new LoadedSettings(
        scope('/sys'),
        scope('/sys-defaults', modes.systemDefaults),
        scope('/user', modes.user),
        scope('/ws', modes.workspace),
        true,
        new Set(),
      ).merged;

    const workspaceOnly = mergedFor({ workspace: ApprovalMode.AUTO });
    const operatorSet = mergedFor({ user: ApprovalMode.AUTO });
    const workspaceOverridesUser = mergedFor({
      user: ApprovalMode.DEFAULT,
      workspace: ApprovalMode.AUTO,
    });

    expect(isWorkspaceOnlyApprovalMode(workspaceOnly)).toBe(true);
    expect(isWorkspaceOnlyApprovalMode({ ...workspaceOnly })).toBe(true);
    expect(isWorkspaceOnlyApprovalMode(operatorSet)).toBe(false);
    expect(
      isWorkspaceOnlyApprovalMode(
        mergedFor({ user: ApprovalMode.AUTO, workspace: ApprovalMode.AUTO }),
      ),
    ).toBe(false);
    expect(
      isWorkspaceOnlyApprovalMode(
        mergedFor({
          systemDefaults: ApprovalMode.AUTO,
          workspace: ApprovalMode.AUTO,
        }),
      ),
    ).toBe(false);
    expect(workspaceOverridesUser.tools?.approvalMode).toBe(ApprovalMode.AUTO);
    expect(isWorkspaceOnlyApprovalMode(workspaceOverridesUser)).toBe(true);
    expect(
      isWorkspaceOnlyApprovalMode(
        mergedFor({
          systemDefaults: ApprovalMode.AUTO,
          user: ApprovalMode.DEFAULT,
          workspace: ApprovalMode.AUTO,
        }),
      ),
    ).toBe(true);
    expect(
      isWorkspaceOnlyApprovalMode({
        tools: { approvalMode: ApprovalMode.AUTO },
      }),
    ).toBe(false);
  });
});
