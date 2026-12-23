/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { coreEvents } from '@qwen-code/core';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import { discoverSkillManagementIdentities } from '../../utils/skillManagementDiscovery.js';
import { restoreSkillInheritance } from '../../utils/skillSettings.js';
import { createInheritCommand } from './inherit.js';

vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/core')>()),
  coreEvents: { emitFeedback: vi.fn() },
}));
vi.mock('../../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: vi.fn(),
}));
vi.mock('../../utils/skillManagementDiscovery.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../utils/skillManagementDiscovery.js')
  >()),
  discoverSkillManagementIdentities: vi.fn(),
}));
vi.mock('../../utils/skillSettings.js', () => ({
  restoreSkillInheritance: vi.fn(),
}));
vi.mock('../../app-plugins/commands.js', () => ({
  runTerminalCommand: async (
    _command: unknown,
    action: () => Promise<unknown>,
  ) => action(),
}));

describe('skills inherit command', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['project', 'Skill "review" now inherits off from project settings.'],
    [
      'local',
      'Skill "review" remains off due to the legacy local skills.disabled setting.',
    ],
  ] as const)(
    'restores the named local override and reports the effective %s source',
    async (configuredBy, message) => {
      const settings = {} as Awaited<ReturnType<typeof resolveCommandSettings>>;
      vi.mocked(resolveCommandSettings).mockResolvedValue(settings);
      vi.mocked(discoverSkillManagementIdentities).mockResolvedValue([]);
      vi.mocked(restoreSkillInheritance).mockReturnValue({
        state: 'off',
        configuredBy,
      });
      const command = createInheritCommand(undefined, async () => ({}));

      await command.parseAsync(['review'], { from: 'user' });

      expect(restoreSkillInheritance).toHaveBeenCalledWith(
        settings,
        'review',
        [],
      );
      expect(coreEvents.emitFeedback).toHaveBeenCalledWith('info', message);
    },
  );

  it('surfaces a rejected restore without reporting success', async () => {
    vi.mocked(restoreSkillInheritance).mockImplementation(() => {
      throw new Error('locked by policy');
    });
    const command = createInheritCommand(undefined, async () => ({}));

    await expect(
      command.parseAsync(['review'], { from: 'user' }),
    ).rejects.toThrow('locked by policy');
    expect(coreEvents.emitFeedback).not.toHaveBeenCalled();
  });
});
