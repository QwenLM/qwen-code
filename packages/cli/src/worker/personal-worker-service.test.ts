/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERSONAL_WORKER_PROTOCOL_VERSION } from './personal-worker-agent.js';
import {
  savePersonalWorkerConfig,
  type PersonalWorkerConfig,
} from './personal-worker-policy.js';
import {
  LAUNCHD_LABEL,
  SYSTEMD_UNIT_NAME,
  buildLaunchAgentPlist,
  buildServicePathEnv,
  buildSystemdUserUnit,
  escapePlistXml,
  escapeSystemdArg,
  escapeSystemdEnvValue,
  getPersonalWorkerServiceStatus,
  getPersonalWorkerServiceTarget,
  getServiceConfigForDisconnect,
  installPersonalWorkerService,
  getInstalledWorkerConfigPath,
  readPersonalWorkerServiceLogs,
  resolveWorkerProgramArguments,
  restartPersonalWorkerService,
  uninstallPersonalWorkerService,
  type CommandRunner,
  type PersonalWorkerServiceEnv,
  type StreamingCommandRunner,
} from './personal-worker-service.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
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

async function writeValidConfig(
  dir: string,
  overrides: Partial<PersonalWorkerConfig> = {},
): Promise<{ configPath: string; root: string }> {
  const root = path.join(dir, 'workspace');
  await fs.mkdir(root, { recursive: true });
  const configPath = path.join(dir, '.qwen', 'personal-worker.json');
  await savePersonalWorkerConfig(
    {
      version: 1,
      serverUrl: 'http://127.0.0.1:8780',
      nodeId: 'pw_node_svc',
      deviceToken: 'qpw_super_secret_token_never_in_unit',
      displayName: 'Test Mac',
      allowedRoots: [root],
      allowShell: true,
      ...overrides,
    },
    configPath,
  );
  return { configPath, root };
}

