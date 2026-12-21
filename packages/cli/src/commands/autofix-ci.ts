/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-ci`: deterministic helpers invoked by `/autofix-ci`, cron
// gates, and the daemon CI guard. All external git/GitHub writes flow through
// these helpers so guardrails (diff budget, protected paths, anti-skip checks,
// and remote PR deduplication) stay enforced in code.

import type { CommandModule } from 'yargs';
import {
  ciLogCommand,
  probeCommand,
  rerunCiCommand,
} from '@qwen-code/serve/support/commands/autofix-ci/probe.js';
import {
  cleanupCommand,
  prepareCommand,
  publishCommand,
  reconcileCommand,
  statusCommand,
} from '@qwen-code/serve/support/commands/autofix-ci/lifecycle.js';

export const autofixCiCommand: CommandModule = {
  command: 'autofix-ci <command>',
  describe:
    'Internal helpers used by the /autofix-ci skill (branch CI guard probe, logs, rerun, prepare, publish, reconcile, status, cleanup)',
  builder: (yargs) =>
    yargs
      .command(probeCommand)
      .command(ciLogCommand)
      .command(rerunCiCommand)
      .command(prepareCommand)
      .command(publishCommand)
      .command(reconcileCommand)
      .command(statusCommand)
      .command(cleanupCommand)
      .demandCommand(1, 'Specify an autofix-ci subcommand.')
      .strict(),
  handler: () => {
    // Subcommands handle execution.
  },
};
