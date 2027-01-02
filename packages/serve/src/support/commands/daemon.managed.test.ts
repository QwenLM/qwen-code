/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';

const sanitizeTerminalText = vi.hoisted(() =>
  vi.fn((value: string) => value.replace(/\p{Cc}/gu, '')),
);

vi.mock('../utils/terminal-text.js', () => ({
  sanitizeTerminalText,
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(() => {
    throw new Error('unexpected daemon spawn');
  }),
}));

const mockedProcessLiveness = vi.hoisted(() => ({
  alivePids: new Set<number>(),
}));

vi.mock('../../daemon-discovery.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../daemon-discovery.js')>();
  return {
    ...actual,
    currentPidNamespace: () => 'pid:[1]',
    isProcessAlive: (pid: number) => mockedProcessLiveness.alivePids.has(pid),
  };
});

import {
  buildDaemonRestartPlan,
  buildDaemonStartArgs,
  buildDaemonStartEnv,
  daemonCommand,
  followFile,
  processStartTime,
  runDaemonRestart,
  stopTimeoutForRecord,
  waitForDaemonReady,
  type DaemonRestartDeps,
  type DaemonRestartPlan,
} from './daemon.js';
import {
  DAEMON_DETAIL_AUTH_REQUIRED,
  MANAGED_STOP_TIMEOUT_MS,
  resolveManagedLocalLogFile,
} from './daemon-managed.js';
import {
  readDaemonToken,
  writeDaemonDiscovery,
  writeDaemonToken,
  type DaemonDiscoveryRecord,
} from '../../daemon-discovery.js';
import { SUPPORTED_MANAGED_LOCAL_FLAGS } from '../../managed-local-frontdoor-options.js';

function currentProcessStartedAtIso(): string {
  return new Date(processStartTime(process.pid) ?? Date.now()).toISOString();
}

function makeManagedRecord(
  overrides: Partial<DaemonDiscoveryRecord> = {},
): DaemonDiscoveryRecord {
  const port = overrides.port ?? 4170;
  return {
    v: 1,
    pid: 2000 + port,
    port,
    hostname: '127.0.0.1',
    url: `http://127.0.0.1:${port}`,
    workspaces: [`/tmp/project-${port}`],
    startupWorkspaces: [`/tmp/project-${port}`],
    primaryWorkspace: `/tmp/project-${port}`,
    startedAt: currentProcessStartedAtIso(),
    auth: 'bearer',
    web: true,
    requireAuth: true,
    logPath: '/tmp/daemon.log',
    managedLocal: {
      enabled: true,
      dataDirectory: path.join(os.tmpdir(), 'managed-local-data'),
      approvalMode: 'default',
    },
    ...overrides,
  };
}

function makeFakeChild(pid: number): ChildProcess {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    unref: vi.fn(),
  }) as unknown as ChildProcess;
}