describe('personal-worker-service templates, escaping, and entry resolution', () => {
  it('escapes XML values and rejects control characters', () => {
    expect(escapePlistXml(`/Users/a&b/<c>/"d"/'e'`)).toBe(
      '/Users/a&amp;b/&lt;c&gt;/&quot;d&quot;/&apos;e&apos;',
    );
    expect(() => escapePlistXml('/tmp/bad\nline')).toThrow(
      /invalid control characters/,
    );
  });

  it('escapes systemd ExecStart arguments and Environment values safely', () => {
    expect(escapeSystemdArg('/usr/bin/node')).toBe('/usr/bin/node');
    expect(escapeSystemdArg('/home/alice/my dir/100% $HOME/"x"\\y')).toBe(
      '"/home/alice/my dir/100%% $$HOME/\\"x\\"\\\\y"',
    );
    expect(escapeSystemdEnvValue('/opt/a%b/"c"\\d:/usr/bin')).toBe(
      '/opt/a%%b/\\"c\\"\\\\d:/usr/bin',
    );
    expect(() => escapeSystemdArg('ok\nExecStart=/evil')).toThrow(
      /invalid control characters/,
    );
    expect(() => escapeSystemdEnvValue('/usr/bin\r\nBad=1')).toThrow(
      /invalid control characters/,
    );
  });

  it('builds LaunchAgent plist and systemd user unit with zero secrets', () => {
    const plist = buildLaunchAgentPlist({
      label: LAUNCHD_LABEL,
      programArguments: [
        '/Users/alice/opt/node22/bin/node',
        '/Users/alice/opt/qwen & code/dist/cli.js',
        'worker',
        'start',
      ],
      pathEnv: '/Users/alice/opt/node22/bin:/opt/homebrew/bin:/usr/bin:/bin',
      stdoutLogPath: '/Users/alice/.qwen/logs/personal-worker.out.log',
      stderrLogPath: '/Users/alice/.qwen/logs/personal-worker.err.log',
    });

    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<key>KeepAlive</key>\n  <true/>');
    expect(plist).toContain(
      '<key>ThrottleInterval</key>\n  <integer>5</integer>',
    );
    expect(plist).toContain(
      '<string>/Users/alice/opt/qwen &amp; code/dist/cli.js</string>',
    );
    expect(plist).not.toContain('deviceToken');
    expect(plist).not.toContain('--token');

    const unit = buildSystemdUserUnit({
      programArguments: [
        '/usr/bin/node',
        '/opt/qwen/dist/cli.js',
        'worker',
        'start',
        '--config',
        '/home/user/100% $cfg/worker.json',
      ],
      pathEnv: '/usr/local/bin:/usr/bin:/bin',
    });
    expect(unit).toContain(
      'ExecStart=/usr/bin/node /opt/qwen/dist/cli.js worker start --config "/home/user/100%% $$cfg/worker.json"',
    );
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('SuccessExitStatus=143');
    expect(unit).toContain('StandardOutput=journal');
  });

  it('persists the engine selection as service environment, not service arguments', () => {
    const programArguments = [
      '/opt/node/bin/node',
      '/opt/qwen/cli-entry.js',
      'worker',
      'start',
    ];
    const plist = buildLaunchAgentPlist({
      label: LAUNCHD_LABEL,
      programArguments,
      pathEnv: '/usr/bin:/bin',
      extraEnv: { QWEN_ENGINE: 'legacy' },
      stdoutLogPath: '/Users/alice/.qwen/logs/personal-worker.out.log',
      stderrLogPath: '/Users/alice/.qwen/logs/personal-worker.err.log',
    });
    expect(plist).toContain(
      '<key>EnvironmentVariables</key>\n  <dict>\n' +
        '    <key>PATH</key>\n    <string>/usr/bin:/bin</string>\n' +
        '    <key>QWEN_ENGINE</key>\n    <string>legacy</string>\n  </dict>',
    );
    expect(plist).not.toContain('--engine');

    const unit = buildSystemdUserUnit({
      programArguments,
      pathEnv: '/usr/bin:/bin',
      extraEnv: { QWEN_ENGINE: 'legacy' },
    });
    expect(unit).toContain('Environment="PATH=/usr/bin:/bin"');
    expect(unit).toContain('Environment="QWEN_ENGINE=legacy"');
    expect(unit).not.toContain('--engine');
  });

  it('resolves program arguments for Node, Bun AOT, stable QWEN_CODE_CLI, and rejects tsx/missing entries', async () => {
    const baseEnv: PersonalWorkerServiceEnv = {
      homedir: '/Users/alice',
      execPath: '/opt/node/bin/node',
      cliEntry: '/opt/qwen/dist/cli.js',
      isCompiledBun: false,
      env: {},
    };
    expect(resolveWorkerProgramArguments({ env: baseEnv })).toEqual([
      '/opt/node/bin/node',
      '/opt/qwen/dist/cli.js',
      'worker',
      'start',
    ]);
    expect(
      resolveWorkerProgramArguments({
        configPath: '/Users/alice/.qwen/personal-worker.json',
        env: baseEnv,
      }),
    ).toEqual([
      '/opt/node/bin/node',
      '/opt/qwen/dist/cli.js',
      'worker',
      'start',
    ]);
    expect(
      resolveWorkerProgramArguments({
        configPath: '/Users/alice/custom/worker.json',
        env: baseEnv,
      }),
    ).toEqual([
      '/opt/node/bin/node',
      '/opt/qwen/dist/cli.js',
      'worker',
      'start',
      '--config',
      '/Users/alice/custom/worker.json',
    ]);

    // Bun AOT compiled binary omits virtual /$bunfs/root/cli.js.
    expect(
      resolveWorkerProgramArguments({
        env: {
          homedir: '/Users/alice',
          execPath: '/usr/local/bin/qwen',
          cliEntry: '/$bunfs/root/cli.js',
          isCompiledBun: true,
          env: {},
        },
      }),
    ).toEqual(['/usr/local/bin/qwen', 'worker', 'start']);

    // Valid executable QWEN_CODE_CLI launcher is preferred without realpathing
    // into prunable managed-npm version directories.
    const binDir = await makeTempDir('qwen-launcher-');
    const launcher = path.join(binDir, 'qwen');
    await fs.writeFile(launcher, '#!/bin/sh\nexec node cli.js "$@"\n', {
      mode: 0o755,
    });
    expect(
      resolveWorkerProgramArguments({
        env: {
          homedir: '/Users/alice',
          execPath: '/opt/node/bin/node',
          cliEntry: '/Users/alice/.qwen/updates/npm/0.32.0/cli.js',
          isCompiledBun: false,
          env: { QWEN_CODE_CLI: launcher },
        },
      }),
    ).toEqual([launcher, 'worker', 'start']);

    // The engine selection travels as service environment, never as an argument
    // that a published 0.x cli-entry.js would reject.
    const dualLauncher = path.join(binDir, 'cli-entry.js');
    await fs.copyFile(launcher, dualLauncher);
    expect(
      resolveWorkerProgramArguments({
        env: {
          ...baseEnv,
          env: { QWEN_CODE_CLI: dualLauncher, QWEN_ENGINE: 'legacy' },
        },
      }),
    ).toEqual([dualLauncher, 'worker', 'start']);

    // Shebang-less .js QWEN_CODE_CLI (e.g. vendored desktop bundle) is skipped
    // instead of generating an ENOEXEC service unit.
    const shebanglessJs = path.join(binDir, 'cli.js');
    await fs.writeFile(shebanglessJs, 'console.log("no shebang");\n', {
      mode: 0o755,
    });
    expect(
      resolveWorkerProgramArguments({
        env: {
          ...baseEnv,
          env: { QWEN_CODE_CLI: shebanglessJs },
        },
      }),
    ).toEqual([
      '/opt/node/bin/node',
      '/opt/qwen/dist/cli.js',
      'worker',
      'start',
    ]);

    if (process.platform !== 'win32') {
      // Extensionless symlink to shebang-less .js is also rejected.
      const linkToNoShebang = path.join(binDir, 'qwen-no-shebang');
      await fs.symlink(shebanglessJs, linkToNoShebang);
      expect(
        resolveWorkerProgramArguments({
          env: { ...baseEnv, env: { QWEN_CODE_CLI: linkToNoShebang } },
        }),
      ).toEqual([
        '/opt/node/bin/node',
        '/opt/qwen/dist/cli.js',
        'worker',
        'start',
      ]);

      // Extensionless symlink to a .ts file cannot bypass TS dev rejection.
      const tsFile = path.join(binDir, 'entry.ts');
      await fs.writeFile(tsFile, '#!/usr/bin/env tsx\nexport {};\n', {
        mode: 0o755,
      });
      const linkToTs = path.join(binDir, 'qwen-ts-link');
      await fs.symlink(tsFile, linkToTs);
      expect(
        resolveWorkerProgramArguments({
          env: { ...baseEnv, env: { QWEN_CODE_CLI: linkToTs } },
        }),
      ).toEqual([
        '/opt/node/bin/node',
        '/opt/qwen/dist/cli.js',
        'worker',
        'start',
      ]);
    }

    // npm run dev sets QWEN_CODE_CLI to .../scripts/dev.js alongside a .ts
    // cliEntry; both fail fast instead of installing scripts/dev.js.
    const devScriptsDir = path.join(binDir, 'scripts');
    await fs.mkdir(devScriptsDir, { recursive: true });
    const devLauncher = path.join(devScriptsDir, 'dev.js');
    await fs.writeFile(devLauncher, '#!/usr/bin/env node\n', { mode: 0o755 });
    expect(() =>
      resolveWorkerProgramArguments({
        env: {
          ...baseEnv,
          cliEntry: '/repo/packages/cli/index.ts',
          env: { QWEN_CODE_CLI: devLauncher },
        },
      }),
    ).toThrow(/TypeScript dev entry/);
    expect(() =>
      resolveWorkerProgramArguments({
        env: { ...baseEnv, cliEntry: path.join(devScriptsDir, 'start.js') },
      }),
    ).toThrow(/dev launcher/);
    expect(() =>
      resolveWorkerProgramArguments({
        env: {
          ...baseEnv,
          env: { QWEN_CODE_CLI: devLauncher },
        },
      }),
    ).toThrow(/dev launcher/);

    // Interpreted runtime rejects dev .ts/.tsx entries, missing entries, and /$bunfs.
    for (const badEntry of [
      '/repo/packages/cli/src/index.ts',
      '/repo/packages/cli/src/app.tsx',
    ]) {
      expect(() =>
        resolveWorkerProgramArguments({
          env: { ...baseEnv, cliEntry: badEntry },
        }),
      ).toThrow(/TypeScript dev entry/);
    }
    for (const missingEntry of [null, '', '   ', '/$bunfs/root/cli.js']) {
      expect(() =>
        resolveWorkerProgramArguments({
          env: { ...baseEnv, cliEntry: missingEntry },
        }),
      ).toThrow(/Cannot determine a runnable Qwen Code CLI entry point/);
    }

    // Rejects empty explicit --config "".
    expect(() =>
      resolveWorkerProgramArguments({ configPath: '  ', env: baseEnv }),
    ).toThrow(/--config path must be non-empty/);
  });

  it('deduplicates PATH entries, prioritizes node bin, and strips unsafe/relative segments', () => {
    const built = buildServicePathEnv(
      '/Users/alice/opt/node22/bin/node',
      'relative/bin:/usr/bin:/Users/alice/opt/node22/bin:/bad\npath:/custom/bin',
      'darwin',
    );
    expect(built).toBe(
      '/Users/alice/opt/node22/bin:/usr/bin:/custom/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin',
    );
  });
});

