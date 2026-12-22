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
  it('includes workspace-only settings and assigns scopes for scope-restricted visibility', () => {
    const byId = new Map(buildItems(true).map((item) => [item.id, item]));

    expect(byId.get('setting:serve.newSessionModel')?.target).toEqual({
      category: 'Model',
      targetId: 'setting:serve.newSessionModel',
      scope: 'workspace',
    });
    expect(byId.get('setting:serve.subSessionModel')?.target).toEqual({
      category: 'Model',
      targetId: 'setting:serve.subSessionModel',
      scope: 'workspace',
    });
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

  it('omits workspace-only settings and forces user scope when workspace is read-only', () => {
    const byId = new Map(buildItems(false).map((item) => [item.id, item]));

    expect(byId.has('setting:serve.newSessionModel')).toBe(false);
    expect(byId.has('setting:serve.subSessionModel')).toBe(false);
    expect(byId.get('setting:general.outputLanguage')?.target.scope).toBe(
      'user',
    );
    expect(byId.get('setting:model.reasoningEffort')?.target.scope).toBe(
      'user',
    );
  });
});
