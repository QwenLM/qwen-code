/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Writable } from 'node:stream';
import type { CommandModule } from 'yargs';
import {
  inspectMod,
  MOD_HOST_NAMES,
  type ModHostName,
  type ModReport,
  type ModSupport,
} from '@qwen-code/qwen-code-core/mods/inspect.js';
import { t } from '../../i18n/index.js';
import { sanitizeTerminalLine } from '../../ui/utils/textUtils.js';
import { getErrorMessage } from '../../utils/errors.js';
import { ignoreBrokenPipe } from '../../utils/stdioHelpers.js';

const HOST_LABELS: Record<ModHostName, string> = {
  terminal: 'Terminal',
  headless: 'Headless',
  webShell: 'Web Shell',
};
const MAX_PADDED_NAME_WIDTH = 60;

function table(title: string, rows: readonly ModSupport[]): string[] {
  const names = rows.map(({ name }) => `  ${sanitizeTerminalLine(name)}`);
  const width = names.reduce(
    (width, name) =>
      Math.max(width, Math.min(name.length, MAX_PADDED_NAME_WIDTH)),
    title.length,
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
    ...rows.map(({ runs, isUnknown }, index) =>
      line(names[index], [
        ...MOD_HOST_NAMES.map((host) => (runs[host] ? 'yes' : 'no')),
        ...(isUnknown ? ['unknown name'] : []),
      ]),
    ),
  ];
}

export function formatModReport(report: ModReport): string {
  const { name, hooks, calls, missingOptions, dependencies } = report;
  return [
    `Mod "${sanitizeTerminalLine(name)}" loads.`,
    '',
    ...(hooks.length ? table('Hooks', hooks) : ['It registers no hooks.']),
    '',
    ...(calls.length
      ? table('Calls', calls)
      : ['No $ calls were found in its source.']),
    ...(missingOptions.length
      ? ['', `Needs these options set: ${missingOptions.join(', ')}`]
      : []),
    ...(dependencies.length
      ? [
          '',
          `Needs, not checked here: ${sanitizeTerminalLine(dependencies.join(', '))}`,
        ]
      : []),
    '',
    'yes: Qwen Code supports it there. A matcher can still keep a hook from running.',
    'no: the hook is skipped; the call fails or does nothing.',
    'Ink needs the virtual history viewport for AssistantMessage and Thinking hooks.',
    'Calls are read from the source, so those in minified code or through another',
    'name than $ are missing.',
    'Your settings were not read. Mods run only in a trusted workspace with',
    'experimental.mods on.',
  ].join('\n');
}

export async function handleValidate(directory: string): Promise<void> {
  let stream: Writable = process.stderr;
  let failureMessage = 'This Mod does not load';
  let text: string;
  try {
    const report = await inspectMod(directory);
    if (report) {
      failureMessage = 'Could not format the Mod report';
      text = formatModReport(report);
      stream = process.stdout;
    } else {
      text = sanitizeTerminalLine(
        `${directory} has no Mod: its hooks manifest names no "modules".`,
      );
    }
  } catch (error) {
    text = sanitizeTerminalLine(`${failureMessage}: ${getErrorMessage(error)}`);
  }
  if (stream === process.stderr) process.exitCode = 1;
  // `parseArguments` exits as soon as this resolves, which would cut a report
  // that a slow reader has not taken yet.
  ignoreBrokenPipe();
  await new Promise<void>((resolve, reject) => {
    stream.write(`${text}\n`, (error) =>
      error && (error as NodeJS.ErrnoException).code !== 'EPIPE'
        ? reject(error)
        : resolve(),
    );
  });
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
