/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { commandMetadata } from './command-metadata.js';
import type { Argv, CommandModule } from 'yargs';
import { listCommand } from './hooks/list.js';
import { doctorCommand } from './hooks/doctor.js';
import { disableCommand, enableCommand } from './hooks/toggle.js';
import { removeCommand } from './hooks/remove.js';

export const hooksCommand: CommandModule = {
  ...commandMetadata.hooks,
  builder: (yargs: Argv) =>
    yargs
      .command(listCommand)
      .command(doctorCommand)
      .command(disableCommand)
      .command(enableCommand)
      .command(removeCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  // demandCommand(1) requires a subcommand; yargs shows help without one.
  handler: () => {},
};
