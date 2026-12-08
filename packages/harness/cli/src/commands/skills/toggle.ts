/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import chalk from 'chalk';
import { coreEvents, type ManagedResourcesProvider } from '@qwen-code/core';
import { runTerminalCommand } from '../../app-plugins/commands.js';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import {
  discoverSkillManagementIdentities,
  mergeSkillDiscoveryOptions,
  type SkillManagementDiscoveryOptions,
} from '../../utils/skillManagementDiscovery.js';
import {
  createSkillStateScopeOption,
  resolveSkillStateScope,
} from './scope.js';

export function createSkillToggleCommand(
  operation: 'enable' | 'disable',
  getManagedResourcesProvider?: () => Promise<
    ManagedResourcesProvider | undefined
  >,
  getDiscoveryOptions?: () => Promise<SkillManagementDiscoveryOptions>,
) {
  const enabled = operation === 'enable';
  const command = new Command(operation)
    .description(`${enabled ? 'Enables' : 'Disables'} an agent skill.`)
    .argument('<name>', `The name of the skill to ${operation}.`)
    .addOption(createSkillStateScopeOption());
  command.action(async (name, options) => {
    const action = async () => {
      const provider = await getManagedResourcesProvider?.();
      const managedSkills = await provider?.readSkills();
      const resource = managedSkills?.find((skill) => skill.name === name);
      if (provider && resource) {
        if (!resource.userVisible) throw new Error('Skill is not available.');
        await provider.setSkillEnabled(resource, enabled);
      } else {
        const discoveryOptions = mergeSkillDiscoveryOptions(
          await getDiscoveryOptions?.(),
          command.optsWithGlobals(),
        );
        const { enableSkill, disableSkill } = await import(
          '../../utils/skillSettings.js'
        );
        const { renderSkillActionFeedback } = await import(
          '../../utils/skillUtils.js'
        );
        const settings = await resolveCommandSettings();
        const identities = await discoverSkillManagementIdentities(settings, {
          ...discoveryOptions,
          ...(managedSkills?.length ? { managedSkills } : {}),
        });
        const result = (enabled ? enableSkill : disableSkill)(
          settings,
          name,
          resolveSkillStateScope(options.scope),
          identities,
        );
        if (result.status === 'error') throw new Error(result.error);
        const feedback = renderSkillActionFeedback(
          result,
          (label, path) => `${chalk.bold(label)} (${chalk.dim(path)})`,
        );
        coreEvents.emitFeedback('info', feedback);
      }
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
