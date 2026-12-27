/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import type { CommandInfo } from '../../adapters/types';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { createPaletteTranslator } from './command-palette-i18n';
import {
  buildActionAndCommandPaletteItems,
  buildEmptyPaletteGroups,
  buildSettingPaletteItems,
  canAutoExecuteCommand,
  filterAndRankCommandsAndActions,
} from './command-palette-items';

it('switches UI language directly from a native-name action only when enabled', () => {
  const change = vi.fn();
  const pt = createPaletteTranslator('en');
  const items = buildActionAndCommandPaletteItems(
    { languageAction: { label: 'Set UI language', change } },
    [],
    pt,
  );
  const search = (query: string) =>
    filterAndRankCommandsAndActions(items, query, {
      version: 1,
      frecency: {},
      pinnedIds: [],
    });
  for (const query of ['语言', '語言', '言語', 'язык', 'اللغة']) {
    expect(search(query)).toHaveLength(WEB_SHELL_LANGUAGES.length);
  }
  expect(search('ja')[0]?.id).toBe('action:language:ja');
  const [japanese] = search('日本語');
  expect(japanese?.kind).toBe('action');
  if (japanese?.kind === 'action') japanese.run();
  expect(change).toHaveBeenCalledWith('ja');
  expect(
    buildActionAndCommandPaletteItems({}, [], pt).some((item) =>
      item.id.startsWith('action:language:'),
    ),
  ).toBe(false);
});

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

describe('command palette item helpers', () => {
  const pt = createPaletteTranslator('en');
  const command = (overrides: Partial<CommandInfo>): CommandInfo => ({
    name: 'cmd',
    description: 'Cmd',
    ...overrides,
  });

  it('requires autoSubmit without argument hints or subcommands for auto-execute', () => {
    expect(canAutoExecuteCommand(command({ autoSubmit: true }))).toBe(true);
    expect(
      canAutoExecuteCommand(command({ autoSubmit: true, argumentHint: 'x' })),
    ).toBe(false);
    expect(
      canAutoExecuteCommand(
        command({ autoSubmit: true, subcommands: ['sub'] }),
      ),
    ).toBe(false);
    expect(canAutoExecuteCommand(command({}))).toBe(false);
  });

  it('disables the new-session action while session creation is overloaded', () => {
    const build = (overloadPaused?: boolean) =>
      buildActionAndCommandPaletteItems(
        { onNewSession: vi.fn(() => true), overloadPaused },
        [],
        pt,
      ).find((item) => item.id === 'action:new-session');
    expect(build(false)?.disabled).toBe(false);
    expect(build(true)?.disabled).toBe(true);
  });

  it('builds empty-query settings and commands previews and idle groups', () => {
    const snapshot = { version: 1, frecency: {}, pinnedIds: [] };
    const settings = buildItems(true);
    const actions = buildActionAndCommandPaletteItems(
      { onNewSession: vi.fn(() => true) },
      [],
      pt,
    );

    const settingsGroups = buildEmptyPaletteGroups({
      filter: 'settings',
      settings,
      commandsAndActions: actions,
      snapshot,
    });
    expect(settingsGroups.settingsPreview).toHaveLength(settings.length);
    expect(settingsGroups.commandsPreview).toEqual([]);
    expect(settingsGroups.quickActions).toEqual([]);

    const commandsGroups = buildEmptyPaletteGroups({
      filter: 'commands',
      settings,
      commandsAndActions: actions,
      snapshot,
    });
    expect(commandsGroups.commandsPreview.map((item) => item.id)).toContain(
      'action:new-session',
    );
    expect(commandsGroups.settingsPreview).toEqual([]);

    expect(
      buildEmptyPaletteGroups({
        filter: 'commands',
        settings: [],
        commandsAndActions: [],
        snapshot,
      }),
    ).toEqual({
      pinned: [],
      frequent: [],
      quickActions: [],
      settingsPreview: [],
      commandsPreview: [],
    });
  });
});
