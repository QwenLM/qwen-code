/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readDaemonDiscoveries,
  readDaemonToken,
  writeDaemonDiscovery,
  writeDaemonToken,
  type DaemonDiscoveryRecord,
} from '../../daemon-discovery.js';
import {
  DAEMON_UPDATE_PROCESS_STARTED_AT_ENV,
  formatExecveProcessStartedAt,
  listenerIdentityVerified,
  processStartMatchesRecord,
  processStartTime,
} from '../../daemon-identity.js';
import { setServeHost } from '../../host.js';
import { startManagedLocalGateway } from '../../managed-local-gateway.js';
import { runQwenServe } from '../../run-qwen-serve.js';
import { createServeApp } from '../../server.js';
import { getServeAppLifecycle } from '../../serve-app-lifecycle.js';
import { tagListener } from '../../local-control/listener-identity.js';
import yargs from 'yargs';
import {
  buildDaemonRestartPlan,
  buildDaemonStartArgs,
  buildDaemonStartEnv,
  daemonCommand,
} from './daemon.js';

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  installation: vi.fn(),
  settings: vi.fn(),
  stageNpm: vi.fn(),
  activate: vi.fn(),
  cleanup: vi.fn(),
  releaseLease: vi.fn(),
}));

const updateRestartCapture = vi.hoisted(() => ({
  options: [] as Array<{ processStartedAt?: string }>,
  restarters: [] as Array<((launcher: string) => Promise<void>) | undefined>,
}));

const maintenanceCapture = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/settings/config/settings.js')
  >()),
  loadSettings: mocks.settings,
}));

vi.mock('../../daemon-maintenance.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../daemon-maintenance.js')>();
  return {
    ...actual,
    registerDaemonControlRoutes: vi.fn(
      (
        app: Parameters<typeof actual.registerDaemonControlRoutes>[0],
        options: Parameters<typeof actual.registerDaemonControlRoutes>[1],
      ) => {
        maintenanceCapture.options.push(
          options as unknown as Record<string, unknown>,
        );
        return actual.registerDaemonControlRoutes(app, options);
      },
    ),
  };
});

vi.mock('../../daemon-update-restart.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../daemon-update-restart.js')>();
  return {
    ...actual,
    createDaemonUpdateRestarter: vi.fn(
      (options: Parameters<typeof actual.createDaemonUpdateRestarter>[0]) => {
        updateRestartCapture.options.push(options);
        const restarter = actual.createDaemonUpdateRestarter(options);
        updateRestartCapture.restarters.push(restarter);
        return restarter;
      },
    ),
  };
});

const TOKEN = 'managed-update-env-token-2026';
const SIGNING_KEY = '0123456789abcdef0123456789abcdef';

