/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import {
  inspectMod,
  MOD_HOST_NAMES,
  type ModHostName,
  type ModReport,
  type ModSupport,
} from '@qwen-code/qwen-code-core/mods/inspect.js';
import { loadSettings } from '../../config/settings.js';
import { t } from '../../i18n/index.js';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { stripUnsafeCharacters } from '../../ui/utils/textUtils.js';

const HOST_LABELS: Record<ModHostName, string> = {
  terminal: 'Terminal',
  headless: 'Headless',
  webShell: 'Web Shell',
};

function table(title: string, rows: readonly ModSupport[]): string[] {
  const width = Math.max(
    title.length,
    ...rows.map(({ name }) => name.length + 2),
  );
  const line = (first: string, cells: readonly string[]) =>
    [first.padEnd(width), ...cells.map((cell) => cell.padEnd(9))]
      .join('  ')
      .trimEnd();
  return [
    line(
      title,
      MOD_HOST_NAMES.map((host) => HOST_LABELS[host]),
    ),
    ...rows.map(({ name, runs, isUnknown }) =>
      line(`  ${name}`, [
        ...MOD_HOST_NAMES.map((host) => (runs[host] ? 'yes' : 'no')),
        ...(isUnknown ? ['unknown name'] : []),
      ]),
    ),
  ];
}

export function formatModReport(report: ModReport): string {
  const { name, hooks, calls, refusedOn, dependencies } = report;
  return stripUnsafeCharacters(
    [
      `Mod "${name}" loads.`,
      '',
      ...(hooks.length ? table('Hooks', hooks) : ['It registers no hooks.']),
      '',
      ...(calls.length
        ? table('Calls', calls)
        : ['No $ calls were found in its source.']),
      ...(refusedOn.length
        ? [
            '',
            `Your unsupportedEvents setting refuses it in: ${refusedOn.map((host) => HOST_LABELS[host]).join(', ')}`,
          ]
        : []),
      ...(dependencies.length
        ? ['', `Needs, not checked here: ${dependencies.join(', ')}`]
        : []),
      '',
      'no: Qwen Code skips the hook, and the call fails.',
      'No hook ran for this report. Calls are read from the source, so those in',
      'minified code or through another name than $ are missing.',
    ].join('\n'),
  );
}

export async function handleValidate(directory: string): Promise<void> {
  try {
    const settings = loadSettings();
    const report = await inspectMod(directory, [
      settings.systemDefaults.settings.pluginConfigs,
      settings.user.settings.pluginConfigs,
      settings.system.settings.pluginConfigs,
    ]);
    if (!report) {
      writeStderrLine(
        `${directory} has no Mod: its hooks manifest names no "modules".`,
      );
      process.exit(1);
      return;
    }
    writeStdoutLine(formatModReport(report));
  } catch (error) {
    writeStderrLine(
      stripUnsafeCharacters(
        `This Mod does not load: ${getErrorMessage(error)}`,
      ),
    );
    process.exit(1);
  }
}

export const validateCommand: CommandModule = {
  command: 'validate <path>',
  describe: t(
    'Checks the Mod in a local extension and lists what runs in Qwen Code.',
  ),
  builder: (yargs) =>
    yargs.positional('path', {
      describe: t('The directory of the extension.'),
      type: 'string',
    }),
  handler: async (argv) => {
    await handleValidate(argv['path'] as string);
  },
};
