/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  commandArgument,
  hookAttributeLine,
  hookToJson,
  listManagedHooks,
  loadHookSettings,
  sanitizeText,
  terminalSafeJson,
} from './common.js';

export interface ListArgs {
  broken?: boolean;
  json?: boolean;
}

export function handleList(argv: ListArgs): void {
  const settings = loadHookSettings();
  const { hooks, disableAllHooks, trusted } = listManagedHooks(settings);
  const rows = argv.broken
    ? hooks.filter((hook) => hook.health.status !== 'ok')
    : hooks;

  if (argv.json) {
    for (const hook of rows) {
      writeStdoutLine(
        terminalSafeJson(hookToJson(hook, disableAllHooks, trusted)),
      );
    }
    if (!trusted) {
      writeStderrLine(
        'Workspace is untrusted: its hooks are listed but do not run.',
      );
    }
    return;
  }

  if (rows.length === 0) {
    writeStdoutLine(
      argv.broken
        ? 'No broken or warning hooks found.'
        : 'No hooks configured in settings.',
    );
    // The footnotes describe the whole configuration, not the filtered rows,
    // so an empty --broken result in an untrusted folder must still say the
    // repository hooks do not run (the JSON branch always does).
    if (disableAllHooks) {
      writeStdoutLine('All hooks are disabled by disableAllHooks.');
    }
    if (!trusted) {
      writeStdoutLine(
        'Workspace is untrusted: its hooks are listed but do not run.',
      );
    }
    return;
  }

  for (const hook of rows) {
    writeStdoutLine(
      commandArgument(hook.key) ??
        '[hook key cannot be safely pasted; use --json or edit settings.json]',
    );
    writeStdoutLine(
      `  ${hookAttributeLine(hook, disableAllHooks, trusted, settings)} — ${sanitizeText(hook.displayText)}`,
    );
  }
  writeStdoutLine(
    `${rows.length} hook(s)${argv.broken ? ' with findings' : ''}.`,
  );
  if (disableAllHooks) {
    writeStdoutLine('All hooks are disabled by disableAllHooks.');
  }
  if (!trusted) {
    writeStdoutLine(
      'Workspace is untrusted: its hooks are listed but do not run.',
    );
  }
}

export const listCommand: CommandModule<unknown, ListArgs> = {
  command: 'list',
  describe: 'List configured hooks with their key, state and health',
  builder: (yargs: Argv) =>
    yargs
      .option('broken', {
        type: 'boolean',
        describe: 'Show only hooks with a broken or warning health status',
        default: false,
      })
      .option('json', {
        type: 'boolean',
        describe: 'Output as JSON Lines',
        default: false,
      }),
  handler: (argv) => {
    handleList(argv);
  },
};
