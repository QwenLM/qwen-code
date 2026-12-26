/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import {
  loadPersonalWorkerConfig,
  savePersonalWorkerConfig,
  type PersonalWorkerConfig,
} from '../worker/personal-worker-policy.js';

const serviceMocks = vi.hoisted(() => ({
  getPersonalWorkerServiceTarget: vi.fn(() => ({
    platform: 'linux' as const,
    manager: 'systemd' as const,
    serviceName: 'qwen-personal-worker.service',
    servicePath: '/home/me/.config/systemd/user/qwen-personal-worker.service',
  })),
  resolveWorkerProgramArguments: vi.fn(() => [
    '/usr/bin/node',
    '/opt/qwen/dist/cli.js',
    'worker',
    'start',
  ]),
  installPersonalWorkerService: vi.fn(),
  uninstallPersonalWorkerService: vi.fn(),
  getPersonalWorkerServiceStatus: vi.fn(),
  restartPersonalWorkerService: vi.fn(),
  readPersonalWorkerServiceLogs: vi.fn(),
  isPersonalWorkerServiceInstalled: vi.fn(() => false),
}));

vi.mock('../worker/personal-worker-service.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../worker/personal-worker-service.js')
    >();
  return {
    ...actual,
    getPersonalWorkerServiceTarget: serviceMocks.getPersonalWorkerServiceTarget,
    resolveWorkerProgramArguments: serviceMocks.resolveWorkerProgramArguments,
    installPersonalWorkerService: serviceMocks.installPersonalWorkerService,
    uninstallPersonalWorkerService: serviceMocks.uninstallPersonalWorkerService,
    getPersonalWorkerServiceStatus: serviceMocks.getPersonalWorkerServiceStatus,
    restartPersonalWorkerService: serviceMocks.restartPersonalWorkerService,
    readPersonalWorkerServiceLogs: serviceMocks.readPersonalWorkerServiceLogs,
    isPersonalWorkerServiceInstalled:
      serviceMocks.isPersonalWorkerServiceInstalled,
  };
});

import { workerCommand } from './worker.js';

const tempDirs: string[] = [];

