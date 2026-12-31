/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import { SettingScope } from '../../config/settings.js';
import {
  collectManagedHooks,
  disabledCleanupScopes,
  readDisabledEntries,
  removableDefinitionConflict,
  removeHookFromSettings,
} from '../../config/hook-management.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  failWith,
  loadHookSettings,
  requireTarget,
  sanitizeText,
  scopeLabel,
  switchScope,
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
  const requested =
    argv.scope === undefined ? undefined : switchScope(argv.scope, settings);
  const { candidates } = collectManagedHooks(settings);
  const pool =
    requested !== undefined
      ? candidates.filter((hook) => hook.scope === requested)
      : candidates;
  let hook = requireTarget(pool, argv.target);
  if (
    hook.scope !== SettingScope.User &&
    hook.scope !== SettingScope.Workspace
  ) {
    // Identify a system row explicitly, but let an identical user/workspace
    // definition win when it is the writable copy of the same hook.
    const writable = pool.find(
      (candidate) =>
        candidate.key === hook.key &&
        candidate.rawDefinitionKey === hook.rawDefinitionKey &&
        hook.rawDefinitionKey !== undefined &&
        (candidate.scope === SettingScope.User ||
          candidate.scope === SettingScope.Workspace),
    );
    if (!writable) {
      // A writable row sharing the key but with a different definition is
      // still removable via --scope; point at it instead of claiming the key
      // is administrator-only. Only when the user passed the full key: a
      // unique name already identifies this system row, and --scope would not
      // find that name elsewhere.
      const sameKeyWritable =
        argv.target === hook.key
          ? pool.find(
              (candidate) =>
                candidate.key === hook.key &&
                (candidate.scope === SettingScope.User ||
                  candidate.scope === SettingScope.Workspace),
            )
          : undefined;
      if (sameKeyWritable !== undefined) {
        failWith(
          'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.',
        );
      }
      failWith(
        'system hooks live in an administrator-owned settings file and cannot be removed here.',
      );
    }
    hook = writable;
  }
  const conflict = removableDefinitionConflict(pool, hook, argv.target);
  if (conflict === 'scope') {
    failWith(
      'The full key matches different hook definitions across scopes. Specify --scope user or --scope workspace, or remove by a unique hook name.',
    );
  }
  if (conflict !== undefined) {
    failWith(
      'The full key matches multiple hook definitions in this scope. Remove by a unique hook name or edit settings.json.',
    );
  }
  let saved = false;
  try {
    removeHookFromSettings(settings, hook, () => {
      saved = true;
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (saved) {
      failWith(
        `removed ${sanitizeText(hook.key)} from ${scopeLabel(hook.scope)} settings, but follow-up cleanup or reload failed: ${detail}`,
      );
    }
    failWith(detail);
  }
  writeStdoutLine(
    `Removed ${sanitizeText(hook.key)} from ${scopeLabel(hook.scope)} settings.`,
  );
  const removedName = hook.name;
  if (
    removedName !== undefined &&
    removedName !== '' &&
    disabledCleanupScopes(settings, hook.scope).some((scope) =>
      readDisabledEntries(settings, scope).includes(removedName),
    )
  ) {
    writeStdoutLine(
      `Kept the name entry ${sanitizeText(removedName)} in hooks.disabled: it may also disable extension or session hooks this command cannot see.`,
    );
  }
  if (
    collectManagedHooks(settings).candidates.some(
      (candidate) =>
        candidate.key === hook.key && candidate.scope === SettingScope.System,
    )
  ) {
    writeStdoutLine(
      'The same hook is still defined in system settings and keeps running; that file is administrator-owned.',
    );
  }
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
