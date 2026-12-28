/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import {
  readDaemonDiscoveries,
  resolveDaemonDiscoveryDir,
} from '../../daemon-discovery.js';
import type * as GrantStoreModule from '../../daemon-link-grants.js';
import type * as LinkStoreModule from '../../daemon-links.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';

interface TargetArgs {
  port?: number;
  sessionTransfer?: boolean;
}

interface RevokeArgs extends TargetArgs {
  label: string;
}

interface GrantArgs extends RevokeArgs {
  workspace?: string[];
}

interface AddArgs extends TargetArgs {
  name: string;
  url: string;
  allowHttp?: boolean;
}

interface RemoveArgs extends TargetArgs {
  name: string;
}

type GrantStore = typeof GrantStoreModule;
type LinkStore = typeof LinkStoreModule;

async function report(action: () => Promise<void>): Promise<void> {
  ignoreBrokenPipe();
  try {
    await action();
  } catch (error) {
    writeStderrLine(
      `qwen daemon link: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

/** The grant file of the daemon `--port` selects, or the only one. */
async function grantsFile({ port, sessionTransfer }: TargetArgs) {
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
  const store = await import('../../daemon-link-grants.js');
  const grantsPath = sessionTransfer
    ? store.sessionTransferGrantsPath
    : store.daemonLinkGrantsPath;
  return {
    store,
    filePath: grantsPath(candidates[0]!.record, discoveryDir),
  };
}

function run(
  argv: TargetArgs,
  action: (store: GrantStore, filePath: string) => Promise<void>,
): Promise<void> {
  return report(async () => {
    const { store, filePath } = await grantsFile(argv);
    await action(store, filePath);
  });
}

function withLinks(
  { sessionTransfer }: TargetArgs,
  action: (store: LinkStore, filePath: string) => Promise<void>,
) {
  return report(async () => {
    const store = await import('../../daemon-links.js');
    await action(
      store,
      sessionTransfer
        ? store.sessionTransferLinksPath()
        : store.daemonLinksPath(),
    );
  });
}

async function readSecret({ sessionTransfer }: TargetArgs): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error(
      sessionTransfer
        ? 'Pass the secret from qwen daemon link --session-transfer grant on standard input.'
        : 'Pass the secret on standard input, for example: ssh <host> qwen daemon link grant <label> | qwen daemon link add <name> <url>',
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

const grantCommand: CommandModule<unknown, GrantArgs> = {
  command: 'grant <label>',
  describe:
    'Allow sub-sessions or, with --session-transfer, receive sessions. Prints the secret once',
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
          'Workspace path or id. Repeat for more. Required for transfers, defaults to every trusted workspace for sub-sessions',
      })
      .check(({ workspace, sessionTransfer }) => {
        if (sessionTransfer && !workspace?.length) {
          throw new Error('--session-transfer grant requires --workspace.');
        }
        if (
          workspace !== undefined &&
          (workspace.length === 0 || workspace.some((entry) => !entry.trim()))
        ) {
          throw new Error('--workspace requires a non-empty path or id.');
        }
        return true;
      }) as Argv<GrantArgs>,
  handler: (argv) =>
    run(argv, async ({ createDaemonLinkGrant }, filePath) => {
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
    run(argv, async ({ revokeDaemonLinkGrant }, filePath) => {
      if (!(await revokeDaemonLinkGrant(filePath, argv.label))) {
        throw new Error(`no grant is labelled "${argv.label}".`);
      }
      writeStdoutLine(`Revoked "${argv.label}".`);
    }),
};

const addCommand: CommandModule<unknown, AddArgs> = {
  command: 'add <name> <url>',
  describe:
    'Link another daemon by its URL; reads the secret its grant printed from standard input',
  builder: (yargs: Argv) =>
    yargs
      .positional('name', {
        type: 'string',
        demandOption: true,
        describe: 'A name for the linked daemon',
      })
      .positional('url', {
        type: 'string',
        demandOption: true,
        describe: "The other daemon's URL",
      })
      .option('allow-http', {
        type: 'boolean',
        describe:
          'Allow plain HTTP off loopback for sub-sessions on trusted networks only',
      }) as Argv<AddArgs>,
  handler: (argv) =>
    withLinks(argv, async ({ addDaemonLink }, filePath) => {
      if (argv.sessionTransfer && argv.allowHttp) {
        throw new Error(
          'Session transfers require HTTPS outside loopback. Omit --allow-http.',
        );
      }
      const link = await addDaemonLink(filePath, {
        name: argv.name,
        url: argv.url,
        secret: await readSecret(argv),
        ...(argv.allowHttp ? { allowHttp: true } : {}),
      });
      writeStdoutLine(`Linked "${link.name}" (${link.url}).`);
    }),
};

const removeCommand: CommandModule<unknown, RemoveArgs> = {
  command: 'remove <name>',
  describe: 'Remove a link to another daemon',
  builder: (yargs: Argv) =>
    yargs.positional('name', {
      type: 'string',
      demandOption: true,
      describe: 'The link to remove',
    }) as Argv<RemoveArgs>,
  handler: (argv) =>
    withLinks(argv, async ({ removeDaemonLink }, filePath) => {
      if (!(await removeDaemonLink(filePath, argv.name))) {
        throw new Error(`no link is named "${argv.name}".`);
      }
      writeStdoutLine(`Removed "${argv.name}".`);
    }),
};

const listCommand: CommandModule<unknown, TargetArgs> = {
  command: 'list',
  describe:
    'List the daemons linked from here and the grants other daemons hold',
  handler: (argv) =>
    withLinks(argv, async ({ readDaemonLinks }, linksPath) => {
      const links = readDaemonLinks(linksPath);
      writeStdoutLine(links.length === 0 ? 'No links.' : 'Links:');
      for (const link of links) {
        writeStdoutLine(
          `  ${link.name}  ${link.url}  created ${link.createdAt}`,
        );
      }
      const { store, filePath } = await grantsFile(argv);
      const grants = await store.readDaemonLinkGrants(filePath);
      writeStdoutLine(grants.length === 0 ? 'No grants.' : 'Grants:');
      for (const grant of grants) {
        writeStdoutLine(
          `  ${grant.label}  created ${grant.createdAt}  ${grant.workspaces?.join(', ') ?? 'every trusted workspace'}`,
        );
      }
    }),
};

export const daemonLinkCommand: CommandModule = {
  command: 'link',
  describe:
    'Manage daemon links and grants for sub-sessions or session transfers',
  builder: (yargs: Argv) =>
    yargs
      .option('session-transfer', {
        type: 'boolean',
        describe: 'Manage separate links and grants for session transfers',
      })
      .option('port', {
        type: 'number',
        nargs: 1,
        describe: 'Daemon port; required when more than one is registered',
      })
      .command(grantCommand)
      .command(revokeCommand)
      .command(addCommand)
      .command(removeCommand)
      .command(listCommand)
      .demandCommand(1, 'You need at least one command before continuing.'),
  handler: () => {},
};
