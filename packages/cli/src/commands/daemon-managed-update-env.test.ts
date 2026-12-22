/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer as createHttpServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setServeHost } from '@qwen-code/serve/host.js';
import { startManagedLocalGateway } from '@qwen-code/serve/managed-local-gateway.js';
import { createServeApp } from '@qwen-code/serve/server.js';
import { getServeAppLifecycle } from '@qwen-code/serve/serve-app-lifecycle.js';
import { tagListener } from '@qwen-code/serve/local-control/listener-identity.js';
import { buildDaemonStartArgs, buildDaemonStartEnv } from './daemon.js';

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  installation: vi.fn(),
  settings: vi.fn(),
  stageNpm: vi.fn(),
  activate: vi.fn(),
  cleanup: vi.fn(),
  releaseLease: vi.fn(),
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/settings/config/settings.js')
  >()),
  loadSettings: mocks.settings,
}));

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
      process.env['QWEN_CODE_CLI'] = childEnv['QWEN_CODE_CLI'];
      process.env['QWEN_CODE_MANAGED_NPM_PIN'] =
        childEnv['QWEN_CODE_MANAGED_NPM_PIN'];
      process.env['QWEN_HOME'] = path.join(rootDir, 'qwen-home');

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
  },
);
