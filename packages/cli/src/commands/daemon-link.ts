/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import {
  readDaemonDiscoveries,
  resolveDaemonDiscoveryDir,
} from '../serve/daemon-discovery.js';
import type * as GrantStoreModule from '../serve/daemon-link-grants.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';

interface TargetArgs {
  port?: number;
}

interface RevokeArgs extends TargetArgs {
  label: string;
}

interface GrantArgs extends RevokeArgs {
  workspace?: string[];
}

type GrantStore = typeof GrantStoreModule;

async function run(
  port: number | undefined,
  action: (store: GrantStore, filePath: string) => Promise<void>,
): Promise<void> {
  ignoreBrokenPipe();
  try {
    if (
      port !== undefined &&
      (!Number.isInteger(port) || port < 1 || port > 65535)
    ) {
      throw new Error('--port must be an integer from 1 to 65535.');
    }
    const discoveryDir = resolveDaemonDiscoveryDir();
    const { entries } = readDaemonDiscoveries(discoveryDir);
    const candidates =
      port === undefined
        ? entries
        : entries.filter(({ record }) => record.port === port);
    if (candidates.length === 0) {
      throw new Error(
        port === undefined
          ? 'No daemon is registered in this runtime directory. Start one with `qwen serve`.'
          : `No daemon is registered on port ${port} in this runtime directory.`,
      );
    }
    if (candidates.length > 1) {
      throw new Error(
        port === undefined
          ? 'More than one daemon is registered. Pass --port to select one.'
          : `More than one daemon discovery record matches port ${port}.`,
      );
    }
    const store = await import('../serve/daemon-link-grants.js');
    const filePath = store.daemonLinkGrantsPath(
      candidates[0]!.record,
      discoveryDir,
    );
    await action(store, filePath);
  } catch (error) {
    writeStderrLine(
      `qwen daemon link: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

const grantCommand: CommandModule<unknown, GrantArgs> = {
  command: 'grant <label>',
  describe:
    'Let another daemon start sub-sessions here; prints the secret once',
  builder: (yargs: Argv) =>
    yargs
      .positional('label', {
        type: 'string',
        demandOption: true,
        describe: 'A name for the daemon this grant is for',
      })
      .option('workspace', {
        type: 'string',
        array: true,
        nargs: 1,
        describe:
          'A workspace path or id the grant reaches; repeat for more. Default: every trusted workspace',
      })
      .check(({ workspace }) => {
        if (
          workspace !== undefined &&
          (workspace.length === 0 || workspace.some((entry) => !entry.trim()))
        ) {
          throw new Error('--workspace requires a non-empty path or id.');
        }
        return true;
      }) as Argv<GrantArgs>,
  handler: (argv) =>
    run(argv.port, async ({ createDaemonLinkGrant }, filePath) => {
      const { grant, secret } = await createDaemonLinkGrant(
        filePath,
        argv.label,
        argv.workspace,
      );
      writeStderrLine(
        `Granted "${grant.label}" (${grant.workspaces?.join(', ') ?? 'every trusted workspace'}). Give this secret to the other daemon's operator; it is not shown again:`,
      );
      writeStdoutLine(secret);
    }),
};

const revokeCommand: CommandModule<unknown, RevokeArgs> = {
  command: 'revoke <label>',
  describe: 'Revoke a grant; its next request is refused',
  builder: (yargs: Argv) =>
    yargs.positional('label', {
      type: 'string',
      demandOption: true,
      describe: 'The grant to revoke',
    }) as Argv<RevokeArgs>,
  handler: (argv) =>
    run(argv.port, async ({ revokeDaemonLinkGrant }, filePath) => {
      if (!(await revokeDaemonLinkGrant(filePath, argv.label))) {
        throw new Error(`no grant is labelled "${argv.label}".`);
      }
      writeStdoutLine(`Revoked "${argv.label}".`);
    }),
};

const listCommand: CommandModule<unknown, TargetArgs> = {
  command: 'list',
  describe: 'List the grants other daemons hold',
  handler: (argv) =>
    run(argv.port, async ({ readDaemonLinkGrants }, filePath) => {
      const grants = await readDaemonLinkGrants(filePath);
      if (grants.length === 0) {
        writeStdoutLine('No grants.');
        return;
      }
      for (const grant of grants) {
        writeStdoutLine(
          `${grant.label}  created ${grant.createdAt}  ${grant.workspaces?.join(', ') ?? 'every trusted workspace'}`,
        );
      }
    }),
};

export const daemonLinkCommand: CommandModule = {
  command: 'link',
  describe: 'Manage the grants that let other daemons start sub-sessions here',
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        nargs: 1,
        describe: 'Daemon port; required when more than one is registered',
      })
      .command(grantCommand)
      .command(revokeCommand)
      .command(listCommand)
      .demandCommand(1, 'You need at least one command before continuing.'),
  handler: () => {},
};
