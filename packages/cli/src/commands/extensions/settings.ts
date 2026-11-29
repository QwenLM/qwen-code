/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { getExtensionManager } from './utils.js';
import {
  ExtensionSettingScope,
  getScopedEnvContents,
  promptForSetting,
  updateSetting,
} from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';

// --- SET COMMAND ---
interface SetArgs {
  name: string;
  setting: string;
  scope: string;
}

const setCommand: CommandModule<object, SetArgs> = {
  command: 'set [--scope] <name> <setting>',
  describe: t('Set a specific setting for an extension.'),
  builder: (yargs) =>
    yargs
      .positional('name', {
        describe: t('Name of the extension to configure.'),
        type: 'string',
        demandOption: true,
      })
      .positional('setting', {
        describe: t('The setting to configure (name or env var).'),
        type: 'string',
        demandOption: true,
      })
      .option('scope', {
        describe: t('The scope to set the setting in.'),
        type: 'string',
        choices: ['user', 'workspace'],
        default: 'user',
      }),
  handler: async (args) => {
    const { name, setting, scope } = args;
    const extensionManager = await getExtensionManager();
    if (!extensionManager) return;
    const extensions = extensionManager.getLoadedExtensions();
    if (!extensions || extensions.length === 0) return;
    const extension = extensions.find((e) => e.name === name);
    if (!extension) {
      writeStdoutLine(t('Extension "{{name}}" not found.', { name }));
      return;
    }
    const workspaceDir = process.cwd();
    const settingsPathOptions = {
      workspaceDir,
      extensionDir: extension.installDir ?? extension.path,
      ...(extension.versionSlot &&
      typeof extensionManager.getWorkspaceEnvFilePath === 'function'
        ? {
            workspaceEnvFilePath: extensionManager.getWorkspaceEnvFilePath(
              extension.id,
              workspaceDir,
            ),
            userSettingsDir: extensionManager.getUserSettingsDirectory(
              extension.name,
            ),
          }
        : {}),
    };
    await updateSetting(
      extension.config,
      extension.id,
      setting,
      promptForSetting,
      scope as ExtensionSettingScope,
      settingsPathOptions,
    );
  },
};

// --- LIST COMMAND ---
interface ListArgs {
  name: string;
}

const listCommand: CommandModule<object, ListArgs> = {
  command: 'list <name>',
  describe: t('List all settings for an extension.'),
  builder: (yargs) =>
    yargs.positional('name', {
      describe: t('Name of the extension.'),
      type: 'string',
      demandOption: true,
    }),
  handler: async (args) => {
    const { name } = args;
    const extensionManager = await getExtensionManager();
    if (!extensionManager) return;
    const extensions = extensionManager.getLoadedExtensions();
    if (!extensions || extensions.length === 0) return;
    const extension = extensions.find((e) => e.name === name);
    if (!extension) {
      writeStdoutLine(t('Extension "{{name}}" not found.', { name }));
      return;
    }
    if (!extension || !extension.settings || extension.settings.length === 0) {
      writeStdoutLine(
        t('Extension "{{name}}" has no settings to configure.', { name }),
      );
      return;
    }

    const workspaceDir = process.cwd();
    const settingsPathOptions = {
      workspaceDir,
      extensionDir: extension.installDir ?? extension.path,
      ...(extension.versionSlot &&
      typeof extensionManager.getWorkspaceEnvFilePath === 'function'
        ? {
            workspaceEnvFilePath: extensionManager.getWorkspaceEnvFilePath(
              extension.id,
              workspaceDir,
            ),
            userSettingsDir: extensionManager.getUserSettingsDirectory(
              extension.name,
            ),
          }
        : {}),
    };
    const userSettings = await getScopedEnvContents(
      extension.config,
      extension.id,
      ExtensionSettingScope.USER,
      settingsPathOptions,
    );
    const workspaceSettings = await getScopedEnvContents(
      extension.config,
      extension.id,
      ExtensionSettingScope.WORKSPACE,
      settingsPathOptions,
    );
    const mergedSettings = { ...userSettings, ...workspaceSettings };

    writeStdoutLine(t('Settings for "{{name}}":', { name }));
    for (const setting of extension.settings) {
      const value = mergedSettings[setting.envVar];
      let displayValue: string;
      let scopeInfo = '';

      if (workspaceSettings[setting.envVar] !== undefined) {
        scopeInfo = ' ' + t('(workspace)');
      } else if (userSettings[setting.envVar] !== undefined) {
        scopeInfo = ' ' + t('(user)');
      }

      if (value === undefined) {
        displayValue = t('[not set]');
      } else if (setting.sensitive) {
        displayValue = t('[value stored in keychain]');
      } else {
        displayValue = value;
      }
      writeStdoutLine(`
- ${setting.name} (${setting.envVar})`);
      writeStdoutLine(`  ${t('Description:')} ${setting.description}`);
      writeStdoutLine(`  ${t('Value:')} ${displayValue}${scopeInfo}`);
    }
  },
};

// --- SETTINGS COMMAND ---
export const settingsCommand: CommandModule = {
  command: 'settings <command>',
  describe: t('Manage extension settings.'),
  builder: (yargs) =>
    yargs
      .command(setCommand)
      .command(listCommand)
      .demandCommand(1, t('You need to specify a command (set or list).'))
      .version(false),
  handler: () => {
    // This handler is not called when a subcommand is provided.
    // Yargs will show the help menu.
  },
};
