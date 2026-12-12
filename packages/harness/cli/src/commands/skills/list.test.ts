/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const mockResolve = vi.hoisted(() => vi.fn());
vi.mock('../../config/createCliSettingsService.js', () => ({
  createCliSettingsService: vi.fn(() => ({
    resolve: mockResolve,
    getPolicySettings: () => undefined,
  })),
}));
import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import {
  SkillManager,
  type Config,
  type PluginManagerFactory,
} from '@qwen-code/core';
import { handleList, createListCommand } from './list.js';
import type { LoadedSettings } from '../../config/settings.js';
import { loadCliConfig } from '../../config/config.js';
import { stripVTControlCharacters } from 'node:util';

vi.mock('@qwen-code/core', async (importOriginal) => {
  const { mockCoreDebugLogger } = await import(
    '../../test-utils/mockDebugLogger.js'
  );
  return mockCoreDebugLogger(
    await importOriginal<typeof import('@qwen-code/core')>(),
    {
      stripAnsi: false,
    },
  );
});

vi.mock('../../config/settings.js');
vi.mock('../../config/config.js');
vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

describe('skills list command', () => {
  const mockLoadSettings = mockResolve;
  const mockLoadCliConfig = vi.mocked(loadCliConfig);
  let stdoutWriteSpy: MockInstance<typeof process.stdout.write>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLoadSettings.mockReturnValue({
      merged: {},
    } as unknown as LoadedSettings);
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('handleList', () => {
    it('uses the product discovery configuration and reports an empty list', async () => {
      const pluginManagerFactory = vi.fn<PluginManagerFactory>();
      mockLoadCliConfig.mockResolvedValue({
        initialize: vi.fn().mockResolvedValue(undefined),
        getSkillManager: () => ({ getAllSkills: () => [] }),
      } as unknown as Config);

      await handleList({}, pluginManagerFactory);

      expect(mockLoadCliConfig).toHaveBeenCalledWith(
        mockLoadSettings.mock.results[0]?.value,
        'skills-list-session',
        expect.anything(),
        expect.objectContaining({ cwd: process.cwd(), pluginManagerFactory }),
      );
      expect(stdoutWriteSpy).toHaveBeenCalledWith('No skills discovered.\n');
    });

    it('lists state and lock sources and shows built-ins only with --all', async () => {
      const manager = new SkillManager();
      manager.addSkills(
        ['enabled', 'minimal', 'manual', 'disabled', 'builtin'].map((name) => ({
          name,
          description: name,
          body: '',
          location: `/skills/${name}/SKILL.md`,
          skillRoot: `/skills/${name}`,
          source: 'project',
          isBuiltin: name === 'builtin',
          disableModelInvocation: name === 'manual',
        })),
      );
      manager.setSkillOverrideLayers({
        user: { minimal: 'name-only' },
        policy: { disabled: 'off' },
      });
      mockLoadCliConfig.mockResolvedValue({
        initialize: async () => undefined,
        getSkillManager: () => manager,
      } as unknown as Config);

      await handleList({});

      const output = stripVTControlCharacters(
        String(stdoutWriteSpy.mock.calls[0]?.[0]),
      );
      expect(output).not.toContain('builtin [on]');
      for (const header of [
        'enabled [on]',
        'minimal [name-only]',
        'manual [user-invocable-only] [locked by author]',
        'disabled [off] [locked by policy]',
      ]) {
        expect(output).toContain(header);
      }
      await handleList({ all: true });
      expect(
        stripVTControlCharacters(String(stdoutWriteSpy.mock.lastCall?.[0])),
      ).toContain('builtin [on] [Built-in]');
    });

    it('should throw an error when listing fails', async () => {
      mockLoadCliConfig.mockRejectedValue(new Error('List failed'));

      await expect(handleList({})).rejects.toThrow('List failed');
    });
  });

  describe('listCommand', () => {
    it('should have correct command and describe', () => {
      const cmd = createListCommand();
      expect(cmd.name()).toBe('list');
      expect(cmd.description()).toBe('Lists discovered agent skills.');
    });
  });
});
