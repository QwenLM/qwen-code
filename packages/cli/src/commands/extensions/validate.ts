/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Writable } from 'node:stream';
import type { CommandModule } from 'yargs';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/envVarResolver';
import {
  inspectMod,
  MOD_HOST_NAMES,
  type ModHostName,
  type ModReport,
  type ModSupport,
} from '@qwen-code/qwen-code-core/mods/inspect.js';
import {
  getHomeEnvFallbackVars,
  readSettingsSnapshot,
} from '@qwen-code/settings/config/settings.js';
import { ignoreBrokenPipe } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { t } from '../../i18n/index.js';
import { getErrorMessage } from '../../utils/errors.js';
import { stripUnsafeCharacters } from '../../ui/utils/textUtils.js';

const HOST_LABELS: Record<ModHostName, string> = {
  terminal: 'OpenTUI / Ink viewport',
  inkScrollback: 'Ink scrollback',
  headless: 'Headless',
  webShell: 'Web Shell (legacy ACP)',
};

function table(title: string, rows: readonly ModSupport[]): string[] {
  const labels = MOD_HOST_NAMES.map((host) => HOST_LABELS[host]);
  const width = Math.max(
    title.length,
    ...rows.map(({ name }) => name.length + 2),
  );
  const line = (first: string, cells: readonly string[]) =>
    [
      first.padEnd(width),
      ...cells.map((cell, index) => cell.padEnd(labels[index]?.length ?? 0)),
    ]
      .join('  ')
      .trimEnd();
  return [
    line(title, labels),
    ...rows.map(({ name, runs, isUnknown }) =>
      line(`  ${name}`, [
        ...MOD_HOST_NAMES.map((host) => (runs[host] ? 'yes' : 'no')),
        ...(isUnknown ? ['unknown name'] : []),
      ]),
    ),
  ];
}

const allHostsRefuse = (report: ModReport) =>
  report.refusedOn.length === MOD_HOST_NAMES.length;

export function formatModReport(report: ModReport): string {
  const { name, hooks, calls, refusedOn, dependencies } = report;
  return stripUnsafeCharacters(
    [
      allHostsRefuse(report)
        ? `Mod "${name}" is refused in every listed host.`
        : `Mod "${name}" loads.`,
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
      'Ink screen-reader mode uses the scrollback column. Qwen Next ACP does not load Mods.',
      'Web Shell accepts command registration during session.start. Mod command invocation is unavailable there.',
      'A prompt submitted by a Mod in Web Shell returns a drop result.',
      'yes: the host supports this hook or call. Other matcher fields still apply at runtime.',
      'No hook ran for this report. Calls are read from the source, so those in',
      'minified code or through another name than $ are missing.',
    ].join('\n'),
  );
}

export async function handleValidate(directory: string): Promise<0 | 1> {
  let message: string;
  let stream: Writable = process.stderr;
  let exitCode: 0 | 1 = 1;
  try {
    const settings = readSettingsSnapshot(process.cwd(), {
      environment: process.env,
      workspaceTrusted: false,
      tolerateUnsupportedVersion: true,
    });
    // Resolve operator options using home .env too, without using it to locate policy files.
    const fallback = getHomeEnvFallbackVars();
    const scopes = [
      settings.systemDefaults,
      settings.user,
      settings.system,
    ].map(({ originalSettings }) =>
      resolveEnvVarsInObject(originalSettings.pluginConfigs, fallback),
    );
    const report = await inspectMod(directory, scopes);
    if (report) {
      message = formatModReport(report);
      stream = process.stdout;
      exitCode = allHostsRefuse(report) ? 1 : 0;
    } else {
      message = stripUnsafeCharacters(`${directory} has no supported Mod.`);
    }
  } catch (error) {
    message = stripUnsafeCharacters(
      `This Mod does not load: ${getErrorMessage(error)}`,
    );
  }
  ignoreBrokenPipe();
  await new Promise<void>((resolve, reject) => {
    stream.write(`${message}\n`, (error) =>
      error && (error as NodeJS.ErrnoException).code !== 'EPIPE'
        ? reject(error)
        : resolve(),
    );
  });
  return exitCode;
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
    process.exitCode = await handleValidate(argv['path'] as string);
  },
};
