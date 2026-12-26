/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import { addAbortSignal } from 'node:stream';
import type { Argv, CommandModule } from 'yargs';
import { delay } from '@qwen-code/qwen-code-core/utils/retry.js';
import { getCliVersion } from '../utils/version.js';
import {
  PersonalWorkerAgent,
  enrollWithToken,
  pollDevicePairing,
  startDevicePairing,
} from '../worker/personal-worker-agent.js';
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
import { commandMetadata } from './command-metadata.js';

export interface ConnectPersonalWorkerOptions {
  serverUrl: string;
  roots: string[];
  displayName?: string;
  enrollmentToken?: string;
  allowShell: boolean;
  allowUnsafeRoot?: boolean;
  allowInsecureHttp?: boolean;
  configPath?: string;
  fetchImpl?: typeof fetch;
  onLog?: (message: string) => void;
  signal?: AbortSignal;
}

async function readEnrollmentToken(signal: AbortSignal): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error('Pipe the enrollment token to --token-stdin.');
  }
  let input = '';
  let bytes = 0;
  const stdin = process.stdin.setEncoding('utf8');
  for await (const chunk of addAbortSignal(signal, stdin)) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 4096) {
      throw new Error('--token-stdin input exceeds 4096 bytes.');
    }
    input += chunk;
  }
  const token = input.trim();
  if (!token) {
    throw new Error('--token-stdin requires a non-empty enrollment token.');
  }
  return token;
}

function assertPairingNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Personal worker pairing cancelled.');
  }
}

