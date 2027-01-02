/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import type { AppPlugin } from '@qwen-code/cli';
import { serveCommandMetadata } from '@qwen-code/serve/support/commands/serve-command-metadata.js';
import { FALLBACK_INSTALL } from './legacy-argv.js';

type CommandDeclaration = Pick<AppPlugin, 'getTerminalCommands'>;

function createDeclaredCommand(
  {
    command,
    describe,
    aliases,
  }: { command: string; describe: string; aliases?: readonly string[] },
  explanation: string,
): Command {
  const cmd = new Command(command)
    .description(describe)
    .allowUnknownOption()
    .allowExcessArguments()
    .helpOption(false)
    .action(() => {
      process.stderr.write(`${explanation}\n`);
      process.exitCode = 1;
    });
  if (aliases?.length) {
    cmd.aliases([...aliases]);
  }
  return cmd;
}

// main.ts runs `serve` and `daemon` before the kernel starts, so these list
// them in the help and are reached only when an option precedes the name.
const { serve, daemon, channel } = serveCommandMetadata;
const mustComeFirst = (name: string) =>
  `Put \`${name}\` first: \`qwen ${name} [options]\`.`;

const legacySubcommandNotSupported = (name: string, replacement?: string) =>
  replacement
    ? `\`qwen ${name}\` is not supported in this version yet. ${replacement} To keep using the 0.x command, run with \`--engine=legacy\` or install the 0.x release: ${FALLBACK_INSTALL}`
    : `\`qwen ${name}\` is not supported in this version yet. To keep using it, run with \`--engine=legacy\` or install the 0.x release: ${FALLBACK_INSTALL}`;

const LEGACY_LOCAL_COMMANDS: ReadonlyArray<{
  readonly command: string;
  readonly aliases?: readonly string[];
  readonly describe: string;
  readonly replacement?: string;
}> = [
  {
    command: 'sessions',
    describe: 'Manage sessions (use --list-sessions / --resume in 1.x)',
    replacement:
      'Use `qwen --list-sessions`, `qwen --resume`, or `qwen --delete-session` instead.',
  },
  {
    command: 'extensions',
    aliases: ['extension'],
    describe: 'Manage extensions (use `qwen plugins` in 1.x)',
    replacement: 'Use `qwen plugins` instead.',
  },
  {
    command: 'worker',
    describe: 'Manage Personal NAT Worker (not supported yet)',
  },
  {
    command: 'review',
    describe: 'Run code review CLI subcommands (not supported yet)',
  },
  {
    command: 'autofix-pr',
    describe: 'Run PR autofix workflow (not supported yet)',
  },
  {
    command: 'auth',
    describe: 'Configure authentication (not supported yet)',
  },
  {
    command: 'attach',
    describe: 'Attach to a running serve instance (not supported yet)',
  },
  {
    command: 'backup',
    describe: 'Back up and restore Qwen data (not supported yet)',
  },
  {
    command: 'batch',
    describe: 'Run DashScope Batch API jobs (not supported yet)',
  },
  {
    command: 'board',
    describe: 'Manage agent boards (not supported yet)',
  },
  {
    command: 'memory',
    describe: 'Import external memories (not supported yet)',
  },
  {
    command: 'sandbox',
    describe: 'Inspect or run sandbox confinement (not supported yet)',
  },
];

export function createCommandDeclarations(): readonly CommandDeclaration[] {
  return [
    {
      getTerminalCommands: () => [
        createDeclaredCommand(serve, mustComeFirst('serve')),
        createDeclaredCommand(daemon, mustComeFirst('daemon')),
        // `qwen serve` also reaches this one, when it starts a channel worker
        // for channels named in settings.
        createDeclaredCommand(
          {
            ...channel,
            describe: 'Manage messaging channels (not supported yet)',
          },
          `\`qwen channel\` is not supported in this version yet. To keep using it, install the 0.x release: ${FALLBACK_INSTALL}`,
        ),
        ...LEGACY_LOCAL_COMMANDS.map((entry) =>
          createDeclaredCommand(
            entry,
            legacySubcommandNotSupported(entry.command, entry.replacement),
          ),
        ),
      ],
    },
  ];
}
