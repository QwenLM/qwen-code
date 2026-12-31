/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from '@commander-js/extra-typings';
import {
  writeToStdout,
  writeToStderr,
  type ManagedSkillResource,
} from '@qwen-code/core';
import { createEditSkillOverridesCommand } from './editSkillOverrides.js';
import { runTerminalCommand } from '../app-plugins/commands.js';
import { resolveCommandSettings } from '../config/createCliSettingsService.js';
import { discoverSkillManagementIdentities } from '../utils/skillManagementDiscovery.js';

const runtime = vi.hoisted(() => ({ started: false }));
vi.mock('../app-plugins/commands.js', () => ({
  runTerminalCommand: vi.fn(async (_command, action) => {
    runtime.started = true;
    return action();
  }),
}));
vi.mock('../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: vi.fn(),
}));
vi.mock('../utils/skillManagementDiscovery.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../utils/skillManagementDiscovery.js')
  >()),
  discoverSkillManagementIdentities: vi.fn(),
}));
vi.mock('../utils/exitCli.js', () => ({ exitCli: vi.fn() }));
vi.mock('@qwen-code/core', async (original) => ({
  ...(await original<typeof import('@qwen-code/core')>()),
  writeToStdout: vi.fn(),
  writeToStderr: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  runtime.started = false;
  vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(
    async function* () {
      yield Buffer.from(JSON.stringify({ name: 'managed', state: 'off' }));
    },
  );
});
afterEach(() => vi.restoreAllMocks());

describe('product skill override editor', () => {
  it('starts the local command host and rejects managed identities without writing ordinary settings', async () => {
    const mutateScope = vi.fn();
    const settings = {
      isTrusted: true,
      forScope: () => ({
        path: '/nonexistent-skill-editor-test/settings.json',
        settings: {},
        originalSettings: {},
      }),
      mutateScope,
    };
    vi.mocked(resolveCommandSettings).mockResolvedValue(settings as never);
    const managedSkills = [
      { name: 'managed', disabled: false },
    ] as ManagedSkillResource[];
    const pluginManagerFactory = vi.fn();
    vi.mocked(discoverSkillManagementIdentities).mockResolvedValue([
      { name: 'managed', managed: { disabled: false } } as never,
    ]);
    const getDiscoveryOptions = vi.fn(async () => {
      expect(runtime.started).toBe(true);
      return { managedSkills, pluginManagerFactory };
    });
    const command = createEditSkillOverridesCommand(getDiscoveryOptions);
    const root = new Command()
      .option(
        '--plugin-dir <path>',
        'Plugin directory',
        (value, previous: string[]) => [...previous, value],
        [],
      )
      .addCommand(command);
    await root.parseAsync(
      ['--plugin-dir', '/workspace/plugin', 'edit-skill-overrides', '--json'],
      { from: 'user' },
    );

    expect(runTerminalCommand).toHaveBeenCalledWith(
      command,
      expect.any(Function),
      { components: 'local' },
    );
    expect(discoverSkillManagementIdentities).toHaveBeenCalledWith(settings, {
      managedSkills,
      pluginManagerFactory,
      pluginDirs: ['/workspace/plugin'],
    });
    expect(mutateScope).not.toHaveBeenCalled();
    expect(writeToStdout).not.toHaveBeenCalled();
    expect(writeToStderr).toHaveBeenCalledWith(
      'Skill managed is managed by the organization\n',
    );
  });

  it.each(['on', 'name-only'] as const)(
    'rejects %s when the skill cannot be discovered in the requested roots',
    async (state) => {
      vi.mocked(process.stdin[Symbol.asyncIterator]).mockImplementation(
        async function* () {
          yield Buffer.from(JSON.stringify({ name: 'child-review', state }));
        },
      );
      const mutateScope = vi.fn();
      vi.mocked(resolveCommandSettings).mockResolvedValue({
        isTrusted: true,
        forScope: () => ({
          path: '/nonexistent-skill-editor-test/settings.json',
        }),
        mutateScope,
      } as never);
      vi.mocked(discoverSkillManagementIdentities).mockResolvedValue([]);
      const command = createEditSkillOverridesCommand(async () => ({}));
      await command.parseAsync(['--json'], { from: 'user' });

      expect(mutateScope).not.toHaveBeenCalled();
      expect(writeToStdout).not.toHaveBeenCalled();
      expect(writeToStderr).toHaveBeenCalledWith(
        expect.stringContaining('--add-dir'),
      );
    },
  );
});