async function runDaemonCli(args: string[]): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | undefined;
}> {
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;
  const out: string[] = [];
  const err: string[] = [];
  const stdoutSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
  const stderrSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
  try {
    await yargs([])
      .exitProcess(false)
      .fail(false)
      .command(daemonCommand)
      .parseAsync(['daemon', ...args]);
    const exitCode =
      typeof process.exitCode === 'number' ? process.exitCode : undefined;
    return { stdout: out.join(''), stderr: err.join(''), exitCode };
  } finally {
    process.exitCode = prevExitCode;
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

describe('qwen daemon managed-local CLI orchestration (OPS-1)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    mockedProcessLiveness.alivePids.clear();
    vi.mocked(spawn).mockReset();
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('unexpected daemon spawn');
    });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('refuses Bun before it writes or stops anything', async () => {
    const root = await makeTempDir('qwen-managed-bun-');
    vi.stubEnv('QWEN_HOME', root);
    vi.stubEnv('QWEN_RUNTIME_DIR', root);
    Object.defineProperty(process.versions, 'bun', {
      value: '1.5.0',
      configurable: true,
    });
    try {
      const started = await runDaemonCli(['start', '--managed']);
      expect(started.exitCode).toBe(1);
      expect(started.stderr).toContain('--managed requires Node.js');
      expect(fs.readdirSync(root)).toEqual([]);

      const plan = buildDaemonRestartPlan(makeManagedRecord(), {}, 'qwen', []);
      expect(plan.error).toContain('--managed requires Node.js');
    } finally {
      delete process.versions['bun'];
    }
  });

  describe('daemon start --managed CLI integration', () => {
    it('keeps caller cwd and forwards only explicit Managed directories', async () => {
      const root = fs.realpathSync(await makeTempDir('qwen-only-'));
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      const a = path.join(root, 'a');
      const b = path.join(root, 'b');
      fs.mkdirSync(a);
      fs.mkdirSync(b);
      const start = ['start', '--managed', '--managed-only'];
      mockedProcessLiveness.alivePids.add(process.pid);
      writeDaemonDiscovery(
        makeManagedRecord({
          pid: process.pid,
          managedLocal: undefined,
          workspaces: [a],
          startupWorkspaces: [a],
          primaryWorkspace: a,
        }),
      );
      const invalidPaths = [`${a} `];
      if (process.platform !== 'win32') {
        fs.mkdirSync(`${a} `);
        invalidPaths.push(`${a} /`);
        fs.mkdirSync(path.join(a, 'sub'));
        fs.mkdirSync(path.join(a, 'b'));
        fs.symlinkSync(path.join(a, 'sub'), path.join(root, 'link'));
        const ambiguous = await runDaemonCli([
          ...start,
          '--workspace',
          `${root}/link/../b`,
        ]);
        expect(ambiguous.stderr).toContain('ambiguous directory');
        fs.mkdirSync(path.join(root, 'alias'));
        fs.symlinkSync(path.join(root, 'alias'), path.join(a, 'alias'));
        const linked = await runDaemonCli([
          ...start,
          '--workspace',
          `${root}/link/../alias/`,
        ]);
        expect(linked.stderr).toContain('symbolic link');
      }
      for (const input of invalidPaths) {
        const invalid = await runDaemonCli([...start, '--workspace', input]);
        expect(invalid.stderr).toContain('whitespace');
      }
      expect(spawn).not.toHaveBeenCalled();
      for (const dirs of [[], [a, b, a]]) {
        vi.mocked(spawn).mockReturnValueOnce(
          Object.assign(makeFakeChild(54321), { exitCode: 2 }),
        );
        await runDaemonCli([
          ...start,
          ...dirs.flatMap((dir) => ['--workspace', dir]),
        ]);
        const [, args, options] = vi.mocked(spawn).mock.calls.at(-1)!;
        expect(options).toMatchObject({ cwd: process.cwd() });
        expect(args.slice(args.indexOf('--managed-only') + 1)).toEqual(
          dirs.length ? ['--workspace', a, '--workspace', b] : [],
        );
      }
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('enforces auth gates before spawning and strips empty inherited QWEN_SERVER_TOKEN on loopback', async () => {
      const root = await makeTempDir('qwen-managed-auth-');
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      vi.stubEnv('QWEN_SERVER_TOKEN', '   ');

      const nonLoopback = await runDaemonCli([
        'start',
        '--managed',
        '--hostname',
        '0.0.0.0',
        '--workspace',
        root,
      ]);
      expect(nonLoopback.exitCode).toBe(1);
      expect(nonLoopback.stderr).toContain('non-loopback bind requires');
      expect(spawn).not.toHaveBeenCalled();

      const saveToken = await runDaemonCli([
        'start',
        '--managed',
        '--save-token',
        '--workspace',
        root,
      ]);
      expect(saveToken.exitCode).toBe(1);
      expect(saveToken.stderr).toContain('--save-token requires');
      expect(spawn).not.toHaveBeenCalled();

      const child = makeFakeChild(54321);
      vi.mocked(spawn).mockImplementationOnce(() => {
        Object.assign(child, { exitCode: 2 });
        return child;
      });
      const loopbackRequireAuth = await runDaemonCli([
        'start',
        '--managed',
        '--require-auth',
        '--workspace',
        root,
      ]);
      expect(spawn).toHaveBeenCalledTimes(1);
      const spawnArgs = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
      const spawnOpts = vi.mocked(spawn).mock.calls[0]?.[2] as {
        env?: NodeJS.ProcessEnv;
        shell?: boolean | string;
      };
      expect(spawnArgs).toContain('--managed');
      expect(spawnArgs).not.toContain('--require-auth');
      expect(spawnOpts.shell).toBeFalsy();
      expect(spawnOpts.env?.['QWEN_SERVER_TOKEN']).toBeUndefined();
      expect(loopbackRequireAuth.stderr).not.toContain(
        '--require-auth requires',
      );
      expect(loopbackRequireAuth.exitCode).toBe(1);
    });

    it('rejects duplicate managed-local dataDirectory before spawning even with explicit --port', async () => {
      const root = await makeTempDir('qwen-managed-conflict-');
      const realDataDir = path.join(root, 'real-data');
      const linkParent = path.join(root, 'link-parent');
      await fsp.mkdir(realDataDir, { recursive: true });
      await fsp.symlink(root, linkParent);
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);

      mockedProcessLiveness.alivePids.add(process.pid);
      writeDaemonDiscovery(
        makeManagedRecord({
          pid: process.pid,
          port: 4180,
          primaryWorkspace: root,
          workspaces: [root],
          managedLocal: {
            enabled: true,
            dataDirectory: fs.realpathSync(realDataDir),
          },
        }),
      );

      const res = await runDaemonCli([
        'start',
        '--managed',
        '--port',
        '4199',
        '--managed-data-dir',
        path.join(linkParent, 'real-data'),
        '--workspace',
        root,
      ]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('already running for data directory');
      expect(res.stderr).toContain('port 4180');
      expect(spawn).not.toHaveBeenCalled();
    });

    it('prints startup log tail immediately when a managed child exits before publishing discovery', async () => {
      const root = await makeTempDir('qwen-managed-early-exit-');
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      vi.stubEnv('QWEN_SERVER_TOKEN', '');

      const child = makeFakeChild(61234);
      vi.mocked(spawn).mockImplementationOnce((_cmd, _args, options) => {
        const stdio = (options as { stdio?: unknown[] } | undefined)?.stdio;
        const fd = typeof stdio?.[1] === 'number' ? stdio[1] : undefined;
        if (fd !== undefined) {
          fs.writeSync(
            fd,
            'qwen serve: Java 21 is required for --managed\nFatal startup error\n',
          );
        }
        Object.assign(child, { exitCode: 1 });
        return child;
      });

      const res = await runDaemonCli([
        'start',
        '--managed',
        '--workspace',
        root,
      ]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(
        'exited (exit code 1) before publishing a discovery record',
      );
      expect(res.stderr).toContain('Java 21 is required for --managed');
      expect(res.stderr).toContain('Fatal startup error');
    });

    it('converges handleStart --managed --wait on loopback without token and outputs managedLocal JSON', async () => {
      const root = await makeTempDir('qwen-managed-wait-');
      const dataDir = path.join(root, 'data');
      await fsp.mkdir(dataDir, { recursive: true });
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      vi.stubEnv('QWEN_SERVER_TOKEN', '');

      mockedProcessLiveness.alivePids.add(process.pid);
      const child = makeFakeChild(process.pid);

      vi.mocked(spawn).mockImplementationOnce(() => {
        writeDaemonDiscovery(
          makeManagedRecord({
            pid: process.pid,
            port: 4192,
            primaryWorkspace: fs.realpathSync(root),
            workspaces: [fs.realpathSync(root)],
            managedLocal: {
              enabled: true,
              dataDirectory: fs.realpathSync(dataDir),
              approvalMode: 'auto-edit',
            },
          }),
        );
        return child;
      });

      let rootProbeCalls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: URL | string) => {
          const url = String(input);
          if (url.includes('/daemon/status')) {
            return new Response(null, { status: 401 });
          }
          if (url.endsWith('/')) {
            rootProbeCalls += 1;
            return new Response(rootProbeCalls >= 2 ? '<html>ok</html>' : '', {
              status: rootProbeCalls >= 2 ? 200 : 401,
            });
          }
          return new Response(null, { status: 404 });
        }),
      );

      const res = await runDaemonCli([
        'start',
        '--managed',
        '--managed-data-dir',
        dataDir,
        '--managed-approval-mode',
        'auto-edit',
        '--port',
        '4192',
        '--workspace',
        root,
        '--wait',
        '--json',
      ]);
      expect(res.exitCode).toBeUndefined();
      expect(rootProbeCalls).toBe(2);
      const payload = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      expect(payload['managedLocal']).toEqual({
        enabled: true,
        dataDirectory: fs.realpathSync(dataDir),
        approvalMode: 'auto-edit',
      });
    });

    it('settles handleStart --managed without --wait via pre-auth GET / and prints managed summary', async () => {
      const root = await makeTempDir('qwen-managed-nowait-');
      const dataDir = path.join(root, 'data');
      await fsp.mkdir(dataDir, { recursive: true });
      vi.stubEnv('QWEN_HOME', root);
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      vi.stubEnv('QWEN_SERVER_TOKEN', '');

      mockedProcessLiveness.alivePids.add(process.pid);
      const child = makeFakeChild(process.pid);

      vi.mocked(spawn).mockImplementationOnce(() => {
        writeDaemonDiscovery(
          makeManagedRecord({
            pid: process.pid,
            port: 4193,
            primaryWorkspace: fs.realpathSync(root),
            workspaces: [fs.realpathSync(root)],
            managedLocal: {
              enabled: true,
              dataDirectory: fs.realpathSync(dataDir),
              approvalMode: 'default',
            },
          }),
        );
        return child;
      });

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('<html>ok</html>', { status: 200 })),
      );

      const res = await runDaemonCli([
        'start',
        '--managed',
        '--managed-data-dir',
        dataDir,
        '--port',
        '4193',
        '--workspace',
        root,
      ]);
      expect(res.exitCode).toBeUndefined();
      expect(res.stdout).toContain(
        'qwen daemon logs --port 4193 --source server|harness',
      );
      expect(res.stdout).toContain('mode managed-local, approval=default');
    });
  });

  describe('buildDaemonStartArgs & buildDaemonStartEnv for --managed', () => {
    it('emits only flags accepted by SUPPORTED_MANAGED_LOCAL_FLAGS for dual-path managed mode', () => {
      const { command, args } = buildDaemonStartArgs({
        entry: '/usr/local/bin/qwen',
        port: 4175,
        hostname: '127.0.0.1',
        workspaces: ['/repo/a', '/repo/b'],
        conversationsDir: '/srv/conversations',
        scratchRoot: '/srv/scratch',
        web: true,
        requireAuth: true,
        managed: true,
        managedDataDir: '/var/lib/qwen-managed',
        managedApprovalMode: 'auto-edit',
      });
      expect(command).toBe('/usr/local/bin/qwen');
      expect(args).toEqual([
        'serve',
        '--managed',
        '--port',
        '4175',
        '--hostname',
        '127.0.0.1',
        '--no-token-qr',
        '--managed-data-dir',
        '/var/lib/qwen-managed',
        '--managed-approval-mode',
        'auto-edit',
        '--conversations-dir',
        '/srv/conversations',
        '--scratch-root',
        '/srv/scratch',
        '--workspace',
        '/repo/a',
        '--workspace',
        '/repo/b',
      ]);
      const emittedFlags = args.filter((arg) => arg.startsWith('--'));
      for (const flag of emittedFlags) {
        expect(SUPPORTED_MANAGED_LOCAL_FLAGS.has(flag)).toBe(true);
      }
      expect(emittedFlags).not.toContain('--no-web');
    });

    it('forwards explicit --managed-only workspaces without Conversations or scratch roots', () => {
      const { args } = buildDaemonStartArgs({
        entry: '/usr/local/bin/qwen',
        port: 4176,
        hostname: '127.0.0.1',
        workspaces: ['/a', '/b'],
        conversationsDir: '/ignored-conv',
        scratchRoot: '/ignored-scratch',
        web: true,
        requireAuth: false,
        managed: true,
        managedDataDir: '/var/lib/qwen-managed',
        managedApprovalMode: 'default',
        managedOnly: true,
      });
      expect(args).toEqual([
        'serve',
        '--managed',
        '--port',
        '4176',
        '--hostname',
        '127.0.0.1',
        '--no-token-qr',
        '--managed-data-dir',
        '/var/lib/qwen-managed',
        '--managed-approval-mode',
        'default',
        '--managed-only',
        '--workspace',
        '/a',
        '--workspace',
        '/b',
      ]);
      expect(args).not.toContain('--conversations-dir');
      expect(args).not.toContain('--scratch-root');
    });

    it('preserves QWEN_MANAGED_LOCAL_DB_* while stripping parent session/worker and private markers', () => {
      const env = buildDaemonStartEnv(
        {
          PATH: '/usr/bin',
          QWEN_MANAGED_LOCAL_DB_URL: 'jdbc:mysql://127.0.0.1:3306/qwen',
          QWEN_MANAGED_LOCAL_DB_USER: 'qwen',
          QWEN_MANAGED_LOCAL_DB_PASSWORD: 'secret-db-password',
          QWEN_CODE_MANAGED_RUNTIME: '1',
          QWEN_CODE_AGENT_ID: 'agent-1',
          QWEN_CODE_SESSION_ID: 'sess-1',
          QWEN_CODE_PRIVATE_MARKER: '1',
        },
        undefined,
      );
      expect(env['QWEN_MANAGED_LOCAL_DB_URL']).toBe(
        'jdbc:mysql://127.0.0.1:3306/qwen',
      );
      expect(env['QWEN_MANAGED_LOCAL_DB_USER']).toBe('qwen');
      expect(env['QWEN_MANAGED_LOCAL_DB_PASSWORD']).toBe('secret-db-password');
      expect(env['QWEN_CODE_MANAGED_RUNTIME']).toBeUndefined();
      expect(env['QWEN_CODE_AGENT_ID']).toBeUndefined();
      expect(env['QWEN_CODE_SESSION_ID']).toBeUndefined();
      expect(env['QWEN_CODE_PRIVATE_MARKER']).toBeUndefined();
    });

    it('restores a verified npm CLI launcher into the daemon child environment', async () => {
      const fixture = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-start-managed-npm-'),
      );
      try {
        const bootstrap = path.join(fixture, 'cli-entry.js');
        await fsp.writeFile(bootstrap, '');
        const resolvedBootstrap = await fsp.realpath(bootstrap);
        const pin = JSON.stringify({ bootstrap: resolvedBootstrap });
        const env = buildDaemonStartEnv(
          {
            QWEN_CODE_CLI: bootstrap,
            QWEN_CODE_MANAGED_NPM_PIN: pin,
            QWEN_CODE_SESSION_ID: 'sess-1',
          },
          undefined,
        );
        expect(env['QWEN_CODE_CLI']).toBe(resolvedBootstrap);
        expect(env['QWEN_CODE_MANAGED_NPM_PIN']).toBe(pin);
        expect(env['QWEN_CODE_SESSION_ID']).toBeUndefined();
      } finally {
        await fsp.rm(fixture, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === 'win32')(
      'restores the realpath npm launcher when QWEN_CODE_CLI is a symlink',
      async () => {
        const fixture = await fsp.mkdtemp(
          path.join(os.tmpdir(), 'qwen-start-managed-npm-symlink-'),
        );
        try {
          const realDir = path.join(fixture, 'real');
          await fsp.mkdir(realDir);
          const realBootstrap = path.join(realDir, 'cli-entry.js');
          const symlinkBootstrap = path.join(fixture, 'cli-entry.js');
          await fsp.writeFile(realBootstrap, '');
          await fsp.symlink(realBootstrap, symlinkBootstrap);
          const resolvedBootstrap = await fsp.realpath(realBootstrap);
          const env = buildDaemonStartEnv(
            {
              QWEN_CODE_CLI: symlinkBootstrap,
              QWEN_CODE_MANAGED_NPM_PIN: JSON.stringify({
                bootstrap: resolvedBootstrap,
              }),
            },
            undefined,
          );
          expect(env['QWEN_CODE_CLI']).toBe(resolvedBootstrap);
        } finally {
          await fsp.rm(fixture, { recursive: true, force: true });
        }
      },
    );

    it('does not restore a QWEN_CODE_CLI that is not the pinned npm cli-entry launcher', async () => {
      const fixture = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-start-managed-npm-invalid-'),
      );
      try {
        const bootstrap = path.join(fixture, 'cli-entry.js');
        const other = path.join(fixture, 'other-cli.js');
        await fsp.writeFile(bootstrap, '');
        await fsp.writeFile(other, '');
        const env = buildDaemonStartEnv(
          {
            QWEN_CODE_CLI: other,
            QWEN_CODE_MANAGED_NPM_PIN: JSON.stringify({ bootstrap }),
          },
          undefined,
        );
        expect(env['QWEN_CODE_CLI']).toBeUndefined();
      } finally {
        await fsp.rm(fixture, { recursive: true, force: true });
      }
    });
  });

  describe('waitForDaemonReady managed-local convergence', () => {
    it('converges on loopback without explicit token via pre-auth GET /', async () => {
      vi.stubEnv('QWEN_SERVER_TOKEN', '');
      const record = makeManagedRecord({ port: 4185 });
      const fetchDetail = vi.fn(async () => DAEMON_DETAIL_AUTH_REQUIRED);
      const probeManagedReady = vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);

      const ready = await waitForDaemonReady(
        record,
        undefined,
        5_000,
        1,
        fetchDetail,
        () => true,
        probeManagedReady,
      );
      expect(ready).toEqual({ status: 'ok', issues: [] });
      expect(fetchDetail).toHaveBeenCalledTimes(2);
      expect(probeManagedReady).toHaveBeenCalledTimes(2);
    });

    it('fails closed when an explicit token gets 401 instead of falling back to unauthenticated probe', async () => {
      const record = makeManagedRecord({ port: 4186 });
      const fetchDetail = vi.fn(async () => DAEMON_DETAIL_AUTH_REQUIRED);
      const probeManagedReady = vi.fn(async () => true);

      const res = await waitForDaemonReady(
        record,
        'explicit-wrong-token',
        0,
        1,
        fetchDetail,
        () => true,
        probeManagedReady,
      );
      expect(res).toBe(DAEMON_DETAIL_AUTH_REQUIRED);
      expect(probeManagedReady).not.toHaveBeenCalled();
    });
  });

  describe('daemon status managed-local markers', () => {
    it('renders [managed-local] and [managed-local:only] markers and includes full managedLocal in JSON', async () => {
      const root = await makeTempDir('qwen-managed-status-only-');
      const dualData = path.join(root, 'dual-data');
      const onlyData = path.join(root, 'only-data');
      const explicitWorkspaces = [path.join(root, 'a'), path.join(root, 'b')];
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      mockedProcessLiveness.alivePids.add(process.pid);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 401 })),
      );

      writeDaemonDiscovery(
        makeManagedRecord({
          pid: process.pid,
          port: 4170,
          scratchRoot: path.join(root, 'scratch root'),
          managedLocal: {
            enabled: true,
            dataDirectory: dualData,
            approvalMode: 'default',
          },
        }),
      );
      writeDaemonDiscovery(
        makeManagedRecord({
          pid: process.pid,
          port: 4171,
          workspaces: ['/tmp/only-data/workspaces'],
          managedOnlyWorkspaces: explicitWorkspaces,
          managedLocal: {
            enabled: true,
            dataDirectory: onlyData,
            approvalMode: 'auto-edit',
            managedOnly: true,
          },
        }),
      );

      const table = await runDaemonCli(['status']);
      expect(table.stdout).toContain(':4170  [managed-local]');
      expect(table.stdout).toContain(':4171  [managed-local:only]');
      const managedOnlyRow = table.stdout
        .split('\n')
        .find((line) => line.includes(':4171'));
      expect(managedOnlyRow).toContain(explicitWorkspaces.join(', '));
      expect(managedOnlyRow).not.toContain('/tmp/only-data/workspaces');

      const jsonRes = await runDaemonCli(['status', '--json']);
      const rows = jsonRes.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows.find((r) => r['port'] === 4170)?.['managedLocal']).toEqual({
        enabled: true,
        dataDirectory: dualData,
        approvalMode: 'default',
      });
      expect(rows.find((r) => r['port'] === 4171)?.['managedLocal']).toEqual({
        enabled: true,
        dataDirectory: onlyData,
        approvalMode: 'auto-edit',
        managedOnly: true,
      });
      expect(rows.find((r) => r['port'] === 4171)?.['workspaces']).toEqual(
        explicitWorkspaces,
      );
    });

    it('uses serviceStartedAt for JSON ageMs and the table age column', async () => {
      const root = await makeTempDir('qwen-managed-status-age-');
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      mockedProcessLiveness.alivePids.add(process.pid);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 401 })),
      );
      writeDaemonDiscovery(
        makeManagedRecord({
          pid: process.pid,
          port: 4172,
          startedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
          serviceStartedAt: new Date(Date.now() - 1000).toISOString(),
        }),
      );

      const table = await runDaemonCli(['status']);
      const tableRow = table.stdout
        .split('\n')
        .find((line) => line.includes(':4172'));
      expect(tableRow).toMatch(/\d+s\s/);
      expect(tableRow).not.toContain('30m');

      const jsonRes = await runDaemonCli(['status', '--json']);
      const row = JSON.parse(jsonRes.stdout.trim()) as Record<string, unknown>;
      expect(row['ageMs']).toBeLessThan(60_000);
    });
  });

  describe('daemon restart sequencing for managedLocal', () => {
    const cli = '/opt/qwen/index.js';
    const plan = (
      record: DaemonDiscoveryRecord,
      options: Parameters<typeof buildDaemonRestartPlan>[1] = {},
      env: NodeJS.ProcessEnv = {},
    ) => buildDaemonRestartPlan(record, options, cli, [], env);

    it('checks team state before stop and forwards team mode through daemon start', async () => {
      const root = fs.realpathSync(await makeTempDir('team-restart-'));
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      const dataDirectory = path.join(root, 'custom');
      const managedLocal = {
        enabled: true,
        managedOnly: true,
        team: true,
        dataDirectory,
      } as const;
      const record = makeManagedRecord({
        pid: process.pid,
        managedLocal,
        managedOnlyWorkspaces: [],
      });
      mockedProcessLiveness.alivePids.add(process.pid);
      const deps: DaemonRestartDeps = {
        run: vi.fn(() => ({ status: 0 })),
        entries: () => [{ path: root, record: { ...record, pid: 9999 } }],
        hostedBy: () => false,
        validateWorkspaces: async () => undefined,
        rejectsToken: vi.fn(async () => true),
      };
      const env = { QWEN_SERVER_TOKEN: 'setup-only' };
      const restart = plan(record, {}, env);
      expect(plan(record, { token: 'explicit' }).error).toContain('--token');
      expect(restart.env?.['QWEN_SERVER_TOKEN']).toBeUndefined();
      expect(env.QWEN_SERVER_TOKEN).toBe('setup-only');
      expect(restart.startArgs).toContain('--team');
      expect(plan({ ...record, hostname: 'localhost' }).error).toContain(
        'literal loopback',
      );
      expect(
        plan(record, {}, { QWEN_MANAGED_AGENT_SECURITY_PROFILE: 'enterprise' })
          .error,
      ).toContain('security profiles');
      expect(
        plan(
          record,
          {},
          { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'https://gw.example.com' },
        ).error,
      ).toContain('Worker Gateway');
      await expect(runDaemonRestart(record, restart, deps)).resolves.toBe(1);
      const { openManagedLocalState } = await import(
        '../../managed-local-state.js'
      );
      const local = await openManagedLocalState(dataDirectory, {
        team: true,
        cliVersion: '1.0.0',
        runtimeFingerprint: `sha256:${'a'.repeat(64)}`,
      });
      const probe = vi.fn(async () => Response.json({ needsSetup: false }));
      vi.stubGlobal('fetch', probe);
      await expect(runDaemonRestart(record, restart, deps)).resolves.toBe(1);
      expect(probe).not.toHaveBeenCalled();
      const { createTeamUsers } = await import('../../managed-team-users.js');
      await createTeamUsers(dataDirectory, local.state).setup('test-password');
      await local.release();
      for (const stale of [
        { ...record, startedAt: 'invalid' },
        { ...record, pidNamespace: 'foreign' },
        { ...record, url: 'http://127.0.0.1:4180' },
        { ...record, managedOnlyWorkspaces: undefined },
      ]) {
        await expect(runDaemonRestart(stale, plan(stale), deps)).resolves.toBe(
          1,
        );
      }
      expect(probe).not.toHaveBeenCalled();
      probe.mockResolvedValueOnce(Response.json({ needsSetup: true }));
      await expect(runDaemonRestart(record, restart, deps)).resolves.toBe(1);
      expect(probe).toHaveBeenCalledOnce();
      const legacy = makeManagedRecord({
        managedLocal: { enabled: true, managedOnly: true, dataDirectory },
      });
      await expect(runDaemonRestart(legacy, plan(legacy), deps)).resolves.toBe(
        1,
      );
      expect(deps.run).not.toHaveBeenCalled();
      await expect(runDaemonRestart(record, restart, deps)).resolves.toBe(0);
      expect(deps.run).toHaveBeenCalledTimes(2);
      expect(deps.rejectsToken).not.toHaveBeenCalled();
      expect(probe).toHaveBeenLastCalledWith(
        new URL('/team/auth/status', record.url),
        expect.not.objectContaining({ headers: expect.anything() }),
      );
      vi.stubEnv('QWEN_SERVER_TOKEN', 'setup-only');
      const detail = vi.fn(async () => DAEMON_DETAIL_AUTH_REQUIRED);
      probe.mockResolvedValueOnce(Response.json({ needsSetup: true }));
      expect(await waitForDaemonReady(record, undefined, 0, 1, detail)).toEqual(
        { status: 'ok', issues: [] },
      );
      probe.mockResolvedValueOnce(Response.json({ needsSetup: false }));
      expect(await waitForDaemonReady(record, undefined, 0, 1, detail)).toEqual(
        { status: 'ok', issues: [] },
      );
      expect(detail).not.toHaveBeenCalled();
      for (const replacement of [
        legacy,
        { ...record, managedLocal: { ...managedLocal, dataDirectory: root } },
        { ...record, url: 'http://127.0.0.1:4180' },
      ]) {
        await expect(
          runDaemonRestart(record, restart, {
            ...deps,
            entries: () => [
              { path: root, record: { ...replacement, pid: 9999 } },
            ],
          }),
        ).resolves.toBe(1);
      }
      vi.mocked(spawn).mockReturnValueOnce(
        Object.assign(makeFakeChild(54321), { exitCode: 2 }),
      );
      await runDaemonCli(restart.startArgs!.slice(2));
      expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual(
        expect.arrayContaining([
          '--managed',
          '--managed-only',
          '--team',
          '--managed-data-dir',
          dataDirectory,
        ]),
      );
    });

    it('replays --managed-only without workspaces and skips validateWorkspaces', async () => {
      const dataDirectory = await makeTempDir('qwen-managed-only-data-');
      const record = makeManagedRecord({
        port: 4181,
        workspaces: [path.join(dataDirectory, 'workspaces')],
        startupWorkspaces: [path.join(dataDirectory, 'workspaces')],
        conversationsDir: '/ignored/conv',
        scratchRoot: '/ignored/scratch',
        managedLocal: {
          enabled: true,
          dataDirectory,
          approvalMode: 'default',
          managedOnly: true,
        },
      });
      const restartPlan = plan(record);
      expect(restartPlan.error).toBeUndefined();
      expect(restartPlan.workspaces).toBeUndefined();
      expect(restartPlan.notices?.join('\n')).toContain(
        'did not record its explicit Managed workspaces',
      );
      expect(
        plan({ ...record, managedOnlyWorkspaces: [] }).notices?.join('\n'),
      ).not.toContain('did not record its explicit Managed workspaces');
      expect(restartPlan.startArgs).toEqual([
        cli,
        'daemon',
        'start',
        '--managed',
        '--port',
        '4181',
        '--hostname',
        '127.0.0.1',
        '--wait',
        '--managed-data-dir',
        dataDirectory,
        '--managed-approval-mode',
        'default',
        '--managed-only',
      ]);

      const validateWorkspaces = vi.fn(async () => undefined);
      const restarted = { ...record, pid: 9999 };
      const deps: DaemonRestartDeps = {
        run: vi.fn(() => ({ status: 0 })),
        entries: vi.fn(() => [
          { path: '/tmp/daemon-4181.json', record: restarted },
        ]),
        hostedBy: vi.fn(() => false),
        validateWorkspaces,
        rejectsToken: vi.fn(async () => false),
      };
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        await expect(runDaemonRestart(record, restartPlan, deps)).resolves.toBe(
          0,
        );
        expect(validateWorkspaces).not.toHaveBeenCalled();
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('enforces HTTPS refusal, hostedBy guard, and rejectsToken before stopping', async () => {
      const httpsRecord = makeManagedRecord({
        url: 'https://127.0.0.1:4170',
      });
      expect(plan(httpsRecord).error).toContain(
        'restarting an HTTPS daemon is not supported',
      );

      const record = makeManagedRecord();
      const validPlan: DaemonRestartPlan = plan(record, { token: 'good-tok' });
      const run = vi.fn(() => ({ status: 0 }));
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        await expect(
          runDaemonRestart(record, validPlan, {
            run,
            entries: () => [],
            hostedBy: () => true,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => false,
          }),
        ).resolves.toBe(1);
        expect(run).not.toHaveBeenCalled();

        await expect(
          runDaemonRestart(record, validPlan, {
            run,
            entries: () => [],
            hostedBy: () => false,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => true,
          }),
        ).resolves.toBe(1);
        expect(run).not.toHaveBeenCalled();
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('skips copying stale --save-token on loopback no-token restart, but persists an explicit restart token', async () => {
      const root = await makeTempDir('qwen-managed-restart-token-');
      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      const record = makeManagedRecord({ port: 4188, pid: 7001 });
      const restartedNoToken = { ...record, pid: 7002 };
      writeDaemonToken(record.port, record.pid, 'old-custom-token');

      const lines: string[] = [];
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk) => {
          lines.push(String(chunk));
          return true;
        });
      try {
        await expect(
          runDaemonRestart(record, plan(record), {
            run: vi.fn(() => ({ status: 0 })),
            entries: () => [
              { path: '/tmp/daemon-4188.json', record: restartedNoToken },
            ],
            hostedBy: () => false,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => false,
          }),
        ).resolves.toBe(0);
        expect(
          readDaemonToken(record.port, restartedNoToken.pid),
        ).toBeUndefined();
        expect(lines.join('')).toContain('was not copied to pid 7002');

        const record2 = makeManagedRecord({ port: 4189, pid: 7011 });
        const restartedWithToken = { ...record2, pid: 7012 };
        writeDaemonToken(record2.port, record2.pid, 'old-tok');
        await expect(
          runDaemonRestart(record2, plan(record2, { token: 'new-tok' }), {
            run: vi.fn(() => ({ status: 0 })),
            entries: () => [
              { path: '/tmp/daemon-4189.json', record: restartedWithToken },
            ],
            hostedBy: () => false,
            validateWorkspaces: async () => undefined,
            rejectsToken: async () => false,
          }),
        ).resolves.toBe(0);
        expect(readDaemonToken(record2.port, restartedWithToken.pid)).toBe(
          'new-tok',
        );
      } finally {
        stderrSpy.mockRestore();
      }
    });
  });

  describe('daemon logs --source daemon|server|harness & daemon stop timeout', () => {
    it('reads server.log and harness.log with --lines, keeps --source daemon, and rejects plain/missing records', async () => {
      const root = await makeTempDir('qwen-managed-logs-');
      const dataDir = path.join(root, 'managed-data');
      const logsDir = path.join(dataDir, 'logs');
      const daemonLog = path.join(root, 'frontdoor.log');
      await fsp.mkdir(logsDir, { recursive: true });
      await fsp.writeFile(daemonLog, 'front-1\nfront-2\n');
      await fsp.writeFile(
        path.join(logsDir, 'server.log'),
        'java-1\njava-2\njava-3\n',
      );
      await fsp.writeFile(
        path.join(logsDir, 'harness.log'),
        'harness-1\nharness-2\n',
      );

      vi.stubEnv('QWEN_RUNTIME_DIR', root);
      writeDaemonDiscovery(
        makeManagedRecord({
          port: 4190,
          logPath: daemonLog,
          managedLocal: {
            enabled: true,
            dataDirectory: fs.realpathSync(dataDir),
          },
        }),
      );
      writeDaemonDiscovery({
        v: 1,
        pid: 4191,
        port: 4191,
        hostname: '127.0.0.1',
        url: 'http://127.0.0.1:4191',
        workspaces: ['/tmp/ws'],
        primaryWorkspace: '/tmp/ws',
        startedAt: currentProcessStartedAtIso(),
        auth: 'none',
      });
      writeDaemonDiscovery(
        makeManagedRecord({
          port: 4192,
          managedLocal: { enabled: true },
        }),
      );

      const serverRes = await runDaemonCli([
        'logs',
        '--port',
        '4190',
        '--source',
        'server',
        '--lines',
        '2',
      ]);
      expect(serverRes.exitCode).toBeUndefined();
      expect(serverRes.stdout).toBe('java-2\njava-3\n');

      const harnessRes = await runDaemonCli([
        'logs',
        '--port',
        '4190',
        '--source',
        'harness',
      ]);
      expect(harnessRes.exitCode).toBeUndefined();
      expect(harnessRes.stdout).toBe('harness-1\nharness-2\n');

      const daemonRes = await runDaemonCli([
        'logs',
        '--port',
        '4190',
        '--source',
        'daemon',
      ]);
      expect(daemonRes.exitCode).toBeUndefined();
      expect(daemonRes.stdout).toBe('front-1\nfront-2\n');

      const plainRes = await runDaemonCli([
        'logs',
        '--port',
        '4191',
        '--source',
        'server',
      ]);
      expect(plainRes.exitCode).toBe(1);
      expect(plainRes.stderr).toContain('only supported for managed-local');

      const missingDirRes = await runDaemonCli([
        'logs',
        '--port',
        '4192',
        '--source',
        'harness',
      ]);
      expect(missingDirRes.exitCode).toBe(1);
      expect(missingDirRes.stderr).toContain(
        'no valid managedLocal.dataDirectory',
      );
    });

    it.skipIf(process.platform === 'win32')(
      'blocks symlinked log reads through CLI and aborts followFile if swapped to a symlink during --follow',
      async () => {
        const root = await makeTempDir('qwen-managed-follow-swap-');
        const dataDir = path.join(root, 'data');
        const logsDir = path.join(dataDir, 'logs');
        const serverLog = path.join(logsDir, 'server.log');
        const harnessLog = path.join(logsDir, 'harness.log');
        const secretFile = path.join(root, 'secret.txt');
        await fsp.mkdir(logsDir, { recursive: true });
        await fsp.writeFile(serverLog, 'initial\n');
        await fsp.writeFile(secretFile, 'DO_NOT_LEAK\n');
        await fsp.symlink(secretFile, harnessLog);

        vi.stubEnv('QWEN_RUNTIME_DIR', root);
        const record = makeManagedRecord({
          port: 4195,
          managedLocal: {
            enabled: true,
            dataDirectory: fs.realpathSync(dataDir),
          },
        });
        writeDaemonDiscovery(record);

        const symlinkCliRes = await runDaemonCli([
          'logs',
          '--port',
          '4195',
          '--source',
          'harness',
        ]);
        expect(symlinkCliRes.exitCode).toBe(1);
        expect(symlinkCliRes.stdout).not.toContain('DO_NOT_LEAK');
        expect(symlinkCliRes.stderr).toContain('symlinked');

        const prevExitCode = process.exitCode;
        process.exitCode = undefined;
        const out: string[] = [];
        const err: string[] = [];
        const stdoutSpy = vi
          .spyOn(process.stdout, 'write')
          .mockImplementation((chunk) => {
            out.push(String(chunk));
            return true;
          });
        const stderrSpy = vi
          .spyOn(process.stderr, 'write')
          .mockImplementation((chunk) => {
            err.push(String(chunk));
            return true;
          });
        try {
          const followPromise = followFile(serverLog, 8, {
            rejectSymlink: true,
            validateTarget: () => {
              const check = resolveManagedLocalLogFile(record, 'server');
              return check.ok ? undefined : check.error;
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          await fsp.unlink(serverLog);
          await fsp.symlink(secretFile, serverLog);
          await followPromise;

          expect(process.exitCode).toBe(1);
          expect(out.join('')).not.toContain('DO_NOT_LEAK');
          expect(err.join('')).toContain('symlinked');
        } finally {
          process.exitCode = prevExitCode;
          stdoutSpy.mockRestore();
          stderrSpy.mockRestore();
        }
      },
    );

    it('uses a 90s graceful shutdown window for managedLocal daemons and 10s for plain daemons', () => {
      expect(stopTimeoutForRecord(makeManagedRecord())).toBe(
        MANAGED_STOP_TIMEOUT_MS,
      );
      expect(MANAGED_STOP_TIMEOUT_MS).toBe(90_000);
      expect(
        stopTimeoutForRecord(makeManagedRecord({ managedLocal: undefined })),
      ).toBe(10_000);
    });
  });
});
