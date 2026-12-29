/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Argv, CommandModule } from 'yargs';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { isCompiledBun } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  isPathWithinRoots,
  loadPersonalWorkerConfig,
  isLoopbackHost,
  resolvePersonalWorkerConfigPath,
  resolvePhysicalConfigPath,
  withPersonalWorkerLock,
  type PersonalWorkerConfig,
} from '../worker/personal-worker-policy.js';
import { resolveWorkerLauncher } from '../worker/personal-worker-service.js';
import { manageRunnerService } from '../worker/runner-service.js';

const pairingRequired =
  'Pair a dedicated runner with qwen worker connect --no-shell first.';
const unreadableConfig =
  'Cannot read the paired worker or runner manager configuration.';

function runnerOptions(cmd: Argv) {
  return cmd
    .option('manager-config', {
      type: 'string',
      demandOption: true,
      requiresArg: true,
      describe:
        'Local ephemeral runner manager JSON (pinned image and pool settings)',
    })
    .option('config', {
      type: 'string',
      requiresArg: true,
      describe: 'Worker paired with --no-shell',
    })
    .option('repo', {
      type: 'string',
      requiresArg: true,
      describe: 'Override GitHub owner/repository',
    })
    .option('slots', {
      type: 'number',
      requiresArg: true,
      describe: 'Override concurrent runner limit (1–64)',
    })
    .option('labels', {
      type: 'string',
      requiresArg: true,
      describe: 'Override comma-separated runner labels',
    });
}

interface Options {
  managerConfig: string;
  config?: string;
  repo?: string;
  slots?: number;
  labels?: string;
}

type Start = (
  config: Record<string, unknown>,
  worker: PersonalWorkerConfig,
  signal: AbortSignal,
) => Promise<void>;

export function runnerRuntimeDir(moduleUrl: string) {
  const dir = resolveBundleDir(moduleUrl);
  if (path.basename(dir) !== 'commands')
    return path.join(dir, 'ephemeral-runner');
  return moduleUrl.endsWith('.ts')
    ? path.resolve(dir, '../../../../scripts/ci/ephemeral-runner')
    : path.resolve(dir, '../../ephemeral-runner');
}

async function prepare(options: Options) {
  if (process.platform !== 'linux' || isCompiledBun()) {
    throw new Error('Runner management requires the Linux Node.js CLI.');
  }
  const configPath = resolvePersonalWorkerConfigPath(options.config);
  let managerPath: string;
  let worker: PersonalWorkerConfig | null;
  let config: Record<string, unknown>;
  try {
    worker = await loadPersonalWorkerConfig(configPath);
    managerPath = await realpath(options.managerConfig);
    config = JSON.parse(await readFile(managerPath, 'utf8'));
  } catch {
    throw new Error(unreadableConfig);
  }
  if (!worker || worker.allowShell) throw new Error(pairingRequired);
  const server = new URL(worker.serverUrl);
  if (server.protocol === 'http:' && !isLoopbackHost(server.hostname)) {
    throw new Error(
      'Runner fleet refuses plaintext HTTP outside loopback. Pair this worker using HTTPS.',
    );
  }
  if (
    !config ||
    typeof config !== 'object' ||
    config['dockerHost'] !== undefined
  )
    throw new Error('A local Docker manager configuration is required.');
  const args = ['--config', configPath, '--manager-config', managerPath];
  for (const key of ['repo', 'slots', 'labels'] as const) {
    const value = options[key];
    if (value === undefined) continue;
    config[key] =
      key === 'labels'
        ? String(value)
            .split(',')
            .map((label) => label.trim())
        : value;
    args.push(`--${key}`, String(value));
  }

  const runtime = runnerRuntimeDir(import.meta.url);
  const {
    createManager,
  }: { createManager: (config: Record<string, unknown>) => unknown } =
    await import(pathToFileURL(path.join(runtime, 'manager.mjs')).href);
  const { runFleet }: { runFleet: Start } = await import(
    pathToFileURL(path.join(runtime, 'fleet.mjs')).href
  );
  createManager(config);
  const privatePaths = [
    configPath,
    managerPath,
    config['stateDir'] as string,
    config['logDir'] as string,
    (config['dockerSocket'] as string | undefined) ?? '/var/run/docker.sock',
  ];
  const roots = worker.allowedRoots.map(resolvePhysicalConfigPath);
  if (
    privatePaths.some((p) =>
      isPathWithinRoots(resolvePhysicalConfigPath(p), roots),
    )
  ) {
    throw new Error(
      'Keep runner configuration, state, logs and the Docker socket outside worker roots.',
    );
  }
  return { args, runFleet, config, worker };
}

export function runnerCommand(
  signals: () => { signal: AbortSignal; dispose(): void; exitCode(): number },
): CommandModule {
  return {
    command: 'runner <action>',
    describe: 'Manage an opt-in GitHub Actions runner fleet on Linux',
    builder: (cmd) => {
      cmd
        .command(
          'start',
          'Run the local manager in the foreground',
          runnerOptions,
          async (argv) => {
            const { config, worker, runFleet } = await prepare(argv);
            const sig = signals();
            try {
              await runFleet(config, worker, sig.signal);
              if (sig.signal.aborted) process.exitCode = sig.exitCode();
            } finally {
              sig.dispose();
            }
          },
        )
        .command(
          'enable',
          'Install and start the user service; Gateway approval is still required',
          runnerOptions,
          async (argv) => {
            const config = await realpath(
              resolvePersonalWorkerConfigPath(argv.config),
            ).catch((error: NodeJS.ErrnoException) => {
              throw new Error(
                error.code === 'ENOENT' ? pairingRequired : unreadableConfig,
              );
            });
            const message = await withPersonalWorkerLock(
              config,
              'config',
              async (signal) => {
                const { args, config: manager } = await prepare({
                  ...argv,
                  config,
                });
                signal.throwIfAborted();
                return manageRunnerService(
                  'enable',
                  [
                    ...resolveWorkerLauncher('qwen worker runner enable'),
                    'worker',
                    'runner',
                    'start',
                    ...args,
                  ],
                  Number(manager['drainTimeoutSeconds'] ?? 0) +
                    Number(manager['shutdownGraceSeconds']),
                );
              },
            );
            process.stdout.write(`${message}\n`);
          },
        );
      for (const [action, description] of [
        ['status', 'Show local runner service status'],
        ['drain', 'Drain the local runner service and stop autostart'],
        ['resume', 'Restart the drained service and restore autostart'],
        ['disable', 'Drain and uninstall the local runner service'],
      ] as const) {
        cmd.command(action, description, {}, async () => {
          process.stdout.write(`${await manageRunnerService(action)}\n`);
        });
      }
      return cmd.demandCommand(1).strict();
    },
    handler: () => {},
  };
}
