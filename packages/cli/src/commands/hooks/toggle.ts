/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import {
  addDisabledEntry,
  collectManagedHooks,
  readDisabledEntries,
  removeDisabledEntries,
  scopesStillDisabling,
  writeDisableAllHooks,
  writeDisabledEntries,
} from '../../config/hook-management.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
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
  const settings = loadHookSettings();
  const scope = switchScope(argv.scope);
  const label = scopeLabel(scope);

  if (argv.all) {
    runWrite(() => writeDisableAllHooks(settings, scope, true));
    writeStdoutLine(
      `All hooks disabled (disableAllHooks: true in ${label} settings).`,
    );
    return;
  }

  const { hooks } = collectManagedHooks(settings);
  const existing = readDisabledEntries(settings, scope);

  if (argv.broken) {
    const broken = hooks.filter((hook) => hook.health.status === 'broken');
    if (broken.length === 0) {
      writeStdoutLine('No broken hooks found.');
      return;
    }
    let next = existing;
    for (const hook of broken) next = addDisabledEntry(next, hook.key);
    runWrite(() => writeDisabledEntries(settings, scope, next));
    writeStdoutLine(
      `Disabled ${broken.length} broken hook(s) in ${label} settings:`,
    );
    for (const hook of broken) writeStdoutLine(`  ${sanitizeText(hook.key)}`);
    return;
  }

  if (argv.target === undefined || argv.target === '') {
    failWith('a target is required, or use --broken or --all.');
  }
  const hook = requireTarget(hooks, argv.target);
  runWrite(() =>
    writeDisabledEntries(settings, scope, addDisabledEntry(existing, hook.key)),
  );
  writeStdoutLine(
    `Added ${sanitizeText(hook.key)} to hooks.disabled in ${label} settings.`,
  );
}

export function handleEnable(argv: EnableArgs): void {
  const settings = loadHookSettings();
  const scope = switchScope(argv.scope);
  const label = scopeLabel(scope);

  if (argv.all) {
    runWrite(() => writeDisableAllHooks(settings, scope, false));
    writeStdoutLine(`disableAllHooks set to false in ${label} settings.`);
    if (settings.merged.disableAllHooks === true) {
      writeStdoutLine('Another scope still sets disableAllHooks: true.');
    }
    return;
  }

  if (argv.target === undefined || argv.target === '') {
    failWith('a target is required, or use --all.');
  }
  const { hooks } = collectManagedHooks(settings);
  const hook = requireTarget(hooks, argv.target);
  const existing = readDisabledEntries(settings, scope);
  const drop = hook.name !== undefined ? [hook.key, hook.name] : [hook.key];
  runWrite(() =>
    writeDisabledEntries(
      settings,
      scope,
      removeDisabledEntries(existing, drop),
    ),
  );
  writeStdoutLine(
    `Removed ${sanitizeText(hook.key)} from hooks.disabled in ${label} settings.`,
  );
  const remaining = scopesStillDisabling(settings, hook);
  if (remaining.length > 0) {
    writeStdoutLine(
      `Still disabled by hooks.disabled in: ${remaining.map(scopeLabel).join(', ')}.`,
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
