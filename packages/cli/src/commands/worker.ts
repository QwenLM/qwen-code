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
  addPersonalWorkerRoots,
  assertPersonalWorkerShellTransportSecure,
  canonicalizeAllowedRoots,
  deletePersonalWorkerConfig,
  isLoopbackHost,
  loadPersonalWorkerConfig,
  normalizeServerUrl,
  removePersonalWorkerRoots,
  resolveExplicitConfigPath,
  resolvePersonalWorkerConfigPath,
  resolvePhysicalConfigPath,
  resolveRawConfigPath,
  savePersonalWorkerConfig,
  type PersonalWorkerConfig,
} from '../worker/personal-worker-policy.js';
import {
  DEFAULT_SERVICE_LOG_LINES,
  getPersonalWorkerServiceStatus,
  getPersonalWorkerServiceTarget,
  installPersonalWorkerService,
  getInstalledWorkerConfigPath,
  getServiceConfigForDisconnect,
  readPersonalWorkerServiceLogs,
  resolveWorkerProgramArguments,
  restartPersonalWorkerService,
  uninstallPersonalWorkerService,
  type InstallPersonalWorkerServiceResult,
} from '../worker/personal-worker-service.js';
import {
  assertRunnerDisconnected,
  checkRunnerPairing,
} from '../worker/runner-service.js';
import { commandMetadata } from './command-metadata.js';
import { runnerCommand } from './worker-runner.js';