export async function connectPersonalWorker(
  options: ConnectPersonalWorkerOptions,
): Promise<PersonalWorkerConfig> {
  assertPairingNotCancelled(options.signal);
  const onLog = options.onLog ?? ((msg) => process.stdout.write(`${msg}\n`));
  const normalizedUrl = normalizeServerUrl(
    options.serverUrl,
    options.allowInsecureHttp === true,
  );
  assertPersonalWorkerShellTransportSecure(normalizedUrl, options.allowShell);
  const rawRoots = options.roots.length > 0 ? options.roots : [process.cwd()];
  const allowedRoots = await canonicalizeAllowedRoots(
    rawRoots,
    options.allowUnsafeRoot === true,
  );
  if (allowedRoots.length === 0) {
    throw new Error(
      'At least one allowed workspace root directory is required.',
    );
  }
  const clientVersion = await getCliVersion();
  const displayName = options.displayName?.trim() || os.hostname();
  assertPairingNotCancelled(options.signal);

  let nodeId: string;
  let deviceToken: string;
  let resolvedDisplayName = displayName;
  let pairingSecret = options.enrollmentToken?.trim();

  try {
    if (pairingSecret) {
      const enrolled = await enrollWithToken(normalizedUrl, pairingSecret, {
        displayName,
        clientVersion,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      });
      nodeId = enrolled.nodeId;
      deviceToken = enrolled.deviceToken;
      resolvedDisplayName = enrolled.displayName || displayName;
    } else {
      const started = await startDevicePairing(normalizedUrl, {
        displayName,
        clientVersion,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      });
      assertPairingNotCancelled(options.signal);
      pairingSecret = started.deviceCode;
      const baseOrigin = new URL(normalizedUrl).origin;
      const rawVerificationPath =
        typeof started.verificationPath === 'string' &&
        started.verificationPath.startsWith('/') &&
        !started.verificationPath.startsWith('//')
          ? started.verificationPath
          : '/personal-workers/pair';
      const candidateUrl = new URL(rawVerificationPath, `${normalizedUrl}/`);
      const verificationUrl =
        candidateUrl.origin === baseOrigin
          ? candidateUrl.toString()
          : `${normalizedUrl}/personal-workers/pair`;
      if (
        pairingSecret &&
        (verificationUrl.includes(pairingSecret) ||
          started.userCode.includes(pairingSecret))
      ) {
        throw new Error('Personal worker enrollment failed.');
      }
      onLog(`Approve this Personal Worker in your browser:`);
      onLog(`  URL:  ${verificationUrl}`);
      onLog(`  Code: ${started.userCode}`);

      const rawIntervalSeconds =
        typeof started.pollIntervalSeconds === 'number' &&
        Number.isFinite(started.pollIntervalSeconds)
          ? started.pollIntervalSeconds
          : 3;
      const pollIntervalMs = Math.min(
        60_000,
        Math.max(1_000, Math.trunc(rawIntervalSeconds * 1_000)),
      );
      let approved:
        | { nodeId: string; deviceToken: string; displayName: string }
        | undefined;
      while (!approved) {
        assertPairingNotCancelled(options.signal);
        await delay(pollIntervalMs, options.signal);
        assertPairingNotCancelled(options.signal);
        const polled = await pollDevicePairing(
          normalizedUrl,
          started.deviceCode,
          {
            fetchImpl: options.fetchImpl,
            signal: options.signal,
          },
        );
        assertPairingNotCancelled(options.signal);
        if (polled.status === 'pending') {
          continue;
        }
        if (polled.status === 'denied') {
          throw new Error('Personal worker pairing request was denied.');
        }
        if (polled.status === 'expired') {
          throw new Error('Personal worker pairing code expired.');
        }
        if (!polled.nodeId || !polled.deviceToken) {
          throw new Error(
            'Personal worker pairing approved without device credentials.',
          );
        }
        approved = {
          nodeId: polled.nodeId,
          deviceToken: polled.deviceToken,
          displayName: polled.displayName || displayName,
        };
      }
      nodeId = approved.nodeId;
      deviceToken = approved.deviceToken;
      resolvedDisplayName = approved.displayName;
    }
  } catch (error) {
    assertPairingNotCancelled(options.signal);
    if (pairingSecret && String(error).includes(pairingSecret)) {
      throw new Error('Personal worker enrollment failed.');
    }
    throw error;
  }

  assertPairingNotCancelled(options.signal);
  if (typeof deviceToken !== 'string' || typeof nodeId !== 'string') {
    throw new Error('Personal worker enrollment failed.');
  }
  deviceToken = deviceToken.trim();
  const exposesCredential = (value: string) =>
    value.includes(deviceToken) ||
    (!!pairingSecret && value.includes(pairingSecret));
  if (
    !deviceToken ||
    !nodeId.trim() ||
    exposesCredential(nodeId) ||
    (pairingSecret && deviceToken.includes(pairingSecret))
  ) {
    throw new Error('Personal worker enrollment failed.');
  }
  if (
    typeof resolvedDisplayName !== 'string' ||
    exposesCredential(resolvedDisplayName)
  ) {
    resolvedDisplayName = exposesCredential(displayName) ? nodeId : displayName;
  }
  const config: PersonalWorkerConfig = {
    version: 1,
    serverUrl: normalizedUrl,
    nodeId,
    deviceToken,
    displayName: resolvedDisplayName,
    allowedRoots,
    allowShell: options.allowShell,
    ...(options.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
  };
  const configPath = options.configPath ?? defaultPersonalWorkerConfigPath();
  await savePersonalWorkerConfig(config, configPath);
  onLog(
    `Paired personal worker "${config.displayName}" (${config.nodeId}). Config saved to ${configPath}.`,
  );
  return config;
}

export const workerCommand: CommandModule = {
  ...commandMetadata.worker,
  builder: (yargs: Argv) =>
    yargs
      .command(
        'connect',
        'Pair this machine with a Worker Gateway and save device credentials',
        (cmd) =>
          cmd
            .option('server', {
              type: 'string',
              demandOption: true,
              describe:
                'Worker Gateway base URL (https://... or loopback http://)',
            })
            .option('root', {
              type: 'array',
              string: true,
              describe: 'Allowed workspace root directory (repeatable)',
            })
            .option('name', {
              type: 'string',
              describe: 'Display name for this personal worker device',
            })
            .option('token', {
              type: 'string',
              describe:
                'One-time enrollment token (skips interactive Device Flow)',
            })
            .option('token-stdin', {
              type: 'boolean',
              describe:
                'Read a one-time enrollment token from stdin (max 4096 bytes)',
            })
            .conflicts('token-stdin', 'token')
            .option('shell', {
              type: 'boolean',
              default: true,
              describe:
                'Allow shell and terminal execution (use --no-shell for files only)',
            })
            .option('allow-unsafe-root', {
              type: 'boolean',
              default: false,
              describe: 'Permit broad roots such as home or filesystem root',
            })
            .option('allow-insecure-http', {
              type: 'boolean',
              default: false,
              describe:
                'Permit plaintext http:// for non-loopback servers (files-only)',
            })
            .option('config', {
              type: 'string',
              describe: 'Path to personal worker config file',
            })
            .option('start', {
              type: 'boolean',
              default: false,
              describe: 'Immediately start the worker after pairing completes',
            }),
        async (argv) => {
          const sig = createSignalAbortController();
          let paired = false;
          try {
            const roots = Array.isArray(argv.root)
              ? argv.root.map((entry) => String(entry))
              : [];
            const config = await connectPersonalWorker({
              serverUrl: argv.server,
              roots,
              displayName: argv.name,
              enrollmentToken: argv.tokenStdin
                ? await readEnrollmentToken(sig.signal)
                : argv.token,
              allowShell: argv.shell,
              allowUnsafeRoot: argv.allowUnsafeRoot,
              allowInsecureHttp: argv.allowInsecureHttp,
              configPath: argv.config,
              onLog: argv.tokenStdin
                ? () => process.stdout.write('Personal worker paired.\n')
                : undefined,
              signal: sig.signal,
            });
            paired = true;
            if (sig.signal.aborted) {
              process.exitCode = sig.exitCode();
              return;
            }
            if (argv.start) {
              await runWorkerAgent(config, sig.signal);
              if (sig.signal.aborted) {
                process.exitCode = sig.exitCode();
              }
            }
          } catch (error) {
            if (sig.signal.aborted) {
              if (!paired) {
                process.stderr.write('Personal worker pairing cancelled.\n');
              }
              process.exitCode = sig.exitCode();
              return;
            }
            throw error;
          } finally {
            sig.dispose();
          }
        },
      )
      .command(
        'start',
        'Start the paired Personal NAT Worker and connect outbound to Worker Gateway',
        (cmd) =>
          cmd
            .option('config', {
              type: 'string',
              describe: 'Path to personal worker config file',
            })
            .option('root', {
              type: 'array',
              string: true,
              describe: 'Override allowed workspace root directories',
            })
            .option('shell', {
              type: 'boolean',
              describe: 'Override whether shell/terminal execution is enabled',
            })
            .option('allow-unsafe-root', {
              type: 'boolean',
              default: false,
              describe: 'Permit broad roots when overriding --root',
            }),
        async (argv) => {
          const configPath = argv.config ?? defaultPersonalWorkerConfigPath();
          const loaded = await loadPersonalWorkerConfig(configPath);
          if (!loaded) {
            throw new Error(
              `No personal worker configuration found at ${configPath}. Run "qwen worker connect --server <url>" first.`,
            );
          }
          const allowedRoots =
            Array.isArray(argv.root) && argv.root.length > 0
              ? await canonicalizeAllowedRoots(
                  argv.root.map((entry) => String(entry)),
                  argv.allowUnsafeRoot === true,
                )
              : loaded.allowedRoots;
          const allowShell =
            typeof argv.shell === 'boolean' ? argv.shell : loaded.allowShell;
          const effectiveConfig: PersonalWorkerConfig = {
            ...loaded,
            allowedRoots,
            allowShell,
          };
          const sig = createSignalAbortController();
          try {
            await runWorkerAgent(effectiveConfig, sig.signal);
            if (sig.signal.aborted) {
              process.exitCode = sig.exitCode();
            }
          } catch (error) {
            if (sig.signal.aborted) {
              process.exitCode = sig.exitCode();
              return;
            }
            throw error;
          } finally {
            sig.dispose();
          }
        },
      )
      .command(
        'status',
        'Show the configured Personal NAT Worker summary without exposing credentials',
        (cmd) =>
          cmd.option('config', {
            type: 'string',
            describe: 'Path to personal worker config file',
          }),
        async (argv) => {
          const configPath = argv.config ?? defaultPersonalWorkerConfigPath();
          const loaded = await loadPersonalWorkerConfig(configPath);
          if (!loaded) {
            process.stdout.write(
              `Not connected (no config at ${configPath}).\n`,
            );
            return;
          }
          process.stdout.write(
            `${JSON.stringify(
              {
                nodeId: loaded.nodeId,
                displayName: loaded.displayName,
                serverUrl: loaded.serverUrl,
                allowedRoots: loaded.allowedRoots,
                allowShell: loaded.allowShell,
                configPath,
              },
              null,
              2,
            )}\n`,
          );
        },
      )
      .command(
        'disconnect',
        'Remove local Personal NAT Worker credentials from this machine',
        (cmd) =>
          cmd.option('config', {
            type: 'string',
            describe: 'Path to personal worker config file',
          }),
        async (argv) => {
          const configPath = argv.config ?? defaultPersonalWorkerConfigPath();
          const deleted = await deletePersonalWorkerConfig(configPath);
          process.stdout.write(
            deleted
              ? `Removed personal worker config at ${configPath}.\n`
              : `No personal worker config found at ${configPath}.\n`,
          );
        },
      )
      .demandCommand(
        1,
        'Specify a worker subcommand: connect, start, status, or disconnect.',
      )
      .strict(),
  handler: () => {},
};

function createSignalAbortController(): {
  readonly signal: AbortSignal;
  exitCode(): number;
  dispose(): void;
} {
  const controller = new AbortController();
  let code = 130;
  const onSigInt = () => {
    if (!controller.signal.aborted) {
      code = 130;
      controller.abort();
    }
  };
  const onSigTerm = () => {
    if (!controller.signal.aborted) {
      code = 143;
      controller.abort();
    }
  };
  const onParentDisconnect = () => {
    if (!controller.signal.aborted) {
      code = 0;
      controller.abort();
    }
  };
  const managedIpc = process.env['QWEN_MANAGED_WORKER_IPC'] === '1';
  if (managedIpc && !process.connected) {
    onParentDisconnect();
  }
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  if (managedIpc && process.connected) {
    process.once('disconnect', onParentDisconnect);
  }
  return {
    signal: controller.signal,
    exitCode: () => code,
    dispose: () => {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
      if (managedIpc) process.removeListener('disconnect', onParentDisconnect);
    },
  };
}

async function runWorkerAgent(
  config: PersonalWorkerConfig,
  signal: AbortSignal,
): Promise<void> {
  const clientVersion = await getCliVersion();
  const agent = new PersonalWorkerAgent({
    config,
    clientVersion,
    onLog: (msg) => process.stdout.write(`${msg}\n`),
  });
  await agent.start(signal);
}
