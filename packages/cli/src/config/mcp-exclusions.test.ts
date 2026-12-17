/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SettingScope, type LoadedSettings } from './settings.js';
import {
  blockingMcpExclusionPatterns,
  buildMcpExclusionScopes,
  findMcpEnableBlockers,
  getMcpExclusionPatterns,
  mcpEnableBlockMessage,
} from './mcp-exclusions.js';

function fakeSettings(options?: {
  isTrusted?: boolean;
  excluded?: Partial<Record<SettingScope, string[]>>;
}): LoadedSettings {
  const excluded = options?.excluded ?? {};
  return {
    isTrusted: options?.isTrusted ?? true,
    workspaceSettingsActive: true,
    forScope: (scope: SettingScope) => ({
      settings: { mcp: { excluded: excluded[scope] ?? [] } },
    }),
  } as unknown as LoadedSettings;
}

describe('mcp exclusion enable guards', () => {
  it('allows an exact removable entry and names every covering blocker', () => {
    expect(
      blockingMcpExclusionPatterns('docs', [
        { patterns: ['docs'], removable: true },
        { patterns: ['doc*', 'other-*'], removable: true },
        { patterns: ['docs'], removable: false },
        { patterns: ['do?*'], removable: false },
      ]),
    ).toEqual(['doc*', 'docs', 'do?*']);
  });

  it('ignores patterns that do not cover the server', () => {
    expect(
      blockingMcpExclusionPatterns('docs', [
        { patterns: ['docs-*', 'docks'], removable: true },
      ]),
    ).toEqual([]);
  });

  it('builds operator, removable, workspace, and runtime scopes', () => {
    const settings = fakeSettings({
      excluded: {
        [SettingScope.SystemDefaults]: ['d*'],
        [SettingScope.System]: ['do*'],
        [SettingScope.User]: ['doc*'],
        [SettingScope.Workspace]: ['docs*'],
      },
    });
    expect(buildMcpExclusionScopes(settings, [['docs-*']])).toEqual([
      { patterns: ['d*'], removable: false },
      { patterns: ['do*'], removable: false },
      { patterns: ['doc*'], removable: true },
      { patterns: ['docs*'], removable: true },
      { patterns: ['docs-*'], removable: true },
    ]);
    expect(findMcpEnableBlockers('docs-x', settings, [['docs-*']])).toEqual({
      patterns: ['d*', 'do*', 'doc*', 'docs*', 'docs-*'],
      runtimeOnlyPatterns: ['docs-*'],
    });
  });

  it('ignores raw workspace exclusions when the workspace is untrusted', () => {
    const settings = fakeSettings({
      isTrusted: false,
      excluded: {
        [SettingScope.User]: ['docs'],
        [SettingScope.Workspace]: ['*'],
      },
    });
    expect(getMcpExclusionPatterns(settings, SettingScope.Workspace)).toEqual(
      [],
    );
    expect(findMcpEnableBlockers('docs', settings)).toEqual({
      patterns: [],
      runtimeOnlyPatterns: [],
    });
  });

  it('blocks operator-scope exact entries and identifies runtime-only globs', () => {
    const operatorExact = fakeSettings({
      excluded: { [SettingScope.System]: ['docs'] },
    });
    expect(findMcpEnableBlockers('docs', operatorExact)).toEqual({
      patterns: ['docs'],
      runtimeOnlyPatterns: [],
    });

    const runtimeOnly = fakeSettings();
    const blockers = findMcpEnableBlockers('docs', runtimeOnly, [['docs*']]);
    expect(blockers).toEqual({
      patterns: ['docs*'],
      runtimeOnlyPatterns: ['docs*'],
    });
    expect(mcpEnableBlockMessage('docs', blockers)).toContain('launch-flag');
    expect(mcpEnableBlockMessage('docs', blockers)).toContain('Restart');
    expect(mcpEnableBlockMessage('docs', blockers)).not.toContain(
      'Remove the covering pattern',
    );
  });
});
