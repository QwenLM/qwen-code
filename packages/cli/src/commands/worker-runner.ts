/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Argv, CommandModule } from 'yargs';
import { isCompiledBun } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  loadPersonalWorkerConfig,
  isLoopbackHost,
  resolvePersonalWorkerConfigPath,
  resolveRawConfigPath,
  withPersonalWorkerLock,
  type PersonalWorkerConfig,
} from '../worker/personal-worker-policy.js';
import {
  buildServicePathEnv,
  resolveWorkerLauncher,
} from '../worker/personal-worker-service.js';
import { registerRunner } from '../worker/runner-registry.js';
import {
  assertRunnerLauncher,
  assertRunnerUnitPaths,
  assertRunnerPaths,
  assertRunnerRuntime,
  assertRunnerSearchPath,
  manageRunnerService,
  runnerRuntimeDir,
} from '../worker/runner-service.js';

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

async function prepare(options: Options) {
  if (process.platform !== 'linux' || isCompiledBun()) {
    throw new Error('Runner management requires the Linux Node.js CLI.');
  }
  let configPath: string;
  let managerPath: string;
  let worker: PersonalWorkerConfig | null;
  let config: Record<string, unknown>;
  try {
    configPath = resolvePersonalWorkerConfigPath(options.config);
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
    // Preserve leading dashes in values when systemd replays the parsed options.
    args.push(`--${key}=${value}`);
  }

  const runtime = runnerRuntimeDir();
  const paths = assertRunnerRuntime(runtime, worker.allowedRoots);
  assertRunnerUnitPaths(worker.allowedRoots);
  if (process.env['PATH'] !== undefined) {
    paths.push(
      ...assertRunnerSearchPath(process.env['PATH'], worker.allowedRoots),
    );
  }
  const {
    validateManagerConfig,
  }: { validateManagerConfig: (config: Record<string, unknown>) => void } =
    await import(pathToFileURL(path.join(runtime, 'manager.mjs')).href);
  const { runFleet }: { runFleet: Start } = await import(
    pathToFileURL(path.join(runtime, 'fleet.mjs')).href
  );
  validateManagerConfig(config);
  paths.push(
    ...assertRunnerPaths(configPath, managerPath, config, worker.allowedRoots),
  );
  return { args, runFleet, config, worker, paths, configPath };
}

async function enableRunner(options: Options, interrupt: AbortSignal) {
  const config = await realpath(resolveRawConfigPath(options.config)).catch(
    (error: NodeJS.ErrnoException) => {
      throw new Error(
        error.code === 'ENOENT' ? pairingRequired : unreadableConfig,
      );
    },
  );
  return withPersonalWorkerLock(config, 'config', async (lock) => {
    const signal = AbortSignal.any([lock, interrupt]);
    signal.throwIfAborted();
    const {
      args,
      config: manager,
      worker,
    } = await prepare({ ...options, config });
    const launcher = resolveWorkerLauncher('qwen worker runner enable');
    assertRunnerLauncher(launcher, worker.allowedRoots);
    assertRunnerSearchPath(
      buildServicePathEnv(launcher[0], process.env['PATH'], 'linux'),
      worker.allowedRoots,
    );
    signal.throwIfAborted();
    return manageRunnerService(
      'enable',
      [...launcher, 'worker', 'runner', 'start', ...args],
      Number(manager['drainTimeoutSeconds'] ?? 0) +
        Number(manager['shutdownGraceSeconds']),
      signal,
    );
  });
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
            const { config, worker, runFleet, configPath, paths } =
              await prepare(argv);
            const sig = signals();
            let unregister: (() => Promise<void>) | undefined;
            try {
              // Publish under the same lock as connect, disconnect and roots
              // changes. Release it before serving so unrelated roots still work.
              await withPersonalWorkerLock(
                configPath,
                'config',
                async (lock) => {
                  const current = await loadPersonalWorkerConfig(configPath);
                  if (JSON.stringify(current) !== JSON.stringify(worker)) {
                    throw new Error(
                      'Worker pairing changed during runner startup. Retry start.',
                    );
                  }
                  unregister = await registerRunner(
                    { pairing: configPath, paths },
                    AbortSignal.any([lock, sig.signal]),
                  );
                },
              );
              if (!sig.signal.aborted)
                await runFleet(config, worker, sig.signal);
            } finally {
              if (sig.signal.aborted) process.exitCode = sig.exitCode();
              sig.dispose();
              await unregister?.();
            }
          },
        )
        .command(
          'enable',
          'Install and start the user service; Gateway approval is still required',
          runnerOptions,
          async (argv) => {
            const sig = signals();
            try {
              const message = await enableRunner(argv, sig.signal);
              if (!sig.signal.aborted) process.stdout.write(message + '\n');
            } catch (error) {
              if (!sig.signal.aborted) throw error;
              process.stderr.write(
                (error instanceof Error ? error.message : String(error)) + '\n',
              );
            } finally {
              if (sig.signal.aborted) process.exitCode = sig.exitCode();
              sig.dispose();
            }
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
