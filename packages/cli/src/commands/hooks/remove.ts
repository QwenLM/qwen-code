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
  const pool =
    requested !== undefined
      ? hooks.filter((hook) => hook.scope === requested)
      : hooks;
  let hook = requireTarget(pool, argv.target);
  if (
    hook.scope !== SettingScope.User &&
    hook.scope !== SettingScope.Workspace
  ) {
    // Identify a system row explicitly, but let an identical user/workspace
    // definition win when it is the writable copy of the same hook.
    const writable = hooks.find(
      (candidate) =>
        candidate.key === hook.key &&
        (candidate.scope === SettingScope.User ||
          candidate.scope === SettingScope.Workspace),
    );
    if (!writable) {
      failWith(
        'system hooks live in an administrator-owned settings file and cannot be removed here.',
      );
    }
    hook = writable;
  }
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
