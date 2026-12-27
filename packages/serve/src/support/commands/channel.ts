import { serveCommandMetadata } from './serve-command-metadata.js';
import type { CommandModule, Argv } from 'yargs';
import { startCommand } from './channel/start.js';
import { stopCommand } from './channel/stop.js';
import { statusCommand } from './channel/status.js';
import { reloadCommand } from './channel/reload.js';
import { setCommand } from './channel/set.js';
import { daemonWorkerCommand } from './channel/daemon-worker.js';
import { managedChannelCommand } from './channel/managed.js';
import { managedEmailCommand } from './channel/managed-email.js';
import { managedDingtalkCommand } from './channel/managed-dingtalk.js';
import { managedGithubCommand } from './channel/managed-github.js';
import { managedWecomCommand } from './channel/managed-wecom.js';
import {
  pairingListCommand,
  pairingApproveCommand,
} from './channel/pairing.js';
import { configureWeixinCommand } from './channel/configure.js';

const pairingCommand: CommandModule = {
  command: 'pairing',
  describe: 'Manage DM and group pairing requests',
  builder: (yargs: Argv) =>
    yargs
      .command(pairingListCommand)
      .command(pairingApproveCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {},
};

export const channelCommand: CommandModule = {
  ...serveCommandMetadata.channel,
  builder: (yargs: Argv) =>
    yargs
      .command(startCommand)
      .command(daemonWorkerCommand)
      .command(managedChannelCommand)
      .command(managedEmailCommand)
      .command(managedDingtalkCommand)
      .command(managedGithubCommand)
      .command(managedWecomCommand)
      .command(stopCommand)
      .command(statusCommand)
      .command(reloadCommand)
      .command(setCommand)
      .command(pairingCommand)
      .command(configureWeixinCommand)
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {},
};