describe.each(['darwin', 'linux'] as const)(
  '%s service definition',
  (platform) => {
    it('preserves an unreadable definition without touching the manager', async () => {
      const home = await makeTempDir('pw-service-unreadable-');
      await writeValidConfig(home);
      const env = {
        platform,
        homedir: home,
        uid: 501,
        env: {},
        runCommand: vi.fn(),
      };
      const { servicePath } = getPersonalWorkerServiceTarget(env);
      await fs.mkdir(path.dirname(servicePath), { recursive: true });
      await fs.writeFile(servicePath, 'previous');
      const read = fs.readFile;
      const spy = vi
        .spyOn(fs, 'readFile')
        .mockImplementation(async (file, options) => {
          if (file === servicePath)
            throw Object.assign(new Error('cannot read definition'), {
              code: 'EACCES',
            });
          return read(file, options);
        });
      try {
        await expect(
          installPersonalWorkerService({ env }),
        ).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        spy.mockRestore();
      }
      expect(env.runCommand).not.toHaveBeenCalled();
      expect(await read(servicePath, 'utf8')).toBe('previous');
    });

    it('reports an unreadable definition as unidentifiable, never absent', async () => {
      const home = await makeTempDir('pw-service-unreadable-attr-');
      await writeValidConfig(home);
      const env: PersonalWorkerServiceEnv = {
        platform,
        homedir: home,
        uid: 501,
        env: {},
      };
      const { servicePath } = getPersonalWorkerServiceTarget(env);
      await fs.mkdir(path.dirname(servicePath), { recursive: true });
      await fs.writeFile(servicePath, 'previous');
      const read = fs.readFile;
      const spy = vi
        .spyOn(fs, 'readFile')
        .mockImplementation(async (file, options) => {
          if (file === servicePath)
            throw Object.assign(new Error('cannot read definition'), {
              code: 'EACCES',
            });
          return read(file, options);
        });
      try {
        expect(await getInstalledWorkerConfigPath(env)).toBeNull();
        expect(await getServiceConfigForDisconnect(env)).toBeNull();
      } finally {
        spy.mockRestore();
      }
      // A directory at the service path fails with a real EISDIR even when
      // the test process runs as root; the service lock must not fail open.
      await fs.rm(servicePath);
      await fs.mkdir(servicePath);
      expect(await getInstalledWorkerConfigPath(env)).toBeNull();
      expect(await getServiceConfigForDisconnect(env)).toBeNull();
      // ENOENT alone still means absent.
      await fs.rm(servicePath, { recursive: true });
      expect(await getInstalledWorkerConfigPath(env)).toBeUndefined();
    });

    it('identifies the installed config and separates read and manager errors', async () => {
      const home = await makeTempDir('pw-service-status-');
      await writeValidConfig(home, { nodeId: 'other' });
      const { configPath } = await writeValidConfig(
        path.join(
          home,
          process.platform === 'win32' ? 'a & b $100%' : 'a & "b" $100%',
        ),
        { nodeId: 'custom' },
      );
      const env: PersonalWorkerServiceEnv = {
        platform,
        homedir: home,
        uid: 501,
        env: {},
        cliEntry: '/opt/qwen/cli.js',
        sleep: async () => {},
        runCommand: (_cmd, args) =>
          args[0] === 'print'
            ? { status: 113, stdout: '', stderr: 'Could not find service' }
            : { status: 0, stdout: '', stderr: '' },
      };
      const { servicePath } = await installPersonalWorkerService({
        configPath,
        env,
      });
      expect(await fs.readFile(servicePath, 'utf8')).not.toContain(
        'QWEN_ENGINE',
      );
      env.runCommand = () => ({
        status: 1,
        stdout: '',
        stderr: 'manager unavailable',
      });
      expect(await getPersonalWorkerServiceStatus({ env })).toMatchObject({
        configPath,
        serviceConfigPath: configPath,
        worker: { nodeId: 'custom' },
        state: 'unknown',
        managerError: 'manager unavailable',
      });
      await fs.writeFile(configPath, '{"deviceToken":"test-secret",bad}');
      const broken = await getPersonalWorkerServiceStatus({ env });
      expect(broken).toMatchObject({
        configPresent: true,
        configError: expect.any(String),
      });
      expect(JSON.stringify(broken)).not.toContain('test-secret');
      await fs.writeFile(servicePath, 'unrecognized');
      const unknown = await getPersonalWorkerServiceStatus({ env });
      expect(unknown.serviceConfigPath).toBeNull();
      expect(unknown).not.toHaveProperty('worker');
    });
  },
);

