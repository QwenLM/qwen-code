/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import { HooksConfigSource } from '@qwen-code/qwen-code-core/hooks/types.js';
import { SettingScope } from '../../config/settings.js';
import {
  addDisabledEntry,
  collectManagedHooks,
  ownDisabledHookEntries,
  removableDisabledHookEntries,
  readDisabledEntries,
  readRawDisabledEntries,
  removeDisabledEntriesFromSettings,
  scopesStillDisabling,
  writeDisableAllHooks,
  writeDisabledEntries,
} from '../../config/hook-management.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  disabledScopeLabel,
  failWith,
  loadHookSettings,
  requireTarget,
  runWrite,
  sanitizeText,
  scopeLabel,
  switchScope,
} from './common.js';

export interface DisableArgs {
  target?: string;
  scope?: string;
  broken?: boolean;
  all?: boolean;
}

export interface EnableArgs {
  target?: string;
  scope?: string;
  all?: boolean;
}

export function handleDisable(argv: DisableArgs): void {
  const selected = [argv.target !== undefined, argv.broken, argv.all].filter(
    Boolean,
  );
  if (selected.length > 1) {
    failWith('choose only one of a target, --broken, or --all.');
  }
  const settings = loadHookSettings();
  const scope = switchScope(argv.scope, settings);
  const label = scopeLabel(scope);

  if (argv.all) {
    runWrite(() => writeDisableAllHooks(settings, scope, true));
    writeStdoutLine(`disableAllHooks set to true in ${label} settings.`);
    if (scope === SettingScope.Workspace && !settings.isTrusted) {
      writeStdoutLine(
        'Workspace is untrusted: workspace settings are saved, but they do not take effect until this folder is trusted.',
      );
    } else if (settings.merged.disableAllHooks !== true) {
      writeStdoutLine('Another scope overrides disableAllHooks with false.');
    }
    return;
  }

  const { hooks } = collectManagedHooks(settings);
  const existing = readRawDisabledEntries(settings, scope);

  if (argv.broken) {
    const brokenCandidates =
      scope === SettingScope.Workspace
        ? hooks.filter(
            (hook) =>
              hook.scope === SettingScope.Workspace &&
              hook.health.status === 'broken',
          )
        : hooks.filter((hook) => hook.health.status === 'broken');
    const brokenKeys = [...new Set(brokenCandidates.map((hook) => hook.key))];
    if (brokenKeys.length === 0) {
      if (
        scope === SettingScope.Workspace &&
        hooks.some((hook) => hook.health.status === 'broken')
      ) {
        failWith(
          'workspace hooks.disabled only applies to workspace hooks; use --scope user for user or system hooks.',
        );
      }
      writeStdoutLine('No broken hooks found.');
      return;
    }
    const disabledNow = readDisabledEntries(settings, scope);
    // Decide per row, not per key: a same-key sibling disabled by its own name
    // does not disable this row, and only the keys actually added are written
    // and reported.
    const added = [
      ...new Set(
        brokenCandidates
          .filter(
            (hook) =>
              !ownDisabledHookEntries(hook).some((entry) =>
                disabledNow.includes(entry),
              ),
          )
          .map((hook) => hook.key),
      ),
    ];
    if (added.length === 0) {
      writeStdoutLine(
        `All ${brokenKeys.length} broken hook(s) are already disabled in ${label} settings.`,
      );
      return;
    }
    let next = existing;
    for (const key of added) next = addDisabledEntry(next, key);
    runWrite(() => writeDisabledEntries(settings, scope, next));
    writeStdoutLine(
      `Disabled ${added.length} broken hook(s) in ${label} settings:`,
    );
    for (const key of added) writeStdoutLine(`  ${sanitizeText(key)}`);
    if (scope === SettingScope.Workspace && !settings.isTrusted) {
      writeStdoutLine(
        'Workspace is untrusted: workspace settings are saved, but they do not take effect until this folder is trusted.',
      );
    }
    return;
  }

  if (argv.target === undefined || argv.target === '') {
    failWith('a target is required, or use --broken or --all.');
  }
  const hook = requireTarget(hooks, argv.target);
  if (
    scope === SettingScope.Workspace &&
    !hooks.some(
      (candidate) =>
        candidate.key === hook.key &&
        candidate.source === HooksConfigSource.Project,
    )
  ) {
    failWith(
      'workspace hooks.disabled only applies to workspace hooks; use --scope user for user or system hooks.',
    );
  }
  // The key addresses every definition sharing it, so only report "already
  // disabled" when each of those rows is disabled by its own key or name.
  const disabledNow = readDisabledEntries(settings, scope);
  if (
    hooks
      .filter(
        (candidate) =>
          candidate.key === hook.key &&
          (scope !== SettingScope.Workspace ||
            candidate.scope === SettingScope.Workspace),
      )
      .every((candidate) =>
        ownDisabledHookEntries(candidate).some((entry) =>
          disabledNow.includes(entry),
        ),
      )
  ) {
    writeStdoutLine(
      `Already disabled in ${label} settings: ${sanitizeText(hook.key)}`,
    );
    return;
  }
  runWrite(() =>
    writeDisabledEntries(settings, scope, addDisabledEntry(existing, hook.key)),
  );
  writeStdoutLine(
    `Added ${sanitizeText(hook.key)} to hooks.disabled in ${label} settings.`,
  );
}

