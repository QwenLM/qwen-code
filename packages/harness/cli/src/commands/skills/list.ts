/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import chalk from 'chalk';
import { createCliSettingsService } from '../../config/createCliSettingsService.js';
import { Command } from '@commander-js/extra-typings';
import type { CliArgs } from '../../config/config.js';
import {
  PermissionManager,
  type PluginManagerFactory,
  type SkillManager,
} from '@qwen-code/core';

export function formatSkillList(
  skillManager: SkillManager,
  all: boolean,
): string {
  const skills = skillManager
    .getAllSkills()
    .filter(
      (skill) =>
        skill.managed?.userVisible !== false && (all || !skill.isBuiltin),
    );
  skills.sort((a, b) => {
    if (a.isBuiltin === b.isBuiltin) return a.name.localeCompare(b.name);
    return a.isBuiltin ? 1 : -1;
  });
  if (!skills.length) return 'No skills discovered.\n';

  const locks = skillManager.getSkillManagementLocks();
  const lines = [chalk.bold('Discovered Agent Skills:'), ''];
  for (const skill of skills) {
    const state = skillManager.getSkillState(skill);
    const status =
      state.state === 'off'
        ? chalk.red('[off]')
        : state.state === 'on'
          ? chalk.green('[on]')
          : chalk.yellow(`[${state.state}]`);
    const lockedBy = locks.get(skill.name);
    const lock = lockedBy ? chalk.gray(` [locked by ${lockedBy}]`) : '';
    const builtin = skill.isBuiltin ? chalk.gray(' [Built-in]') : '';
    lines.push(
      `${chalk.bold(skill.name)} ${status}${lock}${builtin}`,
      `  Description: ${skill.description}`,
    );
    if (skill.whenToUse) lines.push(`  When to use: ${skill.whenToUse}`);
    if (skill.model) lines.push(`  Model:       ${skill.model}`);
    if (skill.allowedTools?.length)
      lines.push(`  Tools:       ${skill.allowedTools.join(', ')}`);
    lines.push(`  Location:    ${skill.location}`, '');
  }
  return lines.join('\n') + '\n';
}

export async function handleList(
  args: { all?: boolean },
  pluginManagerFactory?: PluginManagerFactory,
) {
  const { loadCliConfig } = await import('../../config/config.js');

  const workspaceDir = process.cwd();
  const { restoreLoadedEnvironment, getFlagSettingsInput } = await import(
    '../../config/settings.js'
  );
  const { eagerParseSettingSourcesFlag } = await import(
    '../../config/flagSettings.js'
  );
  restoreLoadedEnvironment();
  const service = await createCliSettingsService({ sessionProjection: true });
  const settings = service.resolve({
    projectPath: workspaceDir,
    sources: eagerParseSettingSourcesFlag(),
    flagSettings: getFlagSettingsInput(),
  });

  const config = await loadCliConfig(
    settings,
    'skills-list-session',
    {
      debug: false,
    } as Partial<CliArgs> as CliArgs,
    {
      cwd: workspaceDir,
      pluginManagerFactory,
      permissionManager: (() => {
        const manager = new PermissionManager(service);
        manager.initialize();
        return manager;
      })(),
    },
  );

  // Initialize to trigger extension loading and skill discovery
  await config.initialize();

  process.stdout.write(formatSkillList(config.getSkillManager(), !!args.all));
}

export function createListCommand(): Command {
  return new Command('list')
    .description('Lists discovered agent skills.')
    .option('--all', 'Show all skills, including built-in ones.', false)
    .action(async (opts) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      await handleList({ all: opts.all });
      await exitCli();
    });
}