function shellQuoteConfigPath(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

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
  const rawConfigPath = resolveRawConfigPath(options.configPath);
  const configPath = resolvePhysicalConfigPath(rawConfigPath);
  const rawRoots = options.roots.length > 0 ? options.roots : [process.cwd()];
  const allowedRoots = await canonicalizeAllowedRoots(rawRoots, {
    allowUnsafeRoot: options.allowUnsafeRoot === true,
    configPath: rawConfigPath,
  });
  if (allowedRoots.length === 0) {
    throw new Error(
      'At least one allowed workspace root directory is required.',
    );
  }
  // A runner cannot restart with a shell-enabled or remote plaintext pairing.
  const server = new URL(normalizedUrl);
  const requireDisconnected =
    options.allowShell ||
    (server.protocol === 'http:' && !isLoopbackHost(server.hostname));
  const beforePairing = (file: string, roots: readonly string[]) =>
    checkRunnerPairing(file, roots, requireDisconnected);
  await beforePairing(configPath, allowedRoots);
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
  // The runner may have been installed while the user approved pairing.
  await savePersonalWorkerConfig(
    config,
    configPath,
    options.signal,
    beforePairing,
  );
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
            })
            .option('install-service', {
              type: 'boolean',
              default: false,
              describe:
                'Install and start the background worker service after pairing completes',
            })
            .check((parsed) => {
              if (parsed.start && parsed['install-service']) {
                throw new Error(
                  'Arguments install-service and start are mutually exclusive',
                );
              }
              return true;
            }),
        async (argv) => {
          const explicitConfig = resolveExplicitConfigPath(argv.config);
          if (argv.installService) {
            // Validate platform support and runnable CLI entry point before
            // consuming the one-time enrollment token or starting Device Flow.
            getPersonalWorkerServiceTarget();
            resolveWorkerProgramArguments({ configPath: explicitConfig });
          }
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
              configPath: explicitConfig,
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
            if (argv.installService) {
              try {
                const installed = await installPersonalWorkerService({
                  configPath: explicitConfig,
                  signal: sig.signal,
                });
                if (sig.signal.aborted) {
                  process.exitCode = sig.exitCode();
                  return;
                }
                writeServiceInstallSummary(installed);
              } catch (serviceError) {
                throw new Error(
                  `Pairing succeeded and credentials were saved to config, but installing the background service failed (${
                    serviceError instanceof Error
                      ? serviceError.message
                      : String(serviceError)
                  }). Run "qwen worker service install --config ${shellQuoteConfigPath(
                    resolvePersonalWorkerConfigPath(argv.config),
                  )}" after fixing the cause.`,
                );
              }
            } else if (argv.start) {
              await runWorkerAgent(config, sig.signal);
              if (sig.signal.aborted) {
                process.exitCode = sig.exitCode();
              }
            }
          } catch (error) {
            if (sig.signal.aborted) {
              if (!paired) {
                process.stderr.write('Personal worker pairing cancelled.\n');
              } else if (argv.installService && error instanceof Error) {
                process.stderr.write(`${error.message}\n`);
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
          const rawConfigPath = resolveRawConfigPath(argv.config);
          const configPath = resolvePhysicalConfigPath(rawConfigPath);
          const loaded = await loadPersonalWorkerConfig(configPath);
          if (!loaded) {
            throw new Error(
              `No personal worker configuration found at ${configPath}. Run "qwen worker connect --server <url>" first.`,
            );
          }
          let allowedRoots = loaded.allowedRoots;
          if (Array.isArray(argv.root) && argv.root.length > 0) {
            allowedRoots = await canonicalizeAllowedRoots(
              argv.root.map((entry) => String(entry)),
              {
                allowUnsafeRoot: argv.allowUnsafeRoot === true,
                configPath: rawConfigPath,
              },
            );
          }
          const allowShell =
            typeof argv.shell === 'boolean' ? argv.shell : loaded.allowShell;
          // A runner may have been installed for another pairing since these
          // roots were saved. Check the effective settings on every start.
          if (allowedRoots.length) {
            await checkRunnerPairing(configPath, allowedRoots, allowShell);
          } else if (allowShell) {
            await assertRunnerDisconnected(configPath);
          }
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
          const configPath = resolvePersonalWorkerConfigPath(argv.config);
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
          const configPath = resolvePersonalWorkerConfigPath(argv.config);
          const deleted = await deletePersonalWorkerConfig(
            configPath,
            async () => {
              await assertRunnerDisconnected(configPath);
              const serviceConfig = await getServiceConfigForDisconnect();
              if (serviceConfig === null || serviceConfig === configPath) {
                const reason =
                  serviceConfig === null
                    ? 'Cannot identify the config used by the installed personal worker service.'
                    : `The installed personal worker service uses ${configPath} and would keep restarting without it.`;
                throw new Error(
                  `${reason} Run "qwen worker service uninstall" before "qwen worker disconnect".`,
                );
              }
            },
          );
          process.stdout.write(
            deleted
              ? `Removed personal worker config at ${configPath}.\n`
              : `No personal worker config found at ${configPath}.\n`,
          );
        },
      )
      .command(
        'roots <action>',
        'Manage allowed workspace root directories in personal worker config',
        (cmd) =>
          cmd
            .command(
              'list',
              'List currently authorized workspace root directories',
              (sub) =>
                sub
                  .option('config', {
                    type: 'string',
                    describe: 'Path to personal worker config file',
                  })
                  .option('json', {
                    type: 'boolean',
                    default: false,
                    describe: 'Output allowed roots as JSON',
                  }),
              async (argv) => {
                const configPath = resolvePersonalWorkerConfigPath(argv.config);
                const loaded = await loadPersonalWorkerConfig(configPath);
                if (!loaded) {
                  throw new Error(
                    `No personal worker configuration found at ${configPath}. Run "qwen worker connect --server <url>" first.`,
                  );
                }
                if (argv.json) {
                  process.stdout.write(
                    `${JSON.stringify(
                      {
                        configPath,
                        allowedRoots: loaded.allowedRoots,
                      },
                      null,
                      2,
                    )}\n`,
                  );
                  return;
                }
                if (loaded.allowedRoots.length === 0) {
                  process.stdout.write('No allowed roots configured.\n');
                  return;
                }
                for (const root of loaded.allowedRoots) {
                  process.stdout.write(`${root}\n`);
                }
              },
            )
            .command(
              'add <dirs..>',
              'Add one or more absolute workspace root directories',
              (sub) =>
                sub
                  .positional('dirs', {
                    type: 'string',
                    array: true,
                    demandOption: true,
                    describe: 'Absolute directory path(s) to authorize',
                  })
                  .option('config', {
                    type: 'string',
                    describe: 'Path to personal worker config file',
                  })
                  .option('allow-unsafe-root', {
                    type: 'boolean',
                    default: false,
                    describe:
                      'Permit broad or private roots such as home, filesystem root, or ~/.qwen',
                  })
                  .option('restart', {
                    type: 'boolean',
                    default: false,
                    describe:
                      'Restart the installed background worker service if roots changed',
                  }),
              async (argv) => {
                const dirs = (argv.dirs ?? []).map((entry) => String(entry));
                const result = await addPersonalWorkerRoots(dirs, {
                  configPath: argv.config,
                  allowUnsafeRoot: argv.allowUnsafeRoot,
                  beforeAdd: checkRunnerPairing,
                });
                if (result.added.length > 0) {
                  process.stdout.write(
                    `Added roots:\n${result.added.map((r) => `  + ${r}`).join('\n')}\n`,
                  );
                }
                if (result.alreadyPresent.length > 0) {
                  process.stdout.write(
                    `Already authorized:\n${result.alreadyPresent.map((r) => `  = ${r}`).join('\n')}\n`,
                  );
                }
                process.stdout.write(
                  `Allowed roots (${result.configPath}):\n${result.allowedRoots.map((r) => `  - ${r}`).join('\n')}\n`,
                );
                if (result.added.length > 0) {
                  await notifyOrRestartAfterRootsChange(
                    result.configPath,
                    argv.restart === true,
                  );
                }
              },
            )
            .command(
              'remove <dirs..>',
              'Remove one or more workspace root directories (at least one must remain)',
              (sub) =>
                sub
                  .positional('dirs', {
                    type: 'string',
                    array: true,
                    demandOption: true,
                    describe: 'Absolute directory path(s) to remove',
                  })
                  .option('config', {
                    type: 'string',
                    describe: 'Path to personal worker config file',
                  })
                  .option('restart', {
                    type: 'boolean',
                    default: false,
                    describe:
                      'Restart the installed background worker service if roots changed',
                  }),
              async (argv) => {
                const dirs = (argv.dirs ?? []).map((entry) => String(entry));
                const result = await removePersonalWorkerRoots(dirs, {
                  configPath: argv.config,
                });
                if (result.removed.length > 0) {
                  process.stdout.write(
                    `Removed roots:\n${result.removed.map((r) => `  - ${r}`).join('\n')}\n`,
                  );
                }
                if (result.notFound.length > 0) {
                  process.stdout.write(
                    `Not configured:\n${result.notFound.map((r) => `  ? ${r}`).join('\n')}\n`,
                  );
                }
                process.stdout.write(
                  `Allowed roots (${result.configPath}):\n${result.allowedRoots.map((r) => `  - ${r}`).join('\n')}\n`,
                );
                if (result.removed.length > 0) {
                  await notifyOrRestartAfterRootsChange(
                    result.configPath,
                    argv.restart === true,
                  );
                }
              },
            )
            .demandCommand(
              1,
              'Specify a roots subcommand: list, add, or remove.',
            )
            .strict(),
        () => {},
      )
      .command(
        'service <action>',
        'Install, inspect, restart, view logs, or uninstall the background Personal NAT Worker service',
        (cmd) =>
          cmd
            .command(
              'install',
              'Install and start the background worker service (macOS launchd / Linux systemd --user)',
              (sub) =>
                sub.option('config', {
                  type: 'string',
                  describe: 'Path to personal worker config file',
                }),
              async (argv) => {
                const sig = createSignalAbortController();
                try {
                  const installed = await installPersonalWorkerService({
                    configPath: argv.config,
                    signal: sig.signal,
                  });
                  if (!sig.signal.aborted)
                    writeServiceInstallSummary(installed);
                } catch (error) {
                  if (!sig.signal.aborted) throw error;
                  process.stderr.write(
                    `${error instanceof Error ? error.message : String(error)}\n`,
                  );
                } finally {
                  if (sig.signal.aborted) process.exitCode = sig.exitCode();
                  sig.dispose();
                }
              },
            )
            .command(
              'uninstall',
              'Stop and remove the background worker service (keeps local credentials)',
              (sub) => sub,
              async () => {
                const result = await uninstallPersonalWorkerService();
                process.stdout.write(
                  result.removed
                    ? `Uninstalled personal worker service "${result.serviceName}" (${result.servicePath}). Local config was kept; run "qwen worker disconnect" to remove credentials.\n`
                    : `Personal worker service "${result.serviceName}" is not installed (${result.servicePath}).\n`,
                );
              },
            )
            .command(
              'status',
              'Show background worker service status and non-secret configuration summary',
              (sub) =>
                sub.option('config', {
                  type: 'string',
                  describe: 'Path to personal worker config file',
                }),
              async (argv) => {
                const status = await getPersonalWorkerServiceStatus({
                  configPath: argv.config,
                });
                process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
              },
            )
            .command(
              'restart',
              'Restart the installed background worker service',
              (sub) => sub,
              async () => {
                const result = await restartPersonalWorkerService();
                process.stdout.write(
                  `Restarted personal worker service "${result.serviceName}" (${result.manager}).\n`,
                );
              },
            )
            .command(
              'logs',
              'Show or follow logs for the background worker service',
              (sub) =>
                sub
                  .option('lines', {
                    alias: 'n',
                    type: 'number',
                    default: DEFAULT_SERVICE_LOG_LINES,
                    describe: 'Number of recent log lines to display',
                  })
                  .option('follow', {
                    alias: 'f',
                    type: 'boolean',
                    default: false,
                    describe: 'Follow log output continuously',
                  }),
              async (argv) => {
                const sig = createSignalAbortController();
                try {
                  const result = await readPersonalWorkerServiceLogs({
                    lines: argv.lines,
                    follow: argv.follow,
                    signal: sig.signal,
                  });
                  if (!result.streamed && result.output) {
                    process.stdout.write(result.output);
                  }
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
            .demandCommand(
              1,
              'Specify a service subcommand: install, uninstall, status, restart, or logs.',
            )
            .strict(),
        () => {},
      )
      .command(runnerCommand(createSignalAbortController))
      .demandCommand(
        1,
        'Specify a worker subcommand: connect, start, status, disconnect, roots, service, or runner.',
      )
      .strict(),
  handler: () => {},
};

function writeServiceInstallSummary(
  installed: InstallPersonalWorkerServiceResult,
): void {
  process.stdout.write(
    `Installed personal worker service "${installed.serviceName}" (${installed.manager}).\n`,
  );
  if (installed.running === false) {
    process.stderr.write(
      'Warning: the service manager accepted the job, but the worker is not running yet. Check "qwen worker service status" and "qwen worker service logs" — it may still be starting or may have exited.\n',
    );
  }
  process.stdout.write('  Check startup: qwen worker service status\n');
  process.stdout.write(`  Service file: ${installed.servicePath}\n`);
  process.stdout.write(`  Config file:  ${installed.configPath}\n`);
  if (installed.platform === 'darwin') {
    process.stdout.write(`  Stdout log:   ${installed.stdoutLogPath}\n`);
    process.stdout.write(`  Stderr log:   ${installed.stderrLogPath}\n`);
  } else {
    process.stdout.write(
      `  Logs:         qwen worker service logs (or journalctl --user -u ${installed.serviceName})\n`,
    );
    process.stdout.write(
      '  Tip:          Run "loginctl enable-linger $(whoami)" if you want the user service to keep running after logout.\n',
    );
  }
}

async function notifyOrRestartAfterRootsChange(
  configPath: string,
  restart: boolean,
): Promise<void> {
  const serviceConfig = await getInstalledWorkerConfigPath();
  if (serviceConfig === undefined) {
    process.stdout.write(
      'Note: If a personal worker is currently running, restart it ("qwen worker start") to apply the updated roots.\n',
    );
    return;
  }
  if (serviceConfig !== configPath) {
    process.stdout.write(
      `The installed service uses ${serviceConfig ?? 'an unknown config'}. It was not restarted. Check "qwen worker service status" before applying these roots.\n`,
    );
    return;
  }
  if (restart) {
    const restarted = await restartPersonalWorkerService();
    process.stdout.write(
      `Restarted personal worker service "${restarted.serviceName}" to apply updated roots.\n`,
    );
    return;
  }
  process.stdout.write(
    'Note: Personal worker service is installed. Run "qwen worker service restart" (or pass --restart) to apply the updated roots.\n',
  );
}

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
