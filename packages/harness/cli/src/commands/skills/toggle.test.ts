/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import type { ManagedSkillResource } from '@qwen-code/core';
import { SettingScope } from '@qwen-code/resource';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSkillToggleCommand } from './toggle.js';

const mocks = vi.hoisted(() => ({
  settings: {},
  identities: [],
  enable: vi.fn(),
  disable: vi.fn(),
  discover: vi.fn(),
  exitCli: vi.fn(),
}));
vi.mock('../../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: async () => mocks.settings,
}));
vi.mock('../../utils/skillManagementDiscovery.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../utils/skillManagementDiscovery.js')
  >()),
  discoverSkillManagementIdentities: mocks.discover,
}));
vi.mock('../../app-plugins/commands.js', () => ({
  runTerminalCommand: async (
    _command: unknown,
    action: () => Promise<unknown>,
  ) => action(),
}));
vi.mock('../../utils/exitCli.js', () => ({ exitCli: mocks.exitCli }));
vi.mock('../../utils/skillSettings.js', () => ({
  enableSkill: mocks.enable,
  disableSkill: mocks.disable,
}));
vi.mock('../../utils/skillUtils.js', () => ({
  renderSkillActionFeedback: () => 'saved',
}));

describe.each(['enable', 'disable'] as const)('skills %s', (operation) => {
  const write = mocks[operation];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enable.mockReturnValue({ status: 'success' });
    mocks.disable.mockReturnValue({ status: 'success' });
    mocks.discover.mockResolvedValue(mocks.identities);
  });

  it('defaults to local and passes discovery identities to the writer', async () => {
    const command = createSkillToggleCommand(operation);
    const scope = command.options.find((option) => option.long === '--scope');
    expect(scope?.defaultValue).toBe('local');
    expect(scope?.argChoices).toEqual([
      'local',
      'user',
      'workspace',
      'project',
    ]);
    await command.parseAsync(['review'], { from: 'user' });
    expect(write).toHaveBeenCalledExactlyOnceWith(
      mocks.settings,
      'review',
      SettingScope.Local,
      mocks.identities,
    );
    expect(mocks.exitCli).toHaveBeenCalledOnce();
  });

  it('reports a rejected write at the requested scope', async () => {
    write.mockReturnValue({ status: 'error', error: 'locked' });
    const command = createSkillToggleCommand(operation);
    await expect(
      command.parseAsync(['review', '--scope', 'user'], { from: 'user' }),
    ).rejects.toThrow('locked');
    expect(write).toHaveBeenCalledExactlyOnceWith(
      mocks.settings,
      'review',
      SettingScope.User,
      mocks.identities,
    );
    expect(mocks.exitCli).not.toHaveBeenCalled();
  });

  it('passes the product factory, plugin directories and --add-dir to discovery', async () => {
    const pluginManagerFactory = vi.fn();
    const command = createSkillToggleCommand(
      operation,
      undefined,
      async () => ({
        pluginManagerFactory,
        pluginDirs: ['/provider'],
      }),
    );
    await new Command()
      .option('--plugin-dir <path>', 'Plugin directory', (value) => [value])
      .option('--add-dir <dir>', 'Additional directory', (value) => [value])
      .addCommand(command)
      .parseAsync(
        [
          '--plugin-dir',
          '/flag',
          '--add-dir',
          './shared,../common',
          operation,
          'review',
          '--scope',
          'workspace',
        ],
        { from: 'user' },
      );
    expect(mocks.discover).toHaveBeenCalledExactlyOnceWith(mocks.settings, {
      pluginManagerFactory,
      pluginDirs: ['/provider', '/flag'],
      addDirs: ['./shared', '../common'],
    });
    expect(write).toHaveBeenCalledExactlyOnceWith(
      mocks.settings,
      'review',
      SettingScope.Project,
      mocks.identities,
    );
  });

  it.each([true, false])(
    'keeps managed skills in the provider (visible=%s)',
    async (userVisible) => {
      const resource: ManagedSkillResource = {
        id: 'review',
        sourceId: 'enterprise',
        name: 'review',
        filePath: '/cache/SKILL.md',
        userVisible,
        userCanDisable: true,
        disabled: false,
      };
      const provider = {
        readSkills: async () => [resource],
        readMcpServers: async () => [],
        setSkillEnabled: vi.fn(),
        setMcpServerEnabled: vi.fn(),
      };
      const command = createSkillToggleCommand(operation, async () => provider);
      const result = command.parseAsync(['review'], { from: 'user' });
      if (userVisible) {
        await result;
        expect(provider.setSkillEnabled).toHaveBeenCalledExactlyOnceWith(
          resource,
          operation === 'enable',
        );
      } else {
        await expect(result).rejects.toThrow('Skill is not available.');
        expect(provider.setSkillEnabled).not.toHaveBeenCalled();
      }
      expect(mocks.discover).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );
});