describe('personal-worker-service macOS launchd lifecycle', () => {
  it('installs plist with 0600 mode, handles bootout wait and transient bootstrap retry, and parses multi-word state', async () => {
    const home = await makeTempDir('qwen-svc-mac-');
    await writeValidConfig(home);

    let printChecks = 0;
    let bootstrapAttempts = 0;
    const runCommand: CommandRunner = (_cmd, args) => {
      if (args[0] === 'bootout') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'print') {
        printChecks += 1;
        if (printChecks === 1) {
          return { status: 0, stdout: 'state = running\n', stderr: '' };
        }
        if (printChecks === 2) {
          return { status: 113, stdout: '', stderr: 'Could not find service' };
        }
        return {
          status: 0,
          stdout: 'state = running\npid = 4321\n',
          stderr: '',
        };
      }
      if (args[0] === 'bootstrap') {
        bootstrapAttempts += 1;
        return bootstrapAttempts === 1
          ? {
              status: 5,
              stdout: '',
              stderr: 'Bootstrap failed: 5: Input/output error\n',
            }
          : { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    };
    const sleep = vi.fn(async () => {});
    const env: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      execPath: '/Users/alice/opt/node22/bin/node',
      cliEntry: '/Users/alice/opt/qwen-code/dist/cli.js',
      isCompiledBun: false,
      env: { PATH: '/opt/homebrew/bin:/usr/bin', QWEN_ENGINE: 'legacy' },
      runCommand,
      sleep,
    };

    const result = await installPersonalWorkerService({ env });
    expect(result.serviceName).toBe(LAUNCHD_LABEL);
    expect(await getInstalledWorkerConfigPath(env)).not.toBeUndefined();
    expect(printChecks).toBe(3);
    expect(result.running).toBe(true);
    expect(bootstrapAttempts).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(2);

    const plistContent = await fs.readFile(result.servicePath, 'utf8');
    expect(plistContent).toContain('<key>RunAtLoad</key>');
    expect(plistContent).toContain('<key>KeepAlive</key>');
    expect(plistContent).not.toContain('qpw_super_secret_token_never_in_unit');
    expect(plistContent).not.toContain('--config');
    expect(plistContent).toContain(
      '<key>QWEN_ENGINE</key>\n    <string>legacy</string>',
    );
    expect(plistContent).not.toContain('--engine');
    if (process.platform !== 'win32') {
      expect((await fs.stat(result.servicePath)).mode & 0o777).toBe(0o600);
    }

    // Status preserves multi-word launchctl state (e.g. "not running") and never leaks token.
    const status = await getPersonalWorkerServiceStatus({
      env: {
        ...env,
        runCommand: () => ({
          status: 0,
          stdout:
            'gui/501/com.qwen.personal-worker = {\n  state = not running\n  last exit code = 143\n}\n',
          stderr: '',
        }),
      },
    });
    expect(status).toMatchObject({
      installed: true,
      loaded: true,
      running: false,
      state: 'not running',
      pid: null,
      lastExitCode: 143,
      configPresent: true,
    });
    expect(JSON.stringify(status)).not.toContain(
      'qpw_super_secret_token_never_in_unit',
    );
  });

  it('reports clear bootout timeout and rolls back plist on bootstrap failure', async () => {
    const home = await makeTempDir('qwen-svc-mac-rb-');
    await writeValidConfig(home);
    const baseEnv: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      execPath: '/usr/bin/node',
      cliEntry: '/opt/qwen/cli.js',
      isCompiledBun: false,
      env: {},
      sleep: async () => {},
    };

    // Bootout succeeds (status 0) but print stays loaded through all retries -> clear timeout message.
    await expect(
      installPersonalWorkerService({
        env: {
          ...baseEnv,
          runCommand: () => ({
            status: 0,
            stdout: 'state = running',
            stderr: '',
          }),
        },
      }),
    ).rejects.toThrow(/Timed out waiting for launchd to unload/);

    const failRun: CommandRunner = (_cmd, args) =>
      args[0] === 'bootstrap'
        ? { status: 1, stdout: '', stderr: 'Permission denied' }
        : { status: 113, stdout: '', stderr: 'Could not find service' };
    const env = { ...baseEnv, runCommand: failRun };
    const target = getPersonalWorkerServiceTarget(env);

    await expect(installPersonalWorkerService({ env })).rejects.toThrow(
      /launchctl bootstrap failed: Permission denied/,
    );
    await expect(fs.stat(target.servicePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    // Reinstall failure restores prior plist content.
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '<previous-plist/>\n', 'utf8');
    await expect(installPersonalWorkerService({ env })).rejects.toThrow(
      /launchctl bootstrap failed/,
    );
    expect(await fs.readFile(target.servicePath, 'utf8')).toBe(
      '<previous-plist/>\n',
    );
  });

  it('preserves plist unless launchctl print explicitly confirms not found, and passes -- to tail', async () => {
    const home = await makeTempDir('qwen-svc-mac-un-');
    const { configPath } = await writeValidConfig(home);
    const baseEnv: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
      env: {},
    };
    const target = getPersonalWorkerServiceTarget(baseEnv);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '<plist/>', 'utf8');

    // Non-113 probe failure must NOT delete plist.
    await expect(
      uninstallPersonalWorkerService({
        env: {
          ...baseEnv,
          runCommand: (_cmd, args) =>
            args[0] === 'bootout'
              ? { status: 1, stdout: '', stderr: 'Operation not permitted' }
              : { status: 1, stdout: '', stderr: 'Unrecognized domain' },
        },
      }),
    ).rejects.toThrow(/launchctl bootout failed/);
    expect(await getInstalledWorkerConfigPath(baseEnv)).not.toBeUndefined();

    // Status 113 confirms unloaded -> removes plist while keeping config.
    const uninstalled = await uninstallPersonalWorkerService({
      env: {
        ...baseEnv,
        runCommand: (_cmd, args) =>
          args[0] === 'bootout'
            ? { status: 3, stdout: '', stderr: 'No such process' }
            : { status: 113, stdout: '', stderr: 'Could not find service' },
      },
    });
    expect(uninstalled.removed).toBe(true);
    expect(await getInstalledWorkerConfigPath(baseEnv)).toBeUndefined();
    expect(await fs.readFile(configPath, 'utf8')).toContain('pw_node_svc');

    // Restart falls back to bootstrap when kickstart reports not loaded.
    await fs.writeFile(target.servicePath, '<plist/>', 'utf8');
    const calls: string[][] = [];
    await restartPersonalWorkerService({
      env: {
        ...baseEnv,
        runCommand: (_cmd, args) => {
          calls.push([...args]);
          return args[0] === 'kickstart'
            ? { status: 113, stdout: '', stderr: 'Could not find service' }
            : { status: 0, stdout: '', stderr: '' };
        },
      },
    });
    expect(calls).toEqual([
      ['kickstart', '-k', `gui/501/${LAUNCHD_LABEL}`],
      ['bootstrap', 'gui/501', target.servicePath],
    ]);

    // Logs tail lines and pass `--` before file paths in follow mode.
    await fs.mkdir(target.logDir!, { recursive: true });
    await fs.writeFile(target.stdoutLogPath!, 'line1\nline2\nline3\n', 'utf8');
    await fs.writeFile(target.stderrLogPath!, 'err1\nerr2\n', 'utf8');
    const tailed = await readPersonalWorkerServiceLogs({
      lines: 2,
      env: baseEnv,
    });
    expect(tailed.output).toContain('line2\nline3\n');
    expect(tailed.output).not.toContain('line1');
    await fs.writeFile(
      target.stdoutLogPath!,
      'x'.repeat(2 * 1024 * 1024) + '\nlast\n',
    );
    const capped = await readPersonalWorkerServiceLogs({
      lines: 50,
      env: baseEnv,
    });
    expect(capped.output).toContain('truncated');
    expect(capped.output).toContain('last');

    const streamCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const runStreamingCommand: StreamingCommandRunner = async (cmd, args) => {
      streamCalls.push({ cmd, args });
      return 0;
    };
    await readPersonalWorkerServiceLogs({
      lines: 25,
      follow: true,
      env: { ...baseEnv, runStreamingCommand },
    });
    expect(streamCalls).toEqual([
      {
        cmd: 'tail',
        args: [
          '-n',
          '25',
          '-f',
          '--',
          target.stdoutLogPath!,
          target.stderrLogPath!,
        ],
      },
    ]);
  });
});