afterEach(async () => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  for (const mock of Object.values(serviceMocks)) {
    mock.mockReset();
  }
  serviceMocks.getPersonalWorkerServiceTarget.mockReturnValue({
    platform: 'linux',
    manager: 'systemd',
    serviceName: 'qwen-personal-worker.service',
    servicePath: '/home/me/.config/systemd/user/qwen-personal-worker.service',
  });
  serviceMocks.resolveWorkerProgramArguments.mockReturnValue([
    '/usr/bin/node',
    '/opt/qwen/dist/cli.js',
    'worker',
    'start',
  ]);
  serviceMocks.isPersonalWorkerServiceInstalled.mockReturnValue(false);
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

async function runWorkerCli(args: string[]): Promise<string> {
  const chunks: string[] = [];
  const stdout = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
  try {
    await yargs(['worker', ...args])
      .command(workerCommand)
      .exitProcess(false)
      .fail((message, error) => {
        throw error ?? new Error(message);
      })
      .parseAsync();
    return chunks.join('');
  } finally {
    stdout.mockRestore();
  }
}

async function seedConfig(dir: string, roots: string[]): Promise<string> {
  const configPath = path.join(dir, 'personal-worker.json');
  const config: PersonalWorkerConfig = {
    version: 1,
    serverUrl: 'http://127.0.0.1:8780',
    nodeId: 'pw_node_ergo',
    deviceToken: 'qpw_secret_never_printed',
    displayName: 'MacBook Pro',
    allowedRoots: roots,
    allowShell: true,
  };
  await savePersonalWorkerConfig(config, configPath);
  return configPath;
}

describe('worker roots subcommands', () => {
  it('lists, adds, and removes roots with clear reminders and never prints deviceToken', async () => {
    const base = await makeTempDir('qwen-worker-roots-cli-');
    const rootA = path.join(base, 'repo-a');
    const rootB = path.join(base, 'repo-b');
    await fs.mkdir(rootA);
    await fs.mkdir(rootB);
    const configPath = await seedConfig(base, [rootA]);

    const listOut = await runWorkerCli([
      'roots',
      'list',
      `--config=${configPath}`,
    ]);
    expect(listOut.trim()).toBe(rootA);
    expect(listOut).not.toContain('qpw_secret_never_printed');

    const jsonOut = await runWorkerCli([
      'roots',
      'list',
      '--json',
      `--config=${configPath}`,
    ]);
    expect(JSON.parse(jsonOut)).toEqual({
      configPath,
      allowedRoots: [rootA],
    });

    // Add rootB when no background service is installed -> foreground restart hint.
    serviceMocks.isPersonalWorkerServiceInstalled.mockReturnValue(false);
    const addOut = await runWorkerCli([
      'roots',
      'add',
      rootB,
      `--config=${configPath}`,
    ]);
    expect(addOut).toContain(`+ ${rootB}`);
    expect(addOut).toContain('qwen worker start');
    expect(addOut).not.toContain('qpw_secret_never_printed');
    expect((await loadPersonalWorkerConfig(configPath))?.allowedRoots).toEqual([
      rootA,
      rootB,
    ]);

    // Remove rootA with installed service -> service restart hint.
    serviceMocks.isPersonalWorkerServiceInstalled.mockReturnValue(true);
    const removeOut = await runWorkerCli([
      'roots',
      'remove',
      rootA,
      `--config=${configPath}`,
    ]);
    expect(removeOut).toContain(`- ${rootA}`);
    expect(removeOut).toContain('qwen worker service restart');
    expect((await loadPersonalWorkerConfig(configPath))?.allowedRoots).toEqual([
      rootB,
    ]);

    // Refuses removing the last root.
    await expect(
      runWorkerCli(['roots', 'remove', rootB, `--config=${configPath}`]),
    ).rejects.toThrow(/Refusing to remove the last allowed root/);
  });

  it('restarts the installed service when --restart is passed to roots add', async () => {
    const base = await makeTempDir('qwen-worker-roots-restart-');
    const rootA = path.join(base, 'repo-a');
    const rootB = path.join(base, 'repo-b');
    await fs.mkdir(rootA);
    await fs.mkdir(rootB);
    const configPath = await seedConfig(base, [rootA]);
    serviceMocks.restartPersonalWorkerService.mockResolvedValue({
      platform: 'darwin',
      manager: 'launchd',
      serviceName: 'com.qwen.personal-worker',
      servicePath:
        '/Users/alice/Library/LaunchAgents/com.qwen.personal-worker.plist',
    });

    const out = await runWorkerCli([
      'roots',
      'add',
      rootB,
      '--restart',
      `--config=${configPath}`,
    ]);
    expect(serviceMocks.restartPersonalWorkerService).toHaveBeenCalledTimes(1);
    expect(out).toContain('Restarted personal worker service');
  });
});

describe('worker service subcommands and connect --install-service', () => {
  it('routes install, status, restart, logs, and uninstall cleanly', async () => {
    serviceMocks.installPersonalWorkerService.mockResolvedValue({
      platform: 'darwin',
      manager: 'launchd',
      serviceName: 'com.qwen.personal-worker',
      servicePath:
        '/Users/me/Library/LaunchAgents/com.qwen.personal-worker.plist',
      configPath: '/Users/me/.qwen/personal-worker.json',
      stdoutLogPath: '/Users/me/.qwen/logs/personal-worker.out.log',
      stderrLogPath: '/Users/me/.qwen/logs/personal-worker.err.log',
    });
    const installOut = await runWorkerCli([
      'service',
      'install',
      '--config=/Users/me/.qwen/personal-worker.json',
    ]);
    expect(serviceMocks.installPersonalWorkerService).toHaveBeenCalledWith({
      configPath: '/Users/me/.qwen/personal-worker.json',
    });
    expect(installOut).toContain('com.qwen.personal-worker');
    expect(installOut).toContain('personal-worker.out.log');

    serviceMocks.getPersonalWorkerServiceStatus.mockResolvedValue({
      platform: 'linux',
      manager: 'systemd',
      serviceName: 'qwen-personal-worker.service',
      servicePath: '/home/me/.config/systemd/user/qwen-personal-worker.service',
      installed: true,
      loaded: true,
      running: true,
      state: 'active (running)',
      pid: 1234,
      configPath: '/home/me/.qwen/personal-worker.json',
      configPresent: true,
    });
    const statusOut = await runWorkerCli(['service', 'status']);
    expect(JSON.parse(statusOut)).toMatchObject({
      running: true,
      pid: 1234,
      manager: 'systemd',
    });

    serviceMocks.restartPersonalWorkerService.mockResolvedValue({
      platform: 'linux',
      manager: 'systemd',
      serviceName: 'qwen-personal-worker.service',
      servicePath: '/home/me/.config/systemd/user/qwen-personal-worker.service',
    });
    const restartOut = await runWorkerCli(['service', 'restart']);
    expect(restartOut).toContain('Restarted personal worker service');

    serviceMocks.readPersonalWorkerServiceLogs.mockResolvedValue({
      output: 'worker connected\n',
      streamed: false,
    });
    const logsOut = await runWorkerCli(['service', 'logs', '--lines', '20']);
    expect(serviceMocks.readPersonalWorkerServiceLogs).toHaveBeenCalledWith(
      expect.objectContaining({ lines: 20, follow: false }),
    );
    expect(logsOut).toBe('worker connected\n');

    serviceMocks.uninstallPersonalWorkerService.mockResolvedValue({
      platform: 'linux',
      manager: 'systemd',
      serviceName: 'qwen-personal-worker.service',
      servicePath: '/home/me/.config/systemd/user/qwen-personal-worker.service',
      removed: true,
    });
    const uninstallOut = await runWorkerCli(['service', 'uninstall']);
    expect(uninstallOut).toContain('Uninstalled personal worker service');
    expect(uninstallOut).toContain('Local config was kept');
  });

  it('pairs with --token-stdin --install-service and rejects conflicting --start + --install-service', async () => {
    const base = await makeTempDir('qwen-worker-connect-svc-');
    const root = path.join(base, 'repo');
    await fs.mkdir(root);
    const configPath = path.join(base, 'worker.json');

    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      Readable.from([
        Buffer.from('tok_enroll_stdin\n'),
      ]) as typeof process.stdin,
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        nodeId: 'pw_installed',
        displayName: 'My Mac',
        deviceToken: 'device_secret_123',
      }),
    );
    serviceMocks.installPersonalWorkerService.mockResolvedValue({
      platform: 'linux',
      manager: 'systemd',
      serviceName: 'qwen-personal-worker.service',
      servicePath: '/home/me/.config/systemd/user/qwen-personal-worker.service',
      configPath,
    });

    const out = await runWorkerCli([
      'connect',
      '--server=http://127.0.0.1:8780',
      `--root=${root}`,
      '--token-stdin',
      '--install-service',
      `--config=${configPath}`,
    ]);
    expect(serviceMocks.installPersonalWorkerService).toHaveBeenCalledWith({
      configPath,
    });
    expect(out).toContain('Installed and started personal worker service');
    expect(out).not.toMatch(/tok_enroll_stdin|device_secret_123/);

    await expect(
      runWorkerCli([
        'connect',
        '--server=http://127.0.0.1:8780',
        `--root=${root}`,
        '--token=tok_abc',
        '--start',
        '--install-service',
        `--config=${configPath}`,
      ]),
    ).rejects.toThrow(/mutually exclusive/);
  });

  it('fails fast before consuming enrollment token on unsupported platforms and rejects empty --config / unknown subcommands', async () => {
    const base = await makeTempDir('qwen-worker-fastfail-');
    const root = path.join(base, 'repo');
    await fs.mkdir(root);

    // S3: unsupported platform fails BEFORE fetch / enrollment token consumption.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    serviceMocks.getPersonalWorkerServiceTarget.mockImplementation(() => {
      throw new Error(
        'Background service management is supported on macOS (launchd) and Linux (systemd --user).',
      );
    });
    await expect(
      runWorkerCli([
        'connect',
        '--server=http://127.0.0.1:8780',
        `--root=${root}`,
        '--token=tok_not_consumed',
        '--install-service',
      ]),
    ).rejects.toThrow(/supported on macOS/);
    expect(fetchSpy).not.toHaveBeenCalled();

    // S2: un-installable CLI entry point also fails fast BEFORE fetch / token consumption.
    serviceMocks.getPersonalWorkerServiceTarget.mockReturnValue({
      platform: 'linux',
      manager: 'systemd',
      serviceName: 'qwen-personal-worker.service',
      servicePath: '/home/me/.config/systemd/user/qwen-personal-worker.service',
    });
    serviceMocks.resolveWorkerProgramArguments.mockImplementation(() => {
      throw new Error(
        'Refusing to install background service from TypeScript dev entry',
      );
    });
    await expect(
      runWorkerCli([
        'connect',
        '--server=http://127.0.0.1:8780',
        `--root=${root}`,
        '--token=tok_not_consumed_tsx',
        '--install-service',
      ]),
    ).rejects.toThrow(/TypeScript dev entry/);
    expect(fetchSpy).not.toHaveBeenCalled();

    // S4: empty --config "" rejected cleanly; unknown subcommands rejected.
    await expect(runWorkerCli(['roots', 'list', '--config='])).rejects.toThrow(
      /--config path must be non-empty/,
    );
    await expect(runWorkerCli(['status', '--config='])).rejects.toThrow(
      /--config path must be non-empty/,
    );
    await expect(runWorkerCli(['roots', 'bogus'])).rejects.toThrow(
      /Unknown argument|Specify a roots subcommand/,
    );
    await expect(runWorkerCli(['service', 'bogus'])).rejects.toThrow(
      /Unknown argument|Specify a service subcommand/,
    );

    // S4: service logs --follow handles SIGINT abort cleanly without throwing.
    serviceMocks.readPersonalWorkerServiceLogs.mockImplementation(
      async ({ signal }: { signal?: AbortSignal }) => {
        expect(signal).toBeDefined();
        process.emit('SIGINT', 'SIGINT');
        expect(signal?.aborted).toBe(true);
        throw new Error('aborted');
      },
    );
    await expect(runWorkerCli(['service', 'logs', '--follow'])).resolves.toBe(
      '',
    );
    expect(process.exitCode).toBe(130);
  });
});
