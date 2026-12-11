/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import type { ManagedHook } from '../../config/hook-management.js';
import {
  escapeShellArg,
  getShellConfiguration,
} from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import {
  hookToJson,
  listManagedHooks,
  sanitizeText,
  scopeLabel,
} from './common.js';

export interface DoctorArgs {
  json?: boolean;
}

function findings(hooks: readonly ManagedHook[]): ManagedHook[] {
  return hooks.filter((hook) => hook.health.status !== 'ok');
}

/** The command a user can paste to silence one broken hook. */
function disableSuggestion(hook: ManagedHook): string {
  return `qwen hooks disable ${escapeShellArg(sanitizeText(hook.key), getShellConfiguration().shell)}`;
}

export function handleDoctor(argv: DoctorArgs): void {
  const { hooks, disableAllHooks } = listManagedHooks();
  const found = findings(hooks);
  const broken = found.filter((hook) => hook.health.status === 'broken');
  const warning = found.filter((hook) => hook.health.status === 'warning');

  if (argv.json) {
    writeStdoutLine(
      JSON.stringify({
        total: hooks.length,
        broken: broken.length,
        warning: warning.length,
        disableAllHooks,
        findings: found.map((hook) => ({
          ...hookToJson(hook, disableAllHooks),
          disableCommand:
            hook.health.status === 'broken' ? disableSuggestion(hook) : null,
        })),
      }),
    );
    return;
  }

  writeStdoutLine(
    `Hooks: ${hooks.length} configured, ${broken.length} broken, ${warning.length} warning.`,
  );
  if (found.length === 0) {
    writeStdoutLine('No problems found.');
    return;
  }
  for (const hook of found) {
    writeStdoutLine(
      `[${hook.health.status}] ${sanitizeText(hook.key)}  ${scopeLabel(hook.scope)} · ${hook.eventName}`,
    );
    writeStdoutLine(`  ${sanitizeText(hook.health.message ?? '')}`);
    if (hook.health.status === 'broken') {
      writeStdoutLine(`  disable: ${disableSuggestion(hook)}`);
    }
  }
  if (broken.length > 0) {
    writeStdoutLine('Disable every broken hook: qwen hooks disable --broken');
  }
}

export const doctorCommand: CommandModule<unknown, DoctorArgs> = {
  command: 'doctor',
  describe: 'Report hook health problems and how to disable them',
  builder: (yargs: Argv) =>
    yargs.option('json', {
      type: 'boolean',
      describe: 'Output the report as one JSON object',
      default: false,
    }),
  // The report is the deliverable: findings must not fail a pipeline.
  handler: (argv) => {
    handleDoctor(argv);
  },
};