describe('personal-worker-service Linux systemd --user lifecycle', () => {
  it('installs, inspects, restarts, reads journalctl logs, and uninstalls safely', async () => {
    const home = await makeTempDir('qwen-svc-linux-');
    const xdg = path.join(home, 'xdg-cfg');
    const customCfgDir = await makeTempDir('qwen-svc-custom-cfg-');
    const { configPath } = await writeValidConfig(customCfgDir);

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const runCommand: CommandRunner = (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'systemctl' && args[1] === 'show') {
        return {
          status: 0,
          stdout:
            'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=7777\nUnitFileState=enabled\n',
          stderr: '',
        };
      }
      if (cmd === 'journalctl') {
        return { status: 0, stdout: 'Dec 26 worker started\n', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const env: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      execPath: '/usr/bin/node',
      cliEntry: '/opt/qwen/dist/cli.js',
      isCompiledBun: false,
      env: {
        XDG_CONFIG_HOME: xdg,
        PATH: '/usr/local/bin:/usr/bin',
        QWEN_ENGINE: 'legacy',
      },
      runCommand,
    };

    const installed = await installPersonalWorkerService({ configPath, env });
    expect(installed.servicePath).toBe(
      path.join(xdg, 'systemd', 'user', SYSTEMD_UNIT_NAME),
    );
    const unitContent = await fs.readFile(installed.servicePath, 'utf8');
    expect(unitContent).toContain(`worker start --config ${configPath}`);
    expect(unitContent).toContain('Environment="QWEN_ENGINE=legacy"');
    expect(unitContent).not.toContain('--engine');
    expect(unitContent).not.toContain('qpw_super_secret_token_never_in_unit');

    for (const clientVersion of ['0.35.0', '0.36.0']) {
      vi.stubEnv('CLI_VERSION', clientVersion);
      const status = await getPersonalWorkerServiceStatus({ configPath, env });
      expect(status).toMatchObject({
        installed: true,
        loaded: true,
        running: true,
        state: 'active (running)',
        pid: 7777,
        unitFileState: 'enabled',
        queryingCli: {
          clientVersion,
          protocolVersion: PERSONAL_WORKER_PROTOCOL_VERSION,
        },
        worker: { nodeId: 'pw_node_svc' },
      });
      expect(status.worker).not.toHaveProperty('clientVersion');
      expect(status.worker).not.toHaveProperty('protocolVersion');
    }

    const logs = await readPersonalWorkerServiceLogs({ lines: 15, env });
    expect(logs.output).toBe('Dec 26 worker started\n');

    await restartPersonalWorkerService({ env });
    const uninstalled = await uninstallPersonalWorkerService({ env });
    expect(uninstalled.removed).toBe(true);
    expect(await getInstalledWorkerConfigPath(env)).toBeUndefined();
  });

  it('keeps systemd unit on D-Bus error or activating state during uninstall, and removes when confirmed stopped', async () => {
    const home = await makeTempDir('qwen-svc-linux-un-');
    const baseEnv: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      env: {},
    };
    const target = getPersonalWorkerServiceTarget(baseEnv);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '[Unit]\n', 'utf8');

    // D-Bus failure (show returns exit 1) must preserve unit file.
    await expect(
      uninstallPersonalWorkerService({
        env: {
          ...baseEnv,
          runCommand: (_cmd, args) =>
            args[1] === 'disable'
              ? { status: 1, stdout: '', stderr: 'Failed to connect to bus' }
              : { status: 1, stdout: '', stderr: 'Failed to connect to bus' },
        },
      }),
    ).rejects.toThrow(/unable to verify unit state/);
    expect(await getInstalledWorkerConfigPath(baseEnv)).not.toBeUndefined();

    // ActiveState=activating (still starting) must preserve unit file.
    await expect(
      uninstallPersonalWorkerService({
        env: {
          ...baseEnv,
          runCommand: (_cmd, args) =>
            args[1] === 'disable'
              ? { status: 1, stdout: '', stderr: 'Unit busy' }
              : {
                  status: 0,
                  stdout: 'LoadState=loaded\nActiveState=activating\n',
                  stderr: '',
                },
        },
      }),
    ).rejects.toThrow(/unit is still activating/);
    expect(await getInstalledWorkerConfigPath(baseEnv)).not.toBeUndefined();

    // Confirmed inactive -> removes unit file and verifies daemon-reload.
    await expect(
      uninstallPersonalWorkerService({
        env: {
          ...baseEnv,
          runCommand: (_cmd, args) => {
            if (args[1] === 'disable') {
              return { status: 1, stdout: '', stderr: 'Already disabled' };
            }
            if (args[1] === 'show') {
              return {
                status: 0,
                stdout: 'LoadState=loaded\nActiveState=inactive\n',
                stderr: '',
              };
            }
            return { status: 1, stdout: '', stderr: 'reload failed' };
          },
        },
      }),
    ).rejects.toThrow(/daemon-reload failed: reload failed/);
    expect(await getInstalledWorkerConfigPath(baseEnv)).toBeUndefined();
  });

  it('rolls back systemd unit on restart failure, propagates QWEN_PERSONAL_WORKER_CONFIG, and handles unsupported platforms', async () => {
    const home = await makeTempDir('qwen-svc-linux-fail-');
    await writeValidConfig(home);
    const baseEnv: PersonalWorkerServiceEnv = {
      platform: 'linux',
      homedir: home,
      execPath: '/usr/bin/node',
      cliEntry: '/opt/qwen/dist/cli.js',
      isCompiledBun: false,
      env: {},
    };
    const target = getPersonalWorkerServiceTarget(baseEnv);

    // Fresh install failing at restart disables the unit before removing it.
    const rollbackCalls: string[][] = [];
    await expect(
      installPersonalWorkerService({
        env: {
          ...baseEnv,
          runCommand: (_cmd, args) => {
            rollbackCalls.push([...args]);
            return args[1] === 'restart'
              ? { status: 1, stdout: '', stderr: 'Unit failed to start' }
              : { status: 0, stdout: '', stderr: '' };
          },
        },
      }),
    ).rejects.toThrow(/systemctl --user restart failed: Unit failed to start/);
    expect(rollbackCalls).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', SYSTEMD_UNIT_NAME],
      ['--user', 'restart', SYSTEMD_UNIT_NAME],
      ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME],
      ['--user', 'daemon-reload'],
    ]);
    await expect(fs.stat(target.servicePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    // Env-overridden config path outside ~/.qwen/personal-worker.json still pins --config.
    const envCfgDir = await makeTempDir('qwen-svc-env-cfg-');
    const { configPath: envConfigPath } = await writeValidConfig(envCfgDir);
    const envInstalled = await installPersonalWorkerService({
      env: {
        ...baseEnv,
        env: { QWEN_PERSONAL_WORKER_CONFIG: envConfigPath },
        runCommand: () => ({ status: 0, stdout: '', stderr: '' }),
      },
    });
    expect(await fs.readFile(envInstalled.servicePath, 'utf8')).toContain(
      `--config ${envConfigPath}`,
    );

    // Unsupported platform fails cleanly; invalid --lines rejected.
    await expect(
      installPersonalWorkerService({ env: { platform: 'win32' } }),
    ).rejects.toThrow(/supported on macOS \(launchd\) and Linux/);
    expect(
      await getInstalledWorkerConfigPath({ platform: 'win32' }),
    ).toBeUndefined();
    await expect(
      readPersonalWorkerServiceLogs({ lines: 0, env: baseEnv }),
    ).rejects.toThrow(/--lines must be an integer/);
  });
});