export function handleEnable(argv: EnableArgs): void {
  if (argv.all && argv.target !== undefined) {
    failWith('choose either a target or --all, not both.');
  }
  const settings = loadHookSettings();
  const scope = switchScope(argv.scope, settings);
  const label = scopeLabel(scope);

  if (argv.all) {
    runWrite(() => writeDisableAllHooks(settings, scope, false));
    writeStdoutLine(`disableAllHooks set to false in ${label} settings.`);
    if (scope === SettingScope.Workspace && !settings.isTrusted) {
      writeStdoutLine(
        'Workspace is untrusted: workspace settings are saved, but they do not take effect until this folder is trusted.',
      );
    } else if (settings.merged.disableAllHooks === true) {
      writeStdoutLine('Another scope still sets disableAllHooks: true.');
    }
    return;
  }

  if (argv.target === undefined || argv.target === '') {
    failWith('a target is required, or use --all.');
  }
  const { hooks, candidates } = collectManagedHooks(settings);
  const hook = requireTarget(hooks, argv.target);
  // This command cannot enumerate extension/session hooks, so a name entry may
  // be the only thing keeping one of them disabled: prune the key form only.
  const removable = removableDisabledHookEntries(candidates, hook, false);
  const matched = removable.some((entry) =>
    readDisabledEntries(settings, scope).includes(entry),
  );
  runWrite(() => removeDisabledEntriesFromSettings(settings, scope, removable));
  writeStdoutLine(
    matched
      ? `Removed ${sanitizeText(hook.key)} from hooks.disabled in ${label} settings.`
      : `No matching entry for ${sanitizeText(hook.key)} was found in hooks.disabled in ${label} settings.`,
  );
  if (
    hook.name !== undefined &&
    hook.name !== '' &&
    readDisabledEntries(settings, scope).includes(hook.name)
  ) {
    writeStdoutLine(
      `Kept the name entry ${sanitizeText(hook.name)} in hooks.disabled: it may also disable extension or session hooks this command cannot see.`,
    );
  }
  const remaining = scopesStillDisabling(settings, hook);
  if (remaining.length > 0) {
    writeStdoutLine(
      `Still disabled by hooks.disabled in: ${remaining.map(disabledScopeLabel).join(', ')}.`,
    );
  }
  if (settings.merged.disableAllHooks === true) {
    writeStdoutLine('All hooks are still disabled by disableAllHooks: true.');
  }
  if (hook.disabledByConfig) {
    writeStdoutLine(
      'Still disabled by "enabled": false in its definition; edit settings.json to re-enable it.',
    );
  }
}

const scopeOption = {
  alias: 's',
  type: 'string' as const,
  describe: 'Settings scope to write',
  choices: ['user', 'workspace'],
  default: 'user',
};

export const disableCommand: CommandModule<unknown, DisableArgs> = {
  command: 'disable [target]',
  describe: 'Disable one hook, every broken hook, or all hooks',
  builder: (yargs: Argv) =>
    yargs
      .positional('target', {
        type: 'string',
        describe: 'Hook key, unique key prefix, or hook name',
      })
      .option('scope', scopeOption)
      .option('broken', {
        type: 'boolean',
        describe: 'Disable every hook whose health is broken',
        default: false,
      })
      .option('all', {
        type: 'boolean',
        describe: 'Set disableAllHooks: true',
        default: false,
      }),
  handler: (argv) => {
    handleDisable(argv);
  },
};

export const enableCommand: CommandModule<unknown, EnableArgs> = {
  command: 'enable [target]',
  describe: 'Re-enable one hook, or clear disableAllHooks',
  builder: (yargs: Argv) =>
    yargs
      .positional('target', {
        type: 'string',
        describe: 'Hook key, unique key prefix, or hook name',
      })
      .option('scope', scopeOption)
      .option('all', {
        type: 'boolean',
        describe: 'Set disableAllHooks: false',
        default: false,
      }),
  handler: (argv) => {
    handleEnable(argv);
  },
};
