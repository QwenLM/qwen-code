/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { commandMetadata } from './command-metadata.js';
import type { CommandModule, Argv } from 'yargs';
import { compactCommand } from './sessions/compact.js';
import { controllersCommand } from './sessions/controllers.js';
import { listCommand } from './sessions/list.js';
import { psCommand } from './sessions/ps.js';
import { recoverWriterCommand } from './sessions/recover-writer.js';

export const sessionsCommand: CommandModule = {
  ...commandMetadata.sessions,
  builder: (yargs: Argv) =>
    yargs
      .command(listCommand)
      .command(psCommand)
      .command(controllersCommand)
      .command(compactCommand)
      .command(recoverWriterCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  // demandCommand(1) ensures a subcommand is always required;
  // yargs automatically shows help when none is provided.
  handler: () => {},
};
