/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import { SettingScope } from '../../config/settings.js';
import {
  collectManagedHooks,
  removeHookFromSettings,
} from '../../config/hook-management.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  failWith,
  loadHookSettings,
  requireTarget,
  runWrite,
  sanitizeText,
  scopeLabel,
} from './common.js';

export interface RemoveArgs {
  target?: string;
  scope?: string;
}

export function handleRemove(argv: RemoveArgs): void {
  if (argv.target === undefined || argv.target === '') {
    failWith('a target is required.');
  }
  const settings = loadHookSettings();
  const { hooks } = collectManagedHooks(settings);
  const requested =
    argv.scope === 'user'
      ? SettingScope.User
      : argv.scope === 'workspace'
        ? SettingScope.Workspace
        : undefined;
  // Without an explicit scope, search the two files this command can write.
  const pool = hooks.filter((hook) =>
    requested !== undefined
      ? hook.scope === requested
      : hook.scope === SettingScope.User ||
        hook.scope === SettingScope.Workspace,
  );
  const hook = requireTarget(pool, argv.target);
  runWrite(() => removeHookFromSettings(settings, hook));
  writeStdoutLine(
    `Removed ${sanitizeText(hook.key)} from ${scopeLabel(hook.scope)} settings.`,
  );
}

export const removeCommand: CommandModule<unknown, RemoveArgs> = {
  command: 'remove <target>',
  describe: 'Delete one hook from the settings file that defines it',
  builder: (yargs: Argv) =>
    yargs
      .positional('target', {
        type: 'string',
        describe: 'Hook key, unique key prefix, or hook name',
        demandOption: true,
      })
      .option('scope', {
        alias: 's',
        type: 'string',
        describe: 'Restrict the search to one settings scope',
        choices: ['user', 'workspace'],
      }),
  handler: (argv) => {
    handleRemove(argv);
  },
};