describe.skipIf(process.platform === 'win32')(
  'managed daemon start env hands a verified npm launcher to the update route',
  () => {
    let rootDir: string;
    let webShellDir: string;
    let dataDir: string;
    let discoveryDir: string;
    let npmRoot: string;
    let launcherBootstrap: string;
    let resolvedLauncher: string;
    let savedCliEnv: string | undefined;
    let savedPinEnv: string | undefined;
    let savedQwenHome: string | undefined;
    let savedRuntimeDir: string | undefined;

    beforeEach(async () => {
      vi.clearAllMocks();
      rootDir = await realpath(
        await mkdtemp(path.join(tmpdir(), 'qwen-managed-update-env-')),
      );
      webShellDir = path.join(rootDir, 'web-shell');
      dataDir = path.join(rootDir, 'data');
      discoveryDir = path.join(rootDir, 'discovery');
      npmRoot = path.join(rootDir, 'global-package');
      launcherBootstrap = path.join(npmRoot, 'cli-entry.js');
      await mkdir(webShellDir, { recursive: true });
      await mkdir(path.join(dataDir, 'logs'), { recursive: true });
      await mkdir(discoveryDir, { recursive: true });
      await mkdir(npmRoot, { recursive: true });
      await writeFile(
        path.join(webShellDir, 'index.html'),
        '<!doctype html><html><body>Managed</body></html>',
      );
      await writeFile(launcherBootstrap, '// fake cli-entry\n');
      await writeFile(
        path.join(npmRoot, 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '1.0.0' }),
      );
      resolvedLauncher = await realpath(launcherBootstrap);

      const childEnv = buildDaemonStartEnv(
        {
          QWEN_CODE_CLI: launcherBootstrap,
          QWEN_CODE_MANAGED_NPM_PIN: JSON.stringify({
            bootstrap: resolvedLauncher,
            version: null,
          }),
        },
        TOKEN,
      );
      expect(childEnv['QWEN_CODE_CLI']).toBe(resolvedLauncher);
      savedCliEnv = process.env['QWEN_CODE_CLI'];
      savedPinEnv = process.env['QWEN_CODE_MANAGED_NPM_PIN'];
      savedQwenHome = process.env['QWEN_HOME'];
      savedRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      const isolatedHome = path.join(rootDir, 'qwen-home');
      process.env['QWEN_CODE_CLI'] = childEnv['QWEN_CODE_CLI'];
      process.env['QWEN_CODE_MANAGED_NPM_PIN'] =
        childEnv['QWEN_CODE_MANAGED_NPM_PIN'];
      process.env['QWEN_HOME'] = isolatedHome;
      process.env['QWEN_RUNTIME_DIR'] = isolatedHome;

      mocks.settings.mockReturnValue({ merged: { general: {} } });
      mocks.check.mockResolvedValue({
        status: 'update',
        info: {
          message: 'Update available',
          update: {
            current: '1.0.0',
            latest: '2.0.0',
            name: '@qwen-code/qwen-code',
            type: 'minor',
          },
        },
      });
      mocks.installation.mockResolvedValue({
        isGlobal: true,
        packageManager: 'npm',
        updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
      });
      mocks.activate.mockResolvedValue({ launcher: resolvedLauncher });
      mocks.cleanup.mockResolvedValue(undefined);
      mocks.releaseLease.mockResolvedValue(undefined);
      mocks.stageNpm.mockResolvedValue({
        activate: mocks.activate,
        cleanup: mocks.cleanup,
      });
      setServeHost({
        getVersion: async () => '1.0.0',
        selfUpdate: {
          checkForUpdatesDetailed: mocks.check,
          describeUpdateCheckFailure: () => 'offline',
          getInstallationInfo: (...args) => mocks.installation(...args),
          formatUpdateInstructions: () => [
            'npm install -g @qwen-code/qwen-code@2.0.0',
          ],
          prepareStandaloneUpdate: vi.fn(),
          stageManagedNpmUpdate: mocks.stageNpm,
          ensureManagedNpmVersionLease: async () => ({
            release: mocks.releaseLease,
          }),
          pruneManagedNpmVersions: async () => ({
            removed: 0,
            orphanedStagingRemoved: 0,
            reclaimedBytes: 0,
            errors: 0,
          }),
        },
      });
    });

    afterEach(async () => {
      if (savedCliEnv === undefined) {
        delete process.env['QWEN_CODE_CLI'];
      } else {
        process.env['QWEN_CODE_CLI'] = savedCliEnv;
      }
      if (savedPinEnv === undefined) {
        delete process.env['QWEN_CODE_MANAGED_NPM_PIN'];
      } else {
        process.env['QWEN_CODE_MANAGED_NPM_PIN'] = savedPinEnv;
      }
      if (savedQwenHome === undefined) {
        delete process.env['QWEN_HOME'];
      } else {
        process.env['QWEN_HOME'] = savedQwenHome;
      }
      if (savedRuntimeDir === undefined) {
        delete process.env['QWEN_RUNTIME_DIR'];
      } else {
        process.env['QWEN_RUNTIME_DIR'] = savedRuntimeDir;
      }
      setServeHost({ getVersion: async () => 'unknown' });
      await rm(rootDir, { recursive: true, force: true });
    });

    it('keeps one-click updates available for --managed-only daemon start', async () => {
      const args = buildDaemonStartArgs({
        entry: launcherBootstrap,
        port: 0,
        hostname: '127.0.0.1',
        workspaces: [],
        web: true,
        requireAuth: false,
        managed: true,
        managedDataDir: dataDir,
        managedApprovalMode: 'default',
        managedOnly: true,
      }).args;
      expect(args).toContain('--managed-only');

      const gateway = await startManagedLocalGateway({
        port: 0,
        hostname: '127.0.0.1',
        token: TOKEN,
        dataDirectory: dataDir,
        webShellDir,
        discoveryDir,
        qwenCodeVersion: '1.0.0',
        restartForUpdate: vi.fn(async () => {}),
        managedLocalWeb: {
          javaUrl: 'http://127.0.0.1:1',
          signingKey: SIGNING_KEY,
          tenantId: 'tenant-1',
          actorId: 'actor-1',
          productScope: 'local:test',
          agentId: 'qwen-code',
        },
      });
      try {
        const headers = { Authorization: `Bearer ${TOKEN}` };
        const status = await fetch(`${gateway.url}/daemon/update`, { headers });
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({
          state: 'available',
          currentVersion: '1.0.0',
          latestVersion: '2.0.0',
          canInstall: true,
        });
        const prepare = await fetch(`${gateway.url}/daemon/update/prepare`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect([200, 202]).toContain(prepare.status);
        await vi.waitFor(() => {
          expect(mocks.stageNpm).toHaveBeenCalledWith(
            '2.0.0',
            resolvedLauncher,
          );
        });
      } finally {
        await gateway.close();
      }
    });

    it('keeps one-click updates available for dual-track --managed daemon start', async () => {
      const args = buildDaemonStartArgs({
        entry: launcherBootstrap,
        port: 0,
        hostname: '127.0.0.1',
        workspaces: [rootDir],
        web: true,
        requireAuth: false,
        managed: true,
        managedDataDir: dataDir,
        managedApprovalMode: 'default',
      }).args;
      expect(args).toContain('--managed');
      expect(args).not.toContain('--managed-only');

      let boundPort = 0;
      const app = createServeApp(
        {
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          port: 0,
          workspace: rootDir,
          token: TOKEN,
          requireAuth: true,
        },
        () => boundPort,
        {
          webShellDir,
          managedLocalWeb: {
            javaUrl: 'http://127.0.0.1:1',
            signingKey: SIGNING_KEY,
            tenantId: 'tenant-1',
            actorId: 'actor-1',
            productScope: 'local:test',
            agentId: 'qwen-code',
            dataDirectory: dataDir,
          },
          restartForUpdate: vi.fn(async () => {}),
        },
      );
      const server = createHttpServer(app);
      tagListener(server, { kind: 'primary' });
      app.locals['acpHandle']?.attachServer(server);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve()),
      );
      const address = server.address();
      boundPort =
        address && typeof address === 'object' ? address.port : boundPort;
      try {
        const status = await fetch(
          `http://127.0.0.1:${boundPort}/daemon/update`,
          { headers: { Authorization: `Bearer ${TOKEN}` } },
        );
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({
          state: 'available',
          currentVersion: '1.0.0',
          latestVersion: '2.0.0',
          canInstall: true,
        });
      } finally {
        await getServeAppLifecycle(app)?.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('drops inherited QWEN_SERVE_PROCESS_STARTED_AT in buildDaemonStartEnv', () => {
      const env = buildDaemonStartEnv(
        {
          [DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]: formatExecveProcessStartedAt(
            process.pid,
            '2026-12-23T01:00:00.000Z',
          ),
        },
        undefined,
      );
      expect(env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toBeUndefined();
    });

    it('preserves >10m original process startedAt in dual-track runQwenServe discovery and records serviceStartedAt', async () => {
      const originalStartMs = Date.now() - 30 * 60_000;
      const originalStartIso = new Date(originalStartMs).toISOString();
      process.env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV] =
        formatExecveProcessStartedAt(process.pid, originalStartIso);

      const handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          port: 0,
          workspace: rootDir,
          token: TOKEN,
          requireAuth: true,
        },
        {
          installSignalHandlers: false,
          preheatBridge: false,
          managedLocalWeb: {
            javaUrl: 'http://127.0.0.1:1',
            signingKey: SIGNING_KEY,
            tenantId: 'tenant-1',
            actorId: 'actor-1',
            productScope: 'local:test',
            agentId: 'qwen-code',
            dataDirectory: dataDir,
          },
          restartForUpdate: vi.fn(async () => {}),
        },
      );
      try {
        expect(
          process.env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV],
        ).toBeUndefined();
        const boundPort = Number(new URL(handle.url).port);
        const discoveryDir = path.join(rootDir, 'qwen-home', 'daemon');
        const { entries } = readDaemonDiscoveries(discoveryDir);
        const match = entries.find((e) => e.record.port === boundPort);
        expect(match).toBeDefined();
        expect(match!.record.startedAt).toBe(originalStartIso);
        expect(match!.record.serviceStartedAt).toBeDefined();
        expect(Date.parse(match!.record.serviceStartedAt!)).toBeGreaterThan(
          originalStartMs + 25 * 60_000,
        );
        expect(
          listenerIdentityVerified(
            match!.record,
            match!.record.pidNamespace,
            () => true,
            () => originalStartMs,
          ),
        ).toBe(true);
        expect(
          listenerIdentityVerified(
            match!.record,
            match!.record.pidNamespace,
            () => true,
            () => Date.now(),
          ),
        ).toBe(false);
      } finally {
        await handle.close();
      }
    });

    it('lets daemon stop and restart manage a real process across a >10m in-place update while rejecting a recycled PID', async () => {
      const discoveryDir = path.join(rootDir, 'qwen-home', 'daemon');
      const fakeServe = path.join(rootDir, 'qwen-fake-serve.mjs');
      await writeFile(
        fakeServe,
        [
          "import { createServer } from 'node:http';",
          "const server = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); });",
          "server.listen(0, '127.0.0.1', () => { const a = server.address(); process.stdout.write(String(a.port) + '\\n'); });",
          "process.on('SIGTERM', () => { server.close(() => process.exit(0)); });",
        ].join('\n'),
      );
      const child = spawn(process.execPath, [fakeServe, 'serve', '--managed'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const port = await new Promise<number>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const line = buf.split('\n')[0]?.trim();
          if (line && /^\d+$/.test(line)) resolve(Number(line));
        });
        child.once('exit', (code) =>
          reject(new Error(`fake serve exited early (${code})`)),
        );
      });
      const osStartMs = processStartTime(child.pid!);
      expect(osStartMs).toBeTypeOf('number');
      const serviceStartedAt = new Date(osStartMs! + 30 * 60_000).toISOString();

      // Control: if startedAt had been overwritten with +30m service boot time,
      // OS process-start verification would reject the original PID.
      expect(processStartMatchesRecord(serviceStartedAt, osStartMs)).toBe(
        false,
      );

      // 1) PID reuse guard: record claims the daemon started 30m earlier than
      //    the actual OS process currently holding child.pid -> daemon stop refuses.
      const recycledRecord: DaemonDiscoveryRecord = {
        v: 1,
        pid: child.pid!,
        port,
        hostname: '127.0.0.1',
        url: `http://127.0.0.1:${port}`,
        workspaces: [rootDir],
        primaryWorkspace: rootDir,
        startedAt: new Date(osStartMs! - 30 * 60_000).toISOString(),
        serviceStartedAt: new Date(osStartMs!).toISOString(),
        auth: 'none',
        managedLocal: { enabled: true, dataDirectory: dataDir },
      };
      writeDaemonDiscovery(recycledRecord, discoveryDir);
      expect(listenerIdentityVerified(recycledRecord)).toBe(false);

      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const savedExitCode = process.exitCode;
      try {
        process.exitCode = undefined;
        await yargs(['daemon', 'stop', '--port', String(port)])
          .command(daemonCommand)
          .exitProcess(false)
          .parseAsync();
        expect(process.exitCode).toBe(1);
        const errOut = stderrSpy.mock.calls.map(([c]) => String(c)).join('');
        expect(errOut).toContain('start time does not match');
        // Child process must NOT have been signaled.
        expect(child.exitCode).toBeNull();

        // 2) Preserved original process startedAt + newer serviceStartedAt (+30m):
        //    both restart-plan identity check and daemon stop succeed!
        const preservedRecord: DaemonDiscoveryRecord = {
          ...recycledRecord,
          startedAt: new Date(osStartMs!).toISOString(),
          serviceStartedAt,
        };
        writeDaemonDiscovery(preservedRecord, discoveryDir);
        expect(listenerIdentityVerified(preservedRecord)).toBe(true);
        const restartPlan = buildDaemonRestartPlan(
          preservedRecord,
          {},
          launcherBootstrap,
        );
        expect(restartPlan.error).toBeUndefined();

        // daemon status --json exposes both original startedAt and newer serviceStartedAt.
        stdoutSpy.mockClear();
        process.exitCode = undefined;
        await yargs(['daemon', 'status', '--json'])
          .command(daemonCommand)
          .exitProcess(false)
          .parseAsync();
        const statusJson = JSON.parse(
          stdoutSpy.mock.calls.map(([c]) => String(c)).join(''),
        ) as { startedAt: string; serviceStartedAt?: string };
        expect(statusJson.startedAt).toBe(preservedRecord.startedAt);
        expect(statusJson.serviceStartedAt).toBe(serviceStartedAt);

        stderrSpy.mockClear();
        process.exitCode = undefined;
        await yargs(['daemon', 'stop', '--port', String(port)])
          .command(daemonCommand)
          .exitProcess(false)
          .parseAsync();
        expect(process.exitCode ?? 0).toBe(0);
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null) resolve();
          else child.once('exit', () => resolve());
        });
      } finally {
        process.exitCode = savedExitCode;
        stderrSpy.mockRestore();
        stdoutSpy.mockRestore();
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    });

    it('preserves a saved token across an update-style dual-track close and removes it on normal close', async () => {
      const discoveryDir = path.join(rootDir, 'qwen-home', 'daemon');
      const managedLocalWeb = {
        javaUrl: 'http://127.0.0.1:1',
        signingKey: SIGNING_KEY,
        tenantId: 'tenant-1',
        actorId: 'actor-1',
        productScope: 'local:test',
        agentId: 'qwen-code',
        dataDirectory: dataDir,
      };
      const startServe = (port: number) =>
        runQwenServe(
          {
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            port,
            workspace: rootDir,
            token: TOKEN,
            requireAuth: true,
          },
          {
            installSignalHandlers: false,
            preheatBridge: false,
            managedLocalWeb,
            restartForUpdate: async () => {},
          },
        );

      const handle = await startServe(0);
      const port = Number(new URL(handle.url).port);
      writeDaemonToken(port, process.pid, TOKEN, discoveryDir);
      expect(readDaemonToken(port, process.pid, discoveryDir)).toBe(TOKEN);
      await handle.close({ preserveDaemonToken: true });
      expect(
        readDaemonDiscoveries(discoveryDir).entries.some(
          (entry) =>
            entry.record.port === port && entry.record.pid === process.pid,
        ),
      ).toBe(false);
      expect(readDaemonToken(port, process.pid, discoveryDir)).toBe(TOKEN);

      const replacement = await startServe(port);
      try {
        expect(Number(new URL(replacement.url).port)).toBe(port);
        expect(readDaemonToken(port, process.pid, discoveryDir)).toBe(TOKEN);
      } finally {
        await replacement.close();
      }
      expect(readDaemonToken(port, process.pid, discoveryDir)).toBeUndefined();
    });

    it('forwards the inherited process start time from dual-track runQwenServe to the internal restarter execve env', async () => {
      const originalStartIso = new Date(Date.now() - 30 * 60_000).toISOString();
      const executableLauncher = path.join(rootDir, 'fake-launcher.mjs');
      await writeFile(
        executableLauncher,
        '#!/usr/bin/env sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\n',
      );
      await chmod(executableLauncher, 0o755);
      const originalExecveDescriptor = Object.getOwnPropertyDescriptor(
        process,
        'execve',
      );
      const execve = vi.fn();
      Object.defineProperty(process, 'execve', {
        value: execve,
        configurable: true,
        writable: true,
      });
      let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;
      try {
        handle = await runQwenServe(
          {
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            port: 0,
            workspace: rootDir,
            token: TOKEN,
            requireAuth: true,
          },
          {
            installSignalHandlers: false,
            preheatBridge: false,
            processStartedAt: originalStartIso,
            updateRestartArgv: ['serve', '--port', '0'],
            managedLocalWeb: {
              javaUrl: 'http://127.0.0.1:1',
              signingKey: SIGNING_KEY,
              tenantId: 'tenant-1',
              actorId: 'actor-1',
              productScope: 'local:test',
              agentId: 'qwen-code',
              dataDirectory: dataDir,
            },
          },
        );
        expect(updateRestartCapture.options.at(-1)?.processStartedAt).toBe(
          originalStartIso,
        );
        const restarter = updateRestartCapture.restarters.at(-1);
        expect(restarter).toBeTypeOf('function');
        execve.mockReturnValue(undefined as never);
        await restarter!(executableLauncher);
        const [, , execEnv] = execve.mock.calls[0] as [
          string,
          string[],
          NodeJS.ProcessEnv,
        ];
        expect(execEnv[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toBe(
          `${process.pid}:${originalStartIso}`,
        );
      } finally {
        await handle?.close().catch(() => undefined);
        if (originalExecveDescriptor) {
          Object.defineProperty(process, 'execve', originalExecveDescriptor);
        } else {
          Reflect.deleteProperty(process, 'execve');
        }
      }
    });

    it('forwards manual-only update instructions from dual-track runQwenServe through createServeApp to daemon maintenance', async () => {
      const manualOnlyInstructions = (latest: string) => [
        `manual update ${latest}`,
      ];
      const handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          port: 0,
          workspace: rootDir,
          token: TOKEN,
          requireAuth: true,
        },
        {
          installSignalHandlers: false,
          preheatBridge: false,
          restartForUpdate: async () => {},
          daemonUpdateManualOnlyInstructions: manualOnlyInstructions,
          managedLocalWeb: {
            javaUrl: 'http://127.0.0.1:1',
            signingKey: SIGNING_KEY,
            tenantId: 'tenant-1',
            actorId: 'actor-1',
            productScope: 'local:test',
            agentId: 'qwen-code',
            dataDirectory: dataDir,
          },
        },
      );
      try {
        expect(
          maintenanceCapture.options.at(-1)?.[
            'daemonUpdateManualOnlyInstructions'
          ],
        ).toBe(manualOnlyInstructions);
      } finally {
        await handle.close();
      }
    });
  },
);
