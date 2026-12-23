/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import { buildSettingPaletteItems } from './command-palette-items';

function makeSetting(
  overrides: Partial<DaemonSettingDescriptor> & {
    key: string;
    category: string;
  },
): DaemonSettingDescriptor {
  return {
    type: 'string',
    label: overrides.key,
    description: '',
    default: '',
    values: { effective: '' },
    requiresRestart: false,
    ...overrides,
  } as DaemonSettingDescriptor;
}

const SETTINGS: DaemonSettingDescriptor[] = [
  makeSetting({
    key: 'serve.newSessionModel',
    category: 'Model',
    label: 'New session model',
    writableScopes: ['workspace', 'user'],
  }),
  makeSetting({
    key: 'serve.subSessionModel',
    category: 'Model',
    label: 'Sub-session model',
    writableScopes: ['workspace', 'user'],
  }),
  makeSetting({
    key: 'serve.newSessionEffort',
    category: 'Model',
    label: 'New session effort',
    writableScopes: [],
  }),
  makeSetting({
    key: 'serve.subSessionEffort',
    category: 'Model',
    label: 'Sub-session effort',
    writableScopes: ['workspace', 'user'],
  }),
  makeSetting({
    key: 'general.outputLanguage',
    category: 'General',
    label: 'Output language',
    writableScopes: [],
  }),
  makeSetting({
    key: 'general.displayLanguage',
    category: 'General',
    label: 'Display language',
    scopePolicy: 'user-only',
  }),
  makeSetting({
    key: 'model.reasoningEffort',
    category: 'Model',
    label: 'Reasoning effort',
  }),
];

function buildItems(workspaceSettingsWritable: boolean) {
  return buildSettingPaletteItems({
    settings: SETTINGS,
    settingsAvailable: true,
    workspaceSettingsWritable,
    hasAppearance: false,
    hasArrowKeyHistory: false,
    hasNotifications: false,
    hasLiveSetup: false,
    hasModelManagement: false,
    t: (key) => key,
  });
}

describe('buildSettingPaletteItems scope coverage', () => {
  it('includes scope-visible settings with the right target scopes', () => {
    const byId = new Map(buildItems(true).map((item) => [item.id, item]));

    expect(byId.get('setting:serve.newSessionModel')?.target).toEqual({
      category: 'Model',
      targetId: 'setting:serve.newSessionModel',
      scope: undefined,
    });
    expect(byId.get('setting:serve.subSessionModel')?.target).toEqual({
      category: 'Model',
      targetId: 'setting:serve.subSessionModel',
      scope: undefined,
    });
    expect(
      byId.get('setting:serve.subSessionEffort')?.target.scope,
    ).toBeUndefined();
    // A named scope-restricted key that is not writable in either scope is
    // hidden on both tabs and must stay out of the palette.
    expect(byId.has('setting:serve.newSessionEffort')).toBe(false);
    expect(byId.get('setting:general.outputLanguage')?.target.scope).toBe(
      'user',
    );
    expect(byId.get('setting:general.displayLanguage')?.target.scope).toBe(
      'user',
    );
    expect(
      byId.get('setting:model.reasoningEffort')?.target.scope,
    ).toBeUndefined();
  });

  it('keeps user-scoped settings available and omits settings hidden in both scopes when workspace is read-only', () => {
    const byId = new Map(buildItems(false).map((item) => [item.id, item]));

    expect(byId.has('setting:serve.newSessionEffort')).toBe(false);
    expect(byId.get('setting:serve.newSessionModel')?.target.scope).toBe(
      'user',
    );
    expect(byId.get('setting:serve.subSessionModel')?.target.scope).toBe(
      'user',
    );
    expect(byId.get('setting:serve.subSessionEffort')?.target.scope).toBe(
      'user',
    );
    expect(byId.get('setting:general.outputLanguage')?.target.scope).toBe(
      'user',
    );
    expect(byId.get('setting:model.reasoningEffort')?.target.scope).toBe(
      'user',
    );
  });
});
