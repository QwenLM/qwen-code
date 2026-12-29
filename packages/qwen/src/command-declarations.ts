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
  { command, describe }: { command: string; describe: string },
  explanation: string,
): Command {
  return new Command(command)
    .description(describe)
    .allowUnknownOption()
    .allowExcessArguments()
    .helpOption(false)
    .action(() => {
      process.stderr.write(`${explanation}\n`);
      process.exitCode = 1;
    });
}

// main.ts runs `serve` and `daemon` before the kernel starts, so these list
// them in the help and are reached only when an option precedes the name.
const { serve, daemon, channel } = serveCommandMetadata;
const mustComeFirst = (name: string) =>
  `Put \`${name}\` first: \`qwen ${name} [options]\`.`;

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
      ],
    },
  ];
}
