/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { SettingScope } from '../../config/settings.js';
import type { LoadedSettings, Settings } from '../../config/settings.js';
import { deletePermissionRule } from './dialog-data.js';

vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => true;
  },
}));

// theme.ts (via the dialog modules) builds a SyntaxStyle at module scope,
// which needs the OpenTUI native FFI unavailable in the test runtime.
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

interface WrittenValue {
  scope: SettingScope;
  key: string;
  value: unknown;
}

interface FakeSettings {
  settings: LoadedSettings;
  written: WrittenValue[];
}

function createFakeSettings(options?: { user?: Settings }): FakeSettings {
  const written: WrittenValue[] = [];
  const user = options?.user ?? {};
  const workspace = {};
  const settings = {
    user: { settings: user, originalSettings: user },
    workspace: { settings: workspace, originalSettings: workspace },
    setValue: (scope: SettingScope, key: string, value: unknown) => {
      written.push({ scope, key, value });
      const target =
        scope === SettingScope.User
          ? user
          : scope === SettingScope.Workspace
            ? workspace
            : null;
      if (target && key.startsWith('permissions.')) {
        const permissions = ((target as Record<string, unknown>)[
          'permissions'
        ] ?? {}) as Record<string, unknown>;
        permissions[key.split('.')[1] as string] = value;
        (target as Record<string, unknown>)['permissions'] = permissions;
      }
    },
    forScope: (scope: SettingScope) =>
      scope === SettingScope.User
        ? { settings: user, originalSettings: user }
        : scope === SettingScope.Workspace
          ? { settings: workspace, originalSettings: workspace }
          : { settings: {}, originalSettings: {} },
  } as unknown as LoadedSettings;
  return { settings, written };
}

function stubConfig(overrides: Partial<Config>): Config {
  return overrides as Config;
}

const removePersistentRule = vi.fn();
const config = stubConfig({
  getPermissionManager: (() => ({
    removePersistentRule,
  })) as unknown as Config['getPermissionManager'],
});

describe('deletePermissionRule stored rule handling', () => {
  it('deletes a settings rule whose stored spelling has surrounding whitespace', () => {
    const { settings, written } = createFakeSettings({
      user: { permissions: { allow: ['  Bash(docker *  '] } } as Settings,
    });

    deletePermissionRule(config, settings, 'Bash(docker *', 'allow');

    expect(removePersistentRule).toHaveBeenCalledWith('Bash(docker *', 'allow');
    expect(written).toContainEqual({
      scope: SettingScope.User,
      key: 'permissions.allow',
      value: [],
    });
  });

  it('does not throw when settings contain non-string entries', () => {
    const { settings, written } = createFakeSettings({
      user: {
        permissions: {
          allow: [null as unknown as string, '  Bash(docker *  '],
        },
      } as Settings,
    });

    expect(() =>
      deletePermissionRule(config, settings, 'Bash(docker *', 'allow'),
    ).not.toThrow();
    expect(removePersistentRule).toHaveBeenCalledWith('Bash(docker *', 'allow');
    expect(written).toContainEqual({
      scope: SettingScope.User,
      key: 'permissions.allow',
      value: [],
    });
  });

  it('skips a non-array stored rule set without rewriting it', () => {
    const { settings, written } = createFakeSettings({
      user: {
        permissions: { allow: 'Bash(docker *' },
      } as unknown as Settings,
    });

    expect(() =>
      deletePermissionRule(config, settings, 'Bash(docker *', 'allow'),
    ).not.toThrow();
    expect(removePersistentRule).toHaveBeenCalledWith('Bash(docker *', 'allow');
    expect(written).toEqual([]);
  });
});
