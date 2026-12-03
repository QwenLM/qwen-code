/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import type * as GrantStoreModule from '../serve/daemon-link-grants.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';

interface GrantArgs {
  label: string;
  workspace?: string[];
}

interface RevokeArgs {
  label: string;
}

type GrantStore = typeof GrantStoreModule;

async function run(
  action: (store: GrantStore) => Promise<void>,
): Promise<void> {
  ignoreBrokenPipe();
  try {
    await action(await import('../serve/daemon-link-grants.js'));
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
        describe:
          'A workspace path or id the grant reaches; repeat for more. Default: every trusted workspace',
      }) as Argv<GrantArgs>,
  handler: (argv) =>
    run(async ({ createDaemonLinkGrant }) => {
      const { grant, secret } = await createDaemonLinkGrant(
        argv.label,
        argv.workspace ?? [],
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
    run(async ({ revokeDaemonLinkGrant }) => {
      if (!(await revokeDaemonLinkGrant(argv.label))) {
        throw new Error(`no grant is labelled "${argv.label}".`);
      }
      writeStdoutLine(`Revoked "${argv.label}".`);
    }),
};

const listCommand: CommandModule = {
  command: 'list',
  describe: 'List the grants other daemons hold',
  handler: () =>
    run(async ({ readDaemonLinkGrants }) => {
      const grants = await readDaemonLinkGrants();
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
      .command(grantCommand)
      .command(revokeCommand)
      .command(listCommand)
      .demandCommand(1, 'You need at least one command before continuing.'),
  handler: () => {},
};
