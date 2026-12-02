/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import { createListCommand } from './list.js';
import { createSkillToggleCommand } from './toggle.js';
import { createInheritCommand } from './inherit.js';
import { createInstallCommand } from './install.js';
import { createLinkCommand } from './link.js';
import { createUninstallCommand } from './uninstall.js';
import type { SkillManagementDiscoveryOptions } from '../../utils/skillManagementDiscovery.js';

export function createSkillsCommand(
  getManagedResourcesProvider?: () => Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  >,
  getDiscoveryOptions?: () => Promise<SkillManagementDiscoveryOptions>,
): Command {
  const cmd = new Command('skills')
    .alias('skill')
    .description('Manage agent skills.');

  cmd.hook('preAction', async () => {
    const { initializeOutputListenersAndFlush } = await import(
      '../../utils/outputListeners.js'
    );
    initializeOutputListenersAndFlush();
  });

  cmd.addCommand(createListCommand());
  for (const operation of ['enable', 'disable'] as const) {
    cmd.addCommand(
      createSkillToggleCommand(
        operation,
        getManagedResourcesProvider,
        getDiscoveryOptions,
      ),
    );
  }
  cmd.addCommand(
    createInheritCommand(getManagedResourcesProvider, getDiscoveryOptions),
  );
  cmd.addCommand(createInstallCommand());
  cmd.addCommand(createLinkCommand());
  cmd.addCommand(createUninstallCommand());

  cmd.action(async () => {
    const { exitCli } = await import('../../utils/exitCli.js');
    cmd.outputHelp();
    await exitCli(0);
  });

  return cmd;
}
