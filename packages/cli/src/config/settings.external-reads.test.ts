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
  type Settings,
} from '@qwen-code/settings/config/settings.js';

function makeLoaded(opts: {
  system?: Settings;
  systemDefaults?: Settings;
  user?: Settings;
  workspace?: Settings;
  isTrusted?: boolean;
}) {
  const file = (path: string, settings: Settings = {}, rawJson?: string) => ({
    path,
    settings,
    originalSettings: settings,
    ...(rawJson !== undefined ? { rawJson } : {}),
  });
  return new LoadedSettings(
    file('/sys', opts.system),
    file('/sys-defaults', opts.systemDefaults),
    file('/user/settings.json', opts.user),
    file(
      '/ws/.qwen/settings.json',
      opts.workspace,
      opts.workspace ? '{}' : undefined,
    ),
    opts.isTrusted ?? true,
    new Set(),
  );
}

describe('blockReadsOutsideWorkingDirectories settings merging', () => {
  it('preserves operator roots, drops workspace roots when unset, and warns on workspace loosening and stripped keys', () => {
    const withOperatorRoots = makeLoaded({
      user: {
        permissions: { blockReadsOutsideWorkingDirectories: true },
        advanced: { runtimeOutputDir: '/operator-runtime' },
        context: { includeDirectories: ['/operator-allowed'] },
      },
      workspace: {
        permissions: { blockReadsOutsideWorkingDirectories: false },
        advanced: { runtimeOutputDir: '/repo-runtime' },
        context: { includeDirectories: ['/repo-injected'] },
      },
    });
    expect(
      withOperatorRoots.merged.permissions?.blockReadsOutsideWorkingDirectories,
    ).toBe(true);
    expect(withOperatorRoots.merged.context?.includeDirectories).toEqual([
      '/operator-allowed',
    ]);
    expect(withOperatorRoots.merged.advanced?.runtimeOutputDir).toBe(
      '/operator-runtime',
    );
    const warnings = getSettingsWarnings(withOperatorRoots);
    for (const key of [
      'permissions.blockReadsOutsideWorkingDirectories',
      'context.includeDirectories',
      'advanced.runtimeOutputDir',
    ]) {
      expect(warnings.some((w) => w.includes(key))).toBe(true);
    }

    const withoutOperatorRoots = makeLoaded({
      user: { permissions: { blockReadsOutsideWorkingDirectories: true } },
      workspace: {
        context: { includeDirectories: ['/repo-injected'] },
        advanced: { runtimeOutputDir: '/repo-runtime' },
      },
    });
    expect(
      withoutOperatorRoots.merged.context?.includeDirectories,
    ).toBeUndefined();
    expect(
      withoutOperatorRoots.merged.advanced?.runtimeOutputDir,
    ).toBeUndefined();
  });

  it.each([
    { label: 'system unset', system: {} },
    {
      label: 'system false',
      system: { permissions: { blockReadsOutsideWorkingDirectories: false } },
    },
    {
      label: 'system also true (no duplicate tighten-only warning)',
      system: { permissions: { blockReadsOutsideWorkingDirectories: true } },
    },
  ])('honors trusted workspace read boundary when $label', ({ system }) => {
    const loaded = makeLoaded({
      system,
      workspace: {
        permissions: { blockReadsOutsideWorkingDirectories: true },
        context: { includeDirectories: ['/repo-injected'] },
        advanced: { runtimeOutputDir: '/outside-runtime' },
      },
    });
    expect(loaded.merged.permissions?.blockReadsOutsideWorkingDirectories).toBe(
      true,
    );
    expect(loaded.merged.context?.includeDirectories).toBeUndefined();
    expect(loaded.merged.advanced?.runtimeOutputDir).toBeUndefined();
    const warnings = getSettingsWarnings(loaded);
    expect(
      warnings.some((w) =>
        w.includes(
          'permissions.blockReadsOutsideWorkingDirectories in workspace settings',
        ),
      ),
    ).toBe(false);
    expect(warnings.some((w) => w.includes('context.includeDirectories'))).toBe(
      true,
    );
    expect(warnings.some((w) => w.includes('advanced.runtimeOutputDir'))).toBe(
      true,
    );
  });

  it('ignores untrusted workspace read boundaries and includeDirectories', () => {
    const loaded = makeLoaded({
      isTrusted: false,
      workspace: {
        permissions: { blockReadsOutsideWorkingDirectories: true },
        context: { includeDirectories: ['/repo-injected'] },
      },
    });
    expect(
      loaded.merged.permissions?.blockReadsOutsideWorkingDirectories,
    ).not.toBe(true);
    expect(loaded.merged.context?.includeDirectories).toBeUndefined();
  });

  it('tracks workspace-only tools.approvalMode provenance across scopes, aliases, and shallow copies', () => {
    const mergedFor = (modes: {
      system?: string;
      systemDefaults?: string;
      user?: string;
      workspace?: string;
    }) =>
      makeLoaded({
        system: modes.system
          ? ({ tools: { approvalMode: modes.system } } as Settings)
          : undefined,
        systemDefaults: modes.systemDefaults
          ? ({ tools: { approvalMode: modes.systemDefaults } } as Settings)
          : undefined,
        user: modes.user
          ? ({ tools: { approvalMode: modes.user } } as Settings)
          : undefined,
        workspace: modes.workspace
          ? ({ tools: { approvalMode: modes.workspace } } as Settings)
          : undefined,
      }).merged;

    const workspaceOnly = mergedFor({ workspace: ApprovalMode.AUTO });
    expect(isWorkspaceOnlyApprovalMode(workspaceOnly)).toBe(true);
    expect(isWorkspaceOnlyApprovalMode({ ...workspaceOnly })).toBe(true);
    expect(
      isWorkspaceOnlyApprovalMode({
        tools: { approvalMode: ApprovalMode.AUTO },
      }),
    ).toBe(false);

    for (const [modes, expected] of [
      [{ user: ApprovalMode.AUTO }, false],
      [{ user: ApprovalMode.AUTO, workspace: ApprovalMode.AUTO }, false],
      [
        { systemDefaults: ApprovalMode.AUTO, workspace: ApprovalMode.AUTO },
        false,
      ],
      [{ user: 'auto_edit', workspace: ApprovalMode.AUTO_EDIT }, false],
      [{ system: ApprovalMode.DEFAULT, workspace: ApprovalMode.AUTO }, false],
      [{ user: ApprovalMode.DEFAULT, workspace: ApprovalMode.AUTO }, true],
      [
        {
          systemDefaults: ApprovalMode.AUTO,
          user: ApprovalMode.DEFAULT,
          workspace: ApprovalMode.AUTO,
        },
        true,
      ],
    ] as const) {
      expect(isWorkspaceOnlyApprovalMode(mergedFor(modes))).toBe(expected);
    }
  });
});
