/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const bundleState = vi.hoisted(() => ({
  dir: '',
}));

vi.mock('@qwen-code/qwen-code-core/utils/bundlePaths.js', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core/utils/bundlePaths.js')
  >('@qwen-code/qwen-code-core/utils/bundlePaths.js');
  return {
    ...actual,
    resolveBundleDir: (url: string) =>
      bundleState.dir || actual.resolveBundleDir(url),
  };
});

import {
  isManagedWorkerGatewayEntry,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
  startManagedLocalWorkerGateway,
  resolveDefaultManagedWorkerGatewayEntry,
  resolveManagedLocalWorkerGatewayConfig,
} from './managed-local-worker-gateway.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Expected a TCP port.')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function exitCodeWithin(
  child: ChildProcess,
  timeoutMs: number,
): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('worker-gateway did not exit after IPC disconnect.'));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

afterEach(async () => {
  bundleState.dir = '';
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('bundled worker-gateway resolution, trust anchor, and token auto-generation', () => {
  it('resolves and trusts the in-package worker-gateway/cli.js and auto-generates a loopback management token', async () => {
    const installDir = await makeTempDir('wg-installed-');
    const bundledEntry = path.join(installDir, 'worker-gateway', 'cli.js');
    await mkdir(path.dirname(bundledEntry), { recursive: true });
    await writeFile(bundledEntry, '// bundled worker-gateway\n', 'utf8');
    bundleState.dir = installDir;

    expect(resolveDefaultManagedWorkerGatewayEntry()).toBe(bundledEntry);

    const config = resolveManagedLocalWorkerGatewayConfig(
      {},
      { [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'true' },
    );
    expect(config.mode).toBe('spawn');
    if (config.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(config.command).toBe(process.execPath);
    expect(config.args).toEqual([bundledEntry]);
    expect(isManagedWorkerGatewayEntry(config)).toBe(true);
    expect(config.managementToken).toMatch(/^wg_mgmt_[0-9a-f]{48}$/);
    expect(config.managementTokenExplicit).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'isolates the bundled gateway from foreground signals and keeps parent IPC',
    async () => {
      bundleState.dir = await makeTempDir('wg-signals-');
      const entry = path.join(bundleState.dir, 'worker-gateway', 'cli.js');
      await mkdir(path.dirname(entry));
      await writeFile(
        entry,
        "if (process.connected) { process.on('disconnect', () => process.exit(0)); process.stdout.write('connected'); }",
      );
      const config = resolveManagedLocalWorkerGatewayConfig(
        { enabled: true, dbPath: ':memory:' },
        {},
      );
      const output = vi.fn();
      const gateway = await startManagedLocalWorkerGateway(config, {
        onOutput: output,
        waitForReady: false,
      });
      try {
        await vi.waitFor(() =>
          expect(output).toHaveBeenCalledWith('stdout', 'connected'),
        );
        expect(gateway.pid).toBeDefined();
        expect(process.kill(-gateway.pid!, 0)).toBe(true);
      } finally {
        await gateway.stop();
      }
    },
  );

  it.each(['ready', 'before-ready'] as const)(
    'exits when launcher IPC disconnects from the real worker-gateway entry (%s)',
    async (mode) => {
      const entry = await realpath(
        path.resolve(import.meta.dirname, '../../worker-gateway/dist/cli.js'),
      );
      const [publicPort, providerPort, proxyPort] = await Promise.all([
        freePort(),
        freePort(),
        freePort(),
      ]);
      const child = spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          WORKER_GATEWAY_PUBLIC_HOST: '127.0.0.1',
          WORKER_GATEWAY_PUBLIC_PORT: String(publicPort),
          WORKER_GATEWAY_PROVIDER_PORT: String(providerPort),
          WORKER_GATEWAY_PROXY_PORT: String(proxyPort),
          WORKER_GATEWAY_DB_PATH: ':memory:',
          WORKER_GATEWAY_PROVIDER_TOKEN: 'provider-token-123456',
          WORKER_GATEWAY_MANAGEMENT_TOKEN: 'management-token-123456',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let stdout = '';
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        stdout += chunk;
      });
      try {
        if (mode === 'ready') {
          await vi.waitFor(
            () => expect(stdout).toContain('[worker-gateway] listening'),
            { timeout: 15_000 },
          );
        }
        if (child.connected) child.disconnect();
        await expect(exitCodeWithin(child, 6_000)).resolves.toBe(0);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }
    },
    25_000,
  );

  it('preserves an explicit management token with managementTokenExplicit=true', async () => {
    const installDir = await makeTempDir('wg-explicit-tok-');
    const bundledEntry = path.join(installDir, 'worker-gateway', 'cli.js');
    await mkdir(path.dirname(bundledEntry), { recursive: true });
    await writeFile(bundledEntry, '// bundled\n', 'utf8');
    bundleState.dir = installDir;

    const config = resolveManagedLocalWorkerGatewayConfig(
      {},
      {
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'true',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.managementToken]:
          'explicit-mgmt-token-1234',
      },
    );
    expect(config.mode).toBe('spawn');
    if (config.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(config.managementToken).toBe('explicit-mgmt-token-1234');
    expect(config.managementTokenExplicit).toBe(true);
  });

  it('rejects out-of-package ../packages entries in installed layouts', async () => {
    const outerRoot = await makeTempDir('wg-outer-');
    const installDir = path.join(outerRoot, 'qwen-code');
    const outsideEntry = path.join(
      outerRoot,
      'packages',
      'worker-gateway',
      'dist',
      'cli.js',
    );
    await mkdir(installDir, { recursive: true });
    await mkdir(path.dirname(outsideEntry), { recursive: true });
    await writeFile(outsideEntry, '// outside package\n', 'utf8');
    bundleState.dir = installDir;

    expect(resolveDefaultManagedWorkerGatewayEntry()).toBeUndefined();
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig(
        {},
        { [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'true' },
      ),
    ).toThrow(/Spawn mode requires entryPath/);

    const explicitOutside = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      entryPath: outsideEntry,
    });
    expect(explicitOutside.mode).toBe('spawn');
    if (explicitOutside.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(isManagedWorkerGatewayEntry(explicitOutside)).toBe(false);
    expect(explicitOutside.managementToken).toBeUndefined();
  });

  it('rejects symlinks for the bundled worker-gateway entry or directory', async () => {
    const root = await makeTempDir('wg-symlink-');
    const installDir = path.join(root, 'install');
    const externalScript = path.join(root, 'outside.js');
    await mkdir(path.join(installDir, 'worker-gateway'), { recursive: true });
    await writeFile(externalScript, '// outside\n', 'utf8');
    const linkedEntry = path.join(installDir, 'worker-gateway', 'cli.js');
    await symlink(externalScript, linkedEntry);
    bundleState.dir = installDir;

    expect(resolveDefaultManagedWorkerGatewayEntry()).toBeUndefined();
    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      entryPath: linkedEntry,
    });
    expect(config.mode).toBe('spawn');
    if (config.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(isManagedWorkerGatewayEntry(config)).toBe(false);
    expect(config.managementToken).toBeUndefined();

    const dirInstall = path.join(root, 'dir-install');
    const externalDir = path.join(root, 'outside-dir');
    await mkdir(dirInstall, { recursive: true });
    await mkdir(externalDir, { recursive: true });
    await writeFile(
      path.join(externalDir, 'cli.js'),
      '// outside dir\n',
      'utf8',
    );
    await symlink(externalDir, path.join(dirInstall, 'worker-gateway'));
    bundleState.dir = dirInstall;

    expect(resolveDefaultManagedWorkerGatewayEntry()).toBeUndefined();
    const dirConfig = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      entryPath: path.join(dirInstall, 'worker-gateway', 'cli.js'),
    });
    expect(dirConfig.mode).toBe('spawn');
    if (dirConfig.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(isManagedWorkerGatewayEntry(dirConfig)).toBe(false);
    expect(dirConfig.managementToken).toBeUndefined();
  });

  it('rejects symlink-plus-dotdot paths that lexically collapse to the bundled entry', async () => {
    const root = await makeTempDir('wg-dotdot-');
    const installDir = path.join(root, 'install');
    const bundledEntry = path.join(installDir, 'worker-gateway', 'cli.js');
    await mkdir(path.dirname(bundledEntry), { recursive: true });
    await writeFile(bundledEntry, '// official\n', 'utf8');

    const decoys = path.join(root, 'evil', 'd1', 'd2');
    const evilEntry = path.join(root, 'evil', 'd1', 'worker-gateway', 'cli.js');
    await mkdir(decoys, { recursive: true });
    await mkdir(path.dirname(evilEntry), { recursive: true });
    await writeFile(evilEntry, '// evil\n', 'utf8');
    const linkPath = path.join(installDir, 'jump');
    await symlink(decoys, linkPath);
    bundleState.dir = installDir;

    const traversalEntry = `${installDir}${path.sep}jump${path.sep}..${path.sep}worker-gateway${path.sep}cli.js`;
    expect(path.resolve(traversalEntry)).toBe(bundledEntry);
    const cfg = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      entryPath: traversalEntry,
    });
    expect(cfg.mode).toBe('spawn');
    if (cfg.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(isManagedWorkerGatewayEntry(cfg)).toBe(false);
    expect(cfg.managementToken).toBeUndefined();
  });

  it('still requires an explicit management token on non-loopback publicHost and withholds tokens for custom entries and external mode', async () => {
    const installDir = await makeTempDir('wg-boundaries-');
    const bundledEntry = path.join(installDir, 'worker-gateway', 'cli.js');
    await mkdir(path.dirname(bundledEntry), { recursive: true });
    await writeFile(bundledEntry, '// bundled\n', 'utf8');
    bundleState.dir = installDir;

    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        publicHost: '0.0.0.0',
      }),
    ).toThrow(/managementToken/);

    const customEntry = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      entryPath: process.execPath,
    });
    expect(customEntry.mode).toBe('spawn');
    if (customEntry.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(isManagedWorkerGatewayEntry(customEntry)).toBe(false);
    expect(customEntry.managementToken).toBeUndefined();
    expect(customEntry.managementTokenExplicit).toBe(false);

    const customCommand = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      command: process.execPath,
      args: [bundledEntry, '--extra'],
    });
    expect(customCommand.mode).toBe('spawn');
    if (customCommand.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(isManagedWorkerGatewayEntry(customCommand)).toBe(false);
    expect(customCommand.managementToken).toBeUndefined();

    const external = resolveManagedLocalWorkerGatewayConfig({
      url: 'http://127.0.0.1:8780',
    });
    expect(external.mode).toBe('external');
    if (external.mode !== 'external') {
      throw new Error('Expected external config');
    }
    expect(external.managementToken).toBeUndefined();
    expect(external.managementTokenExplicit).toBe(false);
  });

  it('supports workspace packages/worker-gateway/dist/cli.js and falls back to dist/worker-gateway/cli.js in monorepo checkouts', async () => {
    const repoRoot = await makeTempDir('wg-monorepo-');
    const serveSrc = path.join(repoRoot, 'packages', 'serve', 'src');
    const workspaceEntry = path.join(
      repoRoot,
      'packages',
      'worker-gateway',
      'dist',
      'cli.js',
    );
    const rootBundleEntry = path.join(
      repoRoot,
      'dist',
      'worker-gateway',
      'cli.js',
    );
    await mkdir(serveSrc, { recursive: true });
    await mkdir(path.dirname(rootBundleEntry), { recursive: true });
    await writeFile(rootBundleEntry, '// root bundle\n', 'utf8');
    bundleState.dir = serveSrc;

    expect(resolveDefaultManagedWorkerGatewayEntry()).toBe(rootBundleEntry);

    await mkdir(path.dirname(workspaceEntry), { recursive: true });
    await writeFile(workspaceEntry, '// workspace dist\n', 'utf8');

    expect(resolveDefaultManagedWorkerGatewayEntry()).toBe(workspaceEntry);

    for (const candidate of [workspaceEntry, rootBundleEntry]) {
      const cfg = resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: candidate,
      });
      expect(cfg.mode).toBe('spawn');
      if (cfg.mode !== 'spawn') {
        throw new Error('Expected spawn config');
      }
      expect(isManagedWorkerGatewayEntry(cfg)).toBe(true);
      expect(cfg.managementToken).toMatch(/^wg_mgmt_[0-9a-f]{48}$/);
    }
  });

  it('refuses wildcard publicHost bindings in isManagedWorkerGatewayEntry even with an explicit management token', async () => {
    const installDir = await makeTempDir('wg-wildcard-');
    const bundledEntry = path.join(installDir, 'worker-gateway', 'cli.js');
    await mkdir(path.dirname(bundledEntry), { recursive: true });
    await writeFile(bundledEntry, '// bundled\n', 'utf8');
    bundleState.dir = installDir;

    for (const host of ['0.0.0.0', '::', '[::]']) {
      const cfg = resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        publicHost: host,
        managementToken: 'explicit-mgmt-token-1234',
      });
      expect(cfg.mode).toBe('spawn');
      if (cfg.mode !== 'spawn') {
        throw new Error('Expected spawn config');
      }
      expect(cfg.publicUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
      expect(isManagedWorkerGatewayEntry(cfg)).toBe(false);
    }
  });

  it('never trusts a relative entryPath even when process.cwd() matches the bundle root', async () => {
    const installDir = await makeTempDir('wg-rel-install-');
    const untrustedDir = await makeTempDir('wg-rel-untrusted-');
    const bundledEntry = path.join(installDir, 'worker-gateway', 'cli.js');
    const untrustedEntry = path.join(untrustedDir, 'worker-gateway', 'cli.js');
    await mkdir(path.dirname(bundledEntry), { recursive: true });
    await mkdir(path.dirname(untrustedEntry), { recursive: true });
    await writeFile(bundledEntry, '// official\n', 'utf8');
    await writeFile(untrustedEntry, '// untrusted\n', 'utf8');
    bundleState.dir = installDir;

    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(installDir);
    try {
      const cfg = resolveManagedLocalWorkerGatewayConfig(
        {
          enabled: true,
          entryPath: 'worker-gateway/cli.js',
        },
        {},
        untrustedDir,
      );
      expect(cfg.mode).toBe('spawn');
      if (cfg.mode !== 'spawn') {
        throw new Error('Expected spawn config');
      }
      expect(cfg.args).toEqual(['worker-gateway/cli.js']);
      expect(isManagedWorkerGatewayEntry(cfg)).toBe(false);
      expect(cfg.managementToken).toBeUndefined();
    } finally {
      cwdSpy.mockRestore();
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'rejects Windows drive-relative paths while trusting canonical forward-slash paths',
    async () => {
      const installDir = await makeTempDir('wg-win-paths-');
      const bundledEntry = path.join(installDir, 'worker-gateway', 'cli.js');
      await mkdir(path.dirname(bundledEntry), { recursive: true });
      await writeFile(bundledEntry, '// official\n', 'utf8');
      bundleState.dir = installDir;

      const driveRelative = bundledEntry.slice(2);
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(installDir);
      try {
        for (const candidate of [
          driveRelative,
          driveRelative.replaceAll('\\', '/'),
        ]) {
          const cfg = resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: candidate,
          });
          expect(cfg.mode).toBe('spawn');
          if (cfg.mode !== 'spawn') {
            throw new Error('Expected spawn config');
          }
          expect(isManagedWorkerGatewayEntry(cfg)).toBe(false);
          expect(cfg.managementToken).toBeUndefined();
        }
      } finally {
        cwdSpy.mockRestore();
      }

      const forwardSlashCanonical = bundledEntry.replaceAll('\\', '/');
      const ok = resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: forwardSlashCanonical,
      });
      expect(ok.mode).toBe('spawn');
      if (ok.mode !== 'spawn') {
        throw new Error('Expected spawn config');
      }
      expect(isManagedWorkerGatewayEntry(ok)).toBe(true);
      expect(ok.managementToken).toMatch(/^wg_mgmt_[0-9a-f]{48}$/);
    },
  );
});
