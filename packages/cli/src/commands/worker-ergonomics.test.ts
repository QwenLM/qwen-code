/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolateRunnerUnits } from '../test-utils/isolate-runner-units.js';
import yargs from 'yargs';
import { PersonalWorkerAgent } from '../worker/personal-worker-agent.js';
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
  getInstalledWorkerConfigPath:
    vi.fn<() => Promise<string | null | undefined>>(),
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
    getInstalledWorkerConfigPath: serviceMocks.getInstalledWorkerConfigPath,
    getServiceConfigForDisconnect: serviceMocks.getInstalledWorkerConfigPath,
  };
});

import { connectPersonalWorker, workerCommand } from './worker.js';

// Never query the host's user manager, even with a fixed systemctl PATH.
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: () => {
    throw new Error('User bus unavailable');
  },
}));

const tempDirs: string[] = [];

beforeEach(() => {
  isolateRunnerUnits(tempDirs);
});

afterEach(async () => {
  vi.unstubAllEnvs();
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
  serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue(undefined);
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

function importActualService() {
  return vi.importActual<typeof import('../worker/personal-worker-service.js')>(
    '../worker/personal-worker-service.js',
  );
}

async function runnerUnitPath(base: string) {
  const units = path.join(base, 'systemd', 'user');
  await fs.mkdir(units, { recursive: true });
  serviceMocks.getPersonalWorkerServiceTarget.mockReturnValue({
    ...serviceMocks.getPersonalWorkerServiceTarget(),
    servicePath: path.join(units, 'qwen-personal-worker.service'),
  });
  return path.join(units, 'qwen-worker-runner.service');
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
  it.runIf(process.platform === 'linux')(
    'checks runner roots before enrollment and again before saving a pairing',
    async () => {
      const base = await makeTempDir('worker-reconnect-');
      const configPath = await seedConfig(base, []);
      const original = await fs.readFile(configPath, 'utf8');
      const root = path.join(base, 'repo');
      await fs.mkdir(root);
      const manager = path.join(base, 'manager.json');
      const stateDir = path.join(root, 'state');
      await fs.writeFile(manager, JSON.stringify({ stateDir, logDir: base }));
      const unit = await runnerUnitPath(base);
      const install = () =>
        fs.writeFile(
          unit,
          `[Service]\nEnvironment=PATH=/usr/bin:/bin\nExecStart=/bin/qwen worker runner start --config "${configPath}" --manager-config "${manager}"\n`,
        );
      const fetchImpl = vi.fn(async () => {
        await install();
        return Response.json({ nodeId: 'new', deviceToken: 'fixture-device' });
      });
      const connect = (
        allowShell = false,
        serverUrl = 'https://gateway.example.com',
      ) =>
        connectPersonalWorker({
          configPath,
          serverUrl,
          roots: [root],
          allowShell,
          allowInsecureHttp: serverUrl.startsWith('http:'),
          enrollmentToken: 'test-pairing',
          fetchImpl,
        });
      await install();
      await expect(connect(true)).rejects.toThrow(/runner disable/);
      vi.spyOn(PersonalWorkerAgent.prototype, 'start').mockResolvedValue();
      const start = (...flags: string[]) =>
        runWorkerCli(['start', '--config', configPath, ...flags]);
      const disabled = /runner disable/;
      for (const shell of [[], ['--shell']]) {
        await expect(start(...shell)).rejects.toThrow(disabled);
        await expect(start('--root', root, ...shell)).rejects.toThrow(disabled);
      }
      await expect(
        connect(false, 'http://gateway.example.com'),
      ).rejects.toThrow(/runner disable/);
      await expect(connect()).rejects.toThrow(/outside worker roots/);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await fs.readFile(configPath, 'utf8')).toBe(original);
      await fs.unlink(unit);
      await expect(connect(false, 'http://127.0.0.1:8780')).rejects.toThrow(
        /outside worker roots/,
      );
      expect(fetchImpl).toHaveBeenCalledOnce();
      await fs.unlink(unit);
      await expect(connect(true)).rejects.toThrow(/runner disable/);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(await fs.readFile(configPath, 'utf8')).toBe(original);
    },
  );

  it.runIf(process.platform === 'linux').each(['same', 'different'])(
    'protects installed runner paths before widening worker roots for a %s pairing',
    async (profile) => {
      const base = await makeTempDir('qwen-worker-roots-runner-');
      const configPath = await seedConfig(base, []);
      const ownerDir = await makeTempDir('qwen-runner-owner-');
      const owner =
        profile === 'same' ? configPath : await seedConfig(ownerDir, []);
      const stateDir = path.join(base, 'state');
      const logDir = path.join(base, 'logs');
      const repo = path.join(base, 'repo');
      const manager = path.join(base, 'manager.json');
      const socketDir = path.join(base, 'socket');
      for (const dir of [stateDir, logDir, repo, socketDir])
        await fs.mkdir(dir);
      await fs.writeFile(
        manager,
        JSON.stringify({
          stateDir,
          logDir,
          dockerSocket: path.join(socketDir, 'docker.sock'),
        }),
      );
      await fs.writeFile(
        await runnerUnitPath(base),
        `[Service]\nEnvironment=PATH=/usr/bin:/bin\nExecStart=/bin/qwen worker runner start --config "${owner}" --manager-config "${manager}"\n`,
      );
      const add = (dir: string) =>
        runWorkerCli(['roots', 'add', dir, '--config', configPath]);
      const agent = vi.spyOn(PersonalWorkerAgent.prototype, 'start');
      agent.mockResolvedValue();
      const start = (...flags: string[]) =>
        runWorkerCli(['start', '--config', configPath, '--no-shell', ...flags]);
      for (const dir of [stateDir, logDir, socketDir]) {
        await expect(add(dir)).rejects.toThrow(/outside worker roots/);
        await expect(start('--root', dir)).rejects.toThrow(
          /outside worker roots/,
        );
      }
      if (profile === 'different') {
        await expect(add(ownerDir)).rejects.toThrow(/outside worker roots/);
        const fetchImpl = vi.fn();
        for (const allowShell of [false, true]) {
          await expect(
            connectPersonalWorker({
              configPath,
              serverUrl: 'https://gateway.example.com',
              roots: [stateDir],
              allowShell,
              enrollmentToken: 'test-pairing',
              fetchImpl,
            }),
          ).rejects.toThrow(/outside worker roots/);
        }
        expect(fetchImpl).not.toHaveBeenCalled();
      }
      const read = () => loadPersonalWorkerConfig(configPath);
      expect((await read())?.allowedRoots).toEqual([]);
      await add(repo);
      expect((await read())?.allowedRoots).toEqual([repo]);
      await start();
      await seedConfig(base, [stateDir]);
      await expect(start()).rejects.toThrow(/outside worker roots/);
      expect(agent).toHaveBeenCalledOnce();
      if (profile === 'different') {
        await runWorkerCli(['disconnect', '--config', configPath]);
        expect(await read()).toBeNull();
        expect(await loadPersonalWorkerConfig(owner)).not.toBeNull();
      }
    },
  );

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
    serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue(undefined);
    const addOut = await runWorkerCli([
      'roots',
      'add',
      rootB,
      '--restart',
      `--config=${configPath}`,
    ]);
    expect(serviceMocks.restartPersonalWorkerService).not.toHaveBeenCalled();
    expect(addOut).toContain(`+ ${rootB}`);
    expect(addOut).toContain('qwen worker start');
    expect(addOut).not.toContain('qpw_secret_never_printed');
    expect((await loadPersonalWorkerConfig(configPath))?.allowedRoots).toEqual([
      rootA,
      rootB,
    ]);

    // Remove rootA with installed service -> service restart hint.
    serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue(configPath);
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

  it('does not restart a worker using a different config', async () => {
    const base = await makeTempDir('qwen-worker-mismatch-');
    const configPath = await seedConfig(base, ['/existing']);
    const repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue('/other.json');
    const out = await runWorkerCli([
      'roots',
      'add',
      repo,
      '--restart',
      '--config',
      configPath,
    ]);
    expect(out).toContain('/other.json');
    expect(serviceMocks.restartPersonalWorkerService).not.toHaveBeenCalled();
  });

  it('does not commit pairing if cancelled while acquiring the config lock', async () => {
    const base = await makeTempDir('pw-cancel-');
    const repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    const configPath = await seedConfig(base, [repo]);
    const original = await fs.readFile(configPath, 'utf8');
    const controller = new AbortController();
    const lock = lockfile.lock;
    vi.spyOn(lockfile, 'lock').mockImplementationOnce(async (...args) => {
      const release = await lock(...args);
      controller.abort();
      return release;
    });
    await expect(
      connectPersonalWorker({
        configPath,
        serverUrl: 'https://gateway.example.com',
        roots: [repo],
        allowShell: false,
        enrollmentToken: 'test-pairing',
        signal: controller.signal,
        fetchImpl: async () =>
          Response.json({ nodeId: 'new', deviceToken: 'fixture-device' }),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readFile(configPath, 'utf8')).toBe(original);
  });

  it.skipIf(process.platform === 'win32')(
    'uses one physical config across pairing, status, roots and disconnect',
    async () => {
      const base = await makeTempDir('qwen-worker-link-');
      const physical = path.join(base, 'real');
      const repo = path.join(base, 'repo');
      await fs.mkdir(repo);
      await fs.mkdir(path.join(physical, 'sub'), { recursive: true });
      await fs.symlink(path.join(physical, 'sub'), path.join(base, 'alias'));
      const args = ['--config', `${base}/alias/../worker.json`];
      const target = path.join(physical, 'worker.json');
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({
          nodeId: 'paired',
          displayName: 'Test',
          deviceToken: 'fixture-device',
        }),
      );
      await runWorkerCli([
        'connect',
        '--server=https://gateway.example.com',
        '--token=test-pairing',
        '--root',
        repo,
        ...args,
      ]);
      expect(JSON.parse(await runWorkerCli(['status', ...args]))).toMatchObject(
        {
          configPath: target,
          nodeId: 'paired',
        },
      );
      expect(
        JSON.parse(await runWorkerCli(['roots', 'list', '--json', ...args]))
          .configPath,
      ).toBe(target);
      expect(await runWorkerCli(['disconnect', ...args])).toContain(target);
      expect(await loadPersonalWorkerConfig(target)).toBeNull();
      expect(
        await loadPersonalWorkerConfig(path.join(base, 'worker.json')),
      ).toBeNull();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps explicit, env-default, and whitespace-trimmed config paths physical across commands',
    async () => {
      const base = await makeTempDir('qwen-worker-shared-cfg-');
      const physical = path.join(base, 'real');
      const realDir = path.join(physical, 'sub');
      const repo = path.join(base, 'repo');
      await fs.mkdir(repo);
      await fs.mkdir(realDir, { recursive: true });
      await fs.symlink(realDir, path.join(base, 'alias'));
      await seedConfig(realDir, [repo]);
      const target = path.join(realDir, 'personal-worker.json');
      const linkDotDot = `${base}/alias/../sub/personal-worker.json`;
      const paddedArgs = ['--config', `  ${linkDotDot}  `];
      try {
        expect(
          JSON.parse(await runWorkerCli(['status', ...paddedArgs])),
        ).toMatchObject({
          configPath: target,
          nodeId: 'pw_node_ergo',
        });
        expect(
          JSON.parse(
            await runWorkerCli(['roots', 'list', '--json', ...paddedArgs]),
          ).configPath,
        ).toBe(target);

        vi.stubEnv('QWEN_PERSONAL_WORKER_CONFIG', linkDotDot);
        expect(JSON.parse(await runWorkerCli(['status']))).toMatchObject({
          configPath: target,
        });
        expect(
          JSON.parse(await runWorkerCli(['roots', 'list', '--json']))
            .configPath,
        ).toBe(target);
        await runWorkerCli(['disconnect']);
        expect(await loadPersonalWorkerConfig(target)).toBeNull();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('restarts the installed service when --restart is passed to roots add', async () => {
    const base = await makeTempDir('qwen-worker-roots-restart-');
    const rootA = path.join(base, 'repo-a');
    const rootB = path.join(base, 'repo-b');
    await fs.mkdir(rootA);
    await fs.mkdir(rootB);
    const configPath = await seedConfig(base, [rootA]);
    serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue(configPath);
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
      signal: expect.any(AbortSignal),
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
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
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
      signal: expect.any(AbortSignal),
    });
    expect(out).toContain('Installed personal worker service');
    expect(out).not.toMatch(/tok_enroll_stdin|device_secret_123/);

    serviceMocks.installPersonalWorkerService.mockRejectedValueOnce(
      new Error('systemctl --user restart failed'),
    );
    await expect(
      runWorkerCli([
        'connect',
        '--server=http://127.0.0.1:8780',
        `--root=${root}`,
        '--token=tok_svc_fail',
        '--install-service',
        `--config=${configPath}`,
      ]),
    ).rejects.toThrow(
      /Pairing succeeded and credentials were saved to config.*qwen worker service install --config /,
    );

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

  it('refuses disconnect while the installed service uses the config', async () => {
    const base = await makeTempDir('qwen-worker-disconnect-svc-');
    const root = path.join(base, 'repo');
    await fs.mkdir(root);
    const configPath = await seedConfig(base, [root]);

    serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue(null);
    await expect(
      runWorkerCli(['disconnect', '--config', configPath]),
    ).rejects.toThrow(/Cannot identify.*qwen worker service uninstall/);
    expect(await loadPersonalWorkerConfig(configPath)).not.toBeNull();

    serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue(undefined);
    const lock = lockfile.lock;
    vi.spyOn(lockfile, 'lock').mockImplementationOnce(async (...args) => {
      const release = await lock(...args);
      serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue(configPath);
      return release;
    });
    await expect(
      runWorkerCli(['disconnect', '--config', configPath]),
    ).rejects.toThrow(/qwen worker service uninstall/);
    expect(await loadPersonalWorkerConfig(configPath)).not.toBeNull();

    serviceMocks.getInstalledWorkerConfigPath.mockResolvedValue(
      path.join(base, 'other.json'),
    );
    await runWorkerCli(['disconnect', '--config', configPath]);
    expect(await loadPersonalWorkerConfig(configPath)).toBeNull();
  });

  it.runIf(process.platform === 'linux')(
    'keeps the pairing while a locally edited runner unit uses it',
    async () => {
      const base = await makeTempDir('qwen-worker-disconnect-runner-');
      const configPath = await seedConfig(base, []);
      const unit = await runnerUnitPath(base);
      await fs.writeFile(
        unit,
        `[Service]\nEnvironment=PATH=/usr/bin:/bin\nExecStart=/bin/qwen worker runner start --config "${configPath}"\nEnvironment=EXTRA=1\n`,
      );
      const disconnect = () =>
        runWorkerCli(['disconnect', '--config', configPath]);
      await expect(disconnect()).rejects.toThrow(/runner disable/);
      expect(await loadPersonalWorkerConfig(configPath)).not.toBeNull();
      await fs.unlink(unit);
      await disconnect();
      expect(await loadPersonalWorkerConfig(configPath)).toBeNull();
    },
  );

  it.runIf(process.platform === 'linux')(
    'keeps the login home runner pairing when the shell redirects HOME',
    async () => {
      const home = await makeTempDir('qwen-worker-login-');
      const configPath = await seedConfig(home, []);
      const actual = await importActualService();
      vi.spyOn(os, 'userInfo').mockReturnValue({
        ...os.userInfo(),
        homedir: home,
      });
      vi.stubEnv('XDG_CONFIG_HOME', undefined);
      vi.stubEnv('HOME', path.join(home, 'shell'));
      try {
        serviceMocks.getPersonalWorkerServiceTarget.mockImplementation(
          (options = {}) => ({
            ...actual.getPersonalWorkerServiceTarget(options),
            platform: 'linux',
            manager: 'systemd',
          }),
        );
        const dir = path.join(home, '.config/systemd/user');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
          path.join(dir, 'qwen-worker-runner.service'),
          `[Service]\nEnvironment=PATH=/usr/bin:/bin\nExecStart=/bin/qwen worker runner start --config "${configPath}"\n`,
        );
        await expect(
          runWorkerCli(['disconnect', '--config', configPath]),
        ).rejects.toThrow(/runner disable/);
        expect(await loadPersonalWorkerConfig(configPath)).not.toBeNull();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('refuses disconnect when the installed service definition is unreadable', async () => {
    const base = await makeTempDir('qwen-worker-disconnect-unreadable-');
    const root = path.join(base, 'repo');
    await fs.mkdir(root);
    const configPath = await seedConfig(base, [root]);
    const actual = await importActualService();
    const env = {
      platform: 'linux' as const,
      homedir: path.join(base, 'home'),
      env: {},
    };
    const { servicePath } = actual.getPersonalWorkerServiceTarget(env);
    // A directory at the definition path fails with a real EISDIR even when
    // the test process runs as root (chmod 000 would still be readable).
    await fs.mkdir(servicePath, { recursive: true });
    serviceMocks.getInstalledWorkerConfigPath.mockImplementation(() =>
      actual.getServiceConfigForDisconnect(env),
    );
    await expect(
      runWorkerCli(['disconnect', '--config', configPath]),
    ).rejects.toThrow(/Cannot identify.*qwen worker service uninstall/);
    expect(await loadPersonalWorkerConfig(configPath)).not.toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses disconnect when the service names the same config through a different alias spelling',
    async () => {
      const base = await makeTempDir('qwen-worker-disconnect-alias-');
      const realDir = path.join(base, 'real', 'sub');
      const alias = path.join(base, 'alias with spaces');
      const repo = path.join(base, 'repo');
      await fs.mkdir(repo);
      await fs.mkdir(realDir, { recursive: true });
      await fs.symlink(realDir, alias);
      const configPath = await seedConfig(realDir, [repo]);
      const actual = await importActualService();
      const env = {
        platform: 'linux' as const,
        homedir: path.join(base, 'home'),
        env: {},
      };
      const { servicePath } = actual.getPersonalWorkerServiceTarget(env);
      await fs.mkdir(path.dirname(servicePath), { recursive: true });
      // The definition names the config through the plain symlink spelling…
      const configArg = actual.escapeSystemdArg(
        path.join(alias, 'personal-worker.json'),
      );
      await fs.writeFile(
        servicePath,
        `[Service]\nExecStart=/usr/bin/node /opt/qwen/cli.js worker start --config ${configArg}\n`,
      );
      serviceMocks.getInstalledWorkerConfigPath.mockImplementation(() =>
        actual.getServiceConfigForDisconnect(env),
      );
      // …while disconnect targets it through a link/.. spelling. Both sides
      // must normalize physically before the equality check.
      await expect(
        runWorkerCli([
          'disconnect',
          '--config',
          `${alias}/../sub/personal-worker.json`,
        ]),
      ).rejects.toThrow(/would keep restarting without it/);
      expect(await loadPersonalWorkerConfig(configPath)).not.toBeNull();
    },
  );

  it('suppresses install summary on SIGINT during --install-service and preserves failure diagnostics on abort', async () => {
    const base = await makeTempDir('qwen-worker-install-sigint-');
    const root = path.join(base, 'repo');
    await fs.mkdir(root);
    const configPath = path.join(base, 'worker.json');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        nodeId: 'pw_sigint',
        displayName: 'SigintBox',
        deviceToken: 'device_secret_sigint',
      }),
    );

    serviceMocks.installPersonalWorkerService.mockImplementationOnce(
      async () => {
        process.emit('SIGINT', 'SIGINT');
        return {
          platform: 'linux',
          manager: 'systemd',
          serviceName: 'qwen-personal-worker.service',
          servicePath:
            '/home/me/.config/systemd/user/qwen-personal-worker.service',
          configPath,
        };
      },
    );

    const stderrChunks: string[] = [];
    const errSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrChunks.push(String(chunk));
        return true;
      });
    try {
      const out = await runWorkerCli([
        'connect',
        '--server=http://127.0.0.1:8780',
        `--root=${root}`,
        '--token=tok_sigint_ok',
        '--install-service',
        `--config=${configPath}`,
      ]);
      expect(process.exitCode).toBe(130);
      expect(out).not.toContain('Installed personal worker service');

      process.exitCode = undefined;
      stderrChunks.length = 0;
      serviceMocks.installPersonalWorkerService.mockImplementationOnce(
        async () => {
          process.emit('SIGINT', 'SIGINT');
          throw new Error('systemctl --user restart failed: unit died');
        },
      );
      await runWorkerCli([
        'connect',
        '--server=http://127.0.0.1:8780',
        `--root=${root}`,
        '--token=tok_sigint_fail',
        '--install-service',
        `--config=${configPath}`,
      ]);
      expect(process.exitCode).toBe(130);
      expect(stderrChunks.join('')).toContain(
        'Pairing succeeded and credentials were saved',
      );
      expect(stderrChunks.join('')).toContain('unit died');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('warns when service install succeeds at manager level but worker is not running', async () => {
    serviceMocks.installPersonalWorkerService.mockResolvedValue({
      platform: 'linux',
      manager: 'systemd',
      serviceName: 'qwen-personal-worker.service',
      servicePath: '/home/me/.config/systemd/user/qwen-personal-worker.service',
      configPath: '/home/me/.qwen/personal-worker.json',
      running: false,
    });
    const stderrChunks: string[] = [];
    const errSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrChunks.push(String(chunk));
        return true;
      });
    try {
      await runWorkerCli(['service', 'install']);
    } finally {
      errSpy.mockRestore();
    }
    expect(stderrChunks.join('')).toMatch(
      /worker is not running.*qwen worker service status.*qwen worker service logs/,
    );
  });
});
