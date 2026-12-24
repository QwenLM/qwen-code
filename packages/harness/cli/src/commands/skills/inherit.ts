/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import { coreEvents, type ManagedResourcesProvider } from '@qwen-code/core';
import { runTerminalCommand } from '../../app-plugins/commands.js';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import {
  discoverSkillManagementIdentities,
  mergeSkillDiscoveryOptions,
  type SkillManagementDiscoveryOptions,
} from '../../utils/skillManagementDiscovery.js';
import { restoreSkillInheritance } from '../../utils/skillSettings.js';

export function createInheritCommand(
  getManagedResourcesProvider?: () => Promise<
    ManagedResourcesProvider | undefined
  >,
  getDiscoveryOptions?: () => Promise<SkillManagementDiscoveryOptions>,
) {
  const command = new Command('inherit')
    .description('Clear a local skill override to restore inheritance.')
    .argument('<name>', 'The name of the skill.');
  command.action(async (name) => {
    const action = async () => {
      const settings = await resolveCommandSettings();
      const discoveryOptions = mergeSkillDiscoveryOptions(
        await getDiscoveryOptions?.(),
        command.optsWithGlobals(),
      );
      const provider = await getManagedResourcesProvider?.();
      const identities = await discoverSkillManagementIdentities(settings, {
        ...discoveryOptions,
        managedSkills:
          (await provider?.readSkills()) ?? discoveryOptions.managedSkills,
      });
      const effective = restoreSkillInheritance(settings, name, identities);
      const source = effective.configuredBy
        ? ` from ${effective.configuredBy} settings`
        : ' from the default';
      coreEvents.emitFeedback(
        'info',
        effective.state === 'off' && effective.configuredBy === 'local'
          ? `Skill "${name}" remains off due to the legacy local skills.disabled setting.`
          : `Skill "${name}" now inherits ${effective.state}${source}.`,
      );
      return { exitCode: 0 };
    };
    if (getManagedResourcesProvider || getDiscoveryOptions) {
      await runTerminalCommand(command, action, { components: 'local' });
    } else {
      await action();
      const { exitCli } = await import('../../utils/exitCli.js');
      await exitCli();
    }
  });
  return command;
}
