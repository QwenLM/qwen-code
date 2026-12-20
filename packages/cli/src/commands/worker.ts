/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import type { Argv, CommandModule } from 'yargs';
import { getCliVersion } from '../utils/version.js';
import { commandMetadata } from './command-metadata.js';
import {
  assertPersonalWorkerShellTransportSecure,
  canonicalizeAllowedRoots,
  defaultPersonalWorkerConfigPath,
  deletePersonalWorkerConfig,
  loadPersonalWorkerConfig,
  normalizeServerUrl,
  savePersonalWorkerConfig,
  type PersonalWorkerConfig,
} from '../worker/personal-worker-policy.js';

interface ConnectArgs {
  server: string;
  token?: string;
  name?: string;
  root?: string[];
  shell?: boolean;
  allowUnsafeRoot?: boolean;
  allowInsecureHttp?: boolean;
  config?: string;
}

interface StartArgs {
  config?: string;
  root?: string[];
  shell?: boolean;
  allowUnsafeRoot?: boolean;
  transport?: 'auto' | 'ws' | 'http';
}

interface ConfigPathArgs {
  config?: string;
}

const connectCommand: CommandModule<object, ConnectArgs> = {
  command: 'connect',
  describe: 'Enroll this machine behind NAT as a personal Managed Agent worker',
  builder: (yargs: Argv) =>
    yargs
      .option('server', {
        type: 'string',
        demandOption: true,
        describe:
          'Managed Agent Server base URL (e.g. https://agent.example.com)',
      })
      .option('token', {
        type: 'string',
        describe:
          'Optional pre-issued one-time enrollment token (skips interactive Device Flow)',
      })
      .option('name', {
        type: 'string',
        describe: 'Display name shown in Web Shell (defaults to hostname)',
      })
      .option('root', {
        type: 'string',
        array: true,
        describe:
          'Local directory allowlist authorized for cloud access (defaults to current working directory)',
      })
      .option('shell', {
        type: 'boolean',
        default: true,
        describe:
          'Allow foreground Shell execution (pass --no-shell for file-only mode)',
      })
      .option('allow-unsafe-root', {
        type: 'boolean',
        default: false,
        describe:
          'Explicitly allow authorizing filesystem root or home directory',
      })
      .option('allow-insecure-http', {
        type: 'boolean',
        default: false,
        describe:
          'Explicitly allow plaintext http:// for non-loopback server URLs',
      })
      .option('config', {
        type: 'string',
        describe: 'Path to personal worker config file',
      }),
  handler: async (argv) => {
    const allowInsecureHttp = argv.allowInsecureHttp ?? false;
    const serverUrl = normalizeServerUrl(argv.server, allowInsecureHttp);
    const allowShell = argv.shell !== false;
    assertPersonalWorkerShellTransportSecure(serverUrl, allowShell);
    const configPath = argv.config ?? defaultPersonalWorkerConfigPath();
    const displayName = argv.name?.trim() || os.hostname();
    const rawRoots =
      argv.root && argv.root.length > 0 ? argv.root : [process.cwd()];
    const allowedRoots = await canonicalizeAllowedRoots(
      rawRoots,
      argv.allowUnsafeRoot ?? false,
    );
    const clientVersion = await getCliVersion();
    const { PersonalWorkerApiClient } = await import(
      '../worker/personal-worker-agent.js'
    );
    const api = new PersonalWorkerApiClient(serverUrl);
    let nodeId: string;
    let deviceToken: string;
    let resolvedName = displayName;

    if (argv.token) {
      const enrolled = await api.enrollWithToken({
        enrollmentToken: argv.token,
        displayName,
        platform: process.platform,
        clientVersion,
      });
      nodeId = enrolled.nodeId;
      deviceToken = enrolled.deviceToken;
      resolvedName = enrolled.displayName || displayName;
    } else {
      const started = await api.startPairing({
        displayName,
        platform: process.platform,
        clientVersion,
      });
      process.stdout.write(
        `\nPair this machine in Managed Web Shell:\n` +
          `  URL:  ${serverUrl}${started.verificationPath}\n` +
          `  Code: ${started.userCode}\n\n` +
          `Waiting for approval...\n`,
      );
      const intervalMs = Math.max(1, started.pollIntervalSeconds) * 1000;
      while (true) {
        const polled = await api.pollPairing(started.deviceCode);
        if (
          polled.status === 'approved' &&
          polled.nodeId &&
          polled.deviceToken
        ) {
          nodeId = polled.nodeId;
          deviceToken = polled.deviceToken;
          resolvedName = polled.displayName || displayName;
          break;
        }
        if (polled.status === 'denied') {
          throw new Error('Pairing request was denied.');
        }
        if (polled.status === 'expired') {
          throw new Error('Pairing code expired before approval.');
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }

    const config: PersonalWorkerConfig = {
      version: 1,
      serverUrl,
      nodeId,
      deviceToken,
      displayName: resolvedName,
      allowedRoots,
      allowShell,
      ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
    };
    await savePersonalWorkerConfig(config, configPath);
    process.stdout.write(
      `Connected personal worker "${resolvedName}" (${nodeId}).\n` +
        `Config saved to ${configPath} (mode 0600).\n` +
        `Authorized roots: ${allowedRoots.join(', ')}\n` +
        `Run "qwen worker start" to keep this device online.\n`,
    );
  },
};

const startCommand: CommandModule<object, StartArgs> = {
  command: 'start',
  describe: 'Start the outbound Personal NAT Worker daemon',
  builder: (yargs: Argv) =>
    yargs
      .option('config', {
        type: 'string',
        describe: 'Path to personal worker config file',
      })
      .option('root', {
        type: 'string',
        array: true,
        describe: 'Override authorized directory allowlist for this session',
      })
      .option('shell', {
        type: 'boolean',
        describe: 'Override Shell permission for this session',
      })
      .option('allow-unsafe-root', {
        type: 'boolean',
        default: false,
        describe:
          'Explicitly allow authorizing filesystem root or home directory',
      })
      .option('transport', {
        type: 'string',
        choices: ['auto', 'ws', 'http'] as const,
        default: 'auto' as const,
        describe:
          'Outbound transport mode: auto (WSS with automatic HTTPS long-poll fallback), ws, or http',
      }),
  handler: async (argv) => {
    const configPath = argv.config ?? defaultPersonalWorkerConfigPath();
    const loaded = await loadPersonalWorkerConfig(configPath);
    if (!loaded) {
      throw new Error(
        `No personal worker config found at ${configPath}. Run "qwen worker connect --server <url>" first.`,
      );
    }
    const allowedRoots =
      argv.root && argv.root.length > 0
        ? await canonicalizeAllowedRoots(
            argv.root,
            argv.allowUnsafeRoot ?? false,
          )
        : loaded.allowedRoots;
    const effectiveConfig: PersonalWorkerConfig = {
      ...loaded,
      allowedRoots,
      allowShell: argv.shell !== undefined ? argv.shell : loaded.allowShell,
    };
    assertPersonalWorkerShellTransportSecure(
      effectiveConfig.serverUrl,
      effectiveConfig.allowShell,
    );
    const clientVersion = await getCliVersion();
    const { PersonalWorkerAgent } = await import(
      '../worker/personal-worker-agent.js'
    );
    const agent = new PersonalWorkerAgent({
      config: effectiveConfig,
      clientVersion,
      transport: argv.transport ?? 'auto',
      onLog: (line) => process.stdout.write(`[qwen-worker] ${line}\n`),
    });
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await agent.start(controller.signal);
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      await agent.close();
    }
  },
};

const statusCommand: CommandModule<object, ConfigPathArgs> = {
  command: 'status',
  describe: 'Inspect local Personal NAT Worker configuration and policy',
  builder: (yargs: Argv) =>
    yargs.option('config', {
      type: 'string',
      describe: 'Path to personal worker config file',
    }),
  handler: async (argv) => {
    const configPath = argv.config ?? defaultPersonalWorkerConfigPath();
    const loaded = await loadPersonalWorkerConfig(configPath);
    if (!loaded) {
      process.stdout.write(`Not connected (no config at ${configPath}).\n`);
      return;
    }
    process.stdout.write(
      `Node ID:        ${loaded.nodeId}\n` +
        `Display Name:   ${loaded.displayName}\n` +
        `Server URL:     ${loaded.serverUrl}\n` +
        `Shell Allowed:  ${loaded.allowShell}\n` +
        `Allowed Roots:  ${loaded.allowedRoots.join(', ') || '(none)'}\n` +
        `Config Path:    ${configPath}\n`,
    );
  },
};

const logoutCommand: CommandModule<object, ConfigPathArgs> = {
  command: 'logout',
  describe: 'Remove saved local Personal NAT Worker credentials',
  builder: (yargs: Argv) =>
    yargs.option('config', {
      type: 'string',
      describe: 'Path to personal worker config file',
    }),
  handler: async (argv) => {
    const configPath = argv.config ?? defaultPersonalWorkerConfigPath();
    const removed = await deletePersonalWorkerConfig(configPath);
    process.stdout.write(
      removed
        ? `Removed local personal worker config at ${configPath}.\n`
        : `No personal worker config found at ${configPath}.\n`,
    );
  },
};

export const workerCommand: CommandModule = {
  ...commandMetadata.worker,
  builder: (yargs: Argv) =>
    yargs
      .command(connectCommand)
      .command(startCommand)
      .command(statusCommand)
      .command(logoutCommand)
      .demandCommand(1, 'You need at least one worker subcommand.')
      .version(false),
  handler: () => {},
};
