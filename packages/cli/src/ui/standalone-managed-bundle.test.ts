/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tar from 'tar';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  performStandaloneUpdate,
  prepareStandaloneUpdate,
} from './standalone-update.js';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  stageBundledRuntime: vi.fn(),
  verifyBundledRuntime: vi.fn(),
  resolveManagedLocalRuntime: vi.fn(),
  readManagedLocalRuntimeMetadata: vi.fn(),
  resolveManagedUpdate: vi.fn(),
}));
vi.mock('@qwen-code/serve/managed-local-update.js', () => mocks);
vi.mock('@qwen-code/serve/managed-local-runtime.js', () => mocks);
vi.mock('@qwen-code/serve/support/utils/load-undici.js', () => ({
  loadUndici: async () => mocks,
}));

const target = `${process.platform}-${process.arch}`;
const dedicated = `qwen-code-managed-local-${target}.tar.gz`;
const ordinary = `qwen-code-${target}.tar.gz`;
const manifest = {
  name: '@qwen-code/qwen-code',
  version: '1.0.0',
  runtime: 'node',
  target,
  managedLocal: true,
};
const runtime = (root: string) => path.join(root, 'lib', 'managed-runtime');
const jar = (root: string) =>
  fs.readFileSync(path.join(runtime(root), 'server.jar'), 'utf8');

describe.skipIf(process.platform === 'win32')(
  'managed-local standalone updates',
  () => {
    let root: string;
    let installed: string;
    let bundle: string;
    beforeEach(() => {
      vi.resetAllMocks();
      vi.stubEnv('QWEN_UPDATE_BASE_URL', 'https://updates.example.com');
      vi.stubEnv('QWEN_REQUIRE_SIGNATURE', undefined);
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-update-'));
      vi.stubEnv('HOME', root);
      vi.stubEnv('QWEN_HOME', path.join(root, 'qwen-home'));
      vi.stubEnv('SHELL', '');
      installed = path.join(root, 'lib', 'installed');
      bundle = path.join(root, 'qwen-code');
      fs.mkdirSync(runtime(installed), { recursive: true });
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify(manifest),
      );
      fs.writeFileSync(path.join(runtime(installed), 'server.jar'), 'old');
      fs.mkdirSync(path.join(bundle, 'node', 'bin'), { recursive: true });
      fs.mkdirSync(path.join(bundle, 'lib'));
      fs.writeFileSync(
        path.join(bundle, 'node', 'bin', 'node'),
        `#!/bin/sh
case "$1" in
-e) echo '{"runtime":"node","platform":"${process.platform}","arch":"${process.arch}"}' ;;
*) echo 2.0.0 ;;
esac
`,
        { mode: 0o755 },
      );
      for (const file of ['cli.js', 'cli-entry.js'])
        fs.writeFileSync(path.join(bundle, 'lib', file), '');
    });
    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    async function publish(full: boolean) {
      fs.writeFileSync(
        path.join(bundle, 'manifest.json'),
        JSON.stringify({
          ...manifest,
          version: '2.0.0',
          managedLocal: full || undefined,
        }),
      );
      if (full) {
        fs.mkdirSync(runtime(bundle));
        fs.writeFileSync(path.join(runtime(bundle), 'server.jar'), 'new');
      }
      const file = path.join(root, 'archive.tar.gz');
      await tar.create({ cwd: root, file, gzip: true }, ['qwen-code']);
      const bytes = fs.readFileSync(file);
      const hash = createHash('sha256').update(bytes).digest('hex');
      mocks.fetch.mockImplementation(async (url: string) => {
        if (url.endsWith('/SHA256SUMS'))
          return new Response(
            `${hash}  ${ordinary}\n${full ? `${hash} *${dedicated}` : ''}`,
          );
        if (url.endsWith(full ? dedicated : ordinary))
          return new Response(bytes);
        return new Response('', { status: 404 });
      });
    }

    function movedBackupPath(...segments: string[]) {
      const entries = fs
        .readdirSync(path.dirname(installed))
        .filter((entry) => entry.startsWith('.qwen-backup-'));
      expect(entries).toHaveLength(1);
      return path.join(
        path.dirname(installed),
        entries[0]!,
        'bundle',
        ...segments,
      );
    }

    function stagedPackagePath() {
      const entries = fs
        .readdirSync(path.dirname(installed))
        .filter((entry) => entry.startsWith('.qwen-code-update-'));
      expect(entries).toHaveLength(1);
      return path.join(
        path.dirname(installed),
        entries[0]!,
        'extracted',
        'qwen-code',
        'lib',
        'package.json',
      );
    }

    it('verifies the dedicated archive before returning, swaps the whole bundle and leaves PATH alone', async () => {
      await publish(true);
      const update = await prepareStandaloneUpdate(installed, 'v2.0.0');
      expect(mocks.verifyBundledRuntime).toHaveBeenCalledWith(
        expect.stringMatching(/lib\/managed-runtime$/),
        { runtimeVersion: '2.0.0' },
      );
      expect(mocks.stageBundledRuntime).not.toHaveBeenCalled();
      expect(jar(installed)).toBe('old');
      await expect(update.activate()).resolves.toBe('done');
      expect(jar(installed)).toBe('new');
      expect(jar(`${installed}.old`)).toBe('old');
      expect(fs.existsSync(path.join(root, 'bin'))).toBe(false);
    });

    it('rejects a target without explicit runtime adoption before switching', async () => {
      fs.writeFileSync(path.join(bundle, 'lib', 'package.json'), '{}');
      await publish(true);
      await expect(
        prepareStandaloneUpdate(installed, '2.0.0', {
          managedRuntime: 'explicit',
        }),
      ).rejects.toThrow('does not support Managed runtime adoption');
      expect(jar(installed)).toBe('old');
    });

    it('restores only the exact activated pair on handoff failure', async () => {
      await publish(true);
      const update = await prepareStandaloneUpdate(installed, '2.0.0');
      await update.activate();
      update.cleanup();
      fs.renameSync(`${installed}.old`, `${installed}.saved`);
      fs.cpSync(`${installed}.saved`, `${installed}.old`, { recursive: true });
      expect(() => update.rollbackActivation!()).toThrow(
        'changed before rollback',
      );
      expect(jar(installed)).toBe('new');
      fs.renameSync(`${installed}.old`, `${installed}.copy`);
      fs.renameSync(`${installed}.saved`, `${installed}.old`);
      update.rollbackActivation!();
      expect(jar(installed)).toBe('old');
      expect(jar(`${installed}.copy`)).toBe('old');
    });

    it('composes a complete direct update when only the Node archive is listed', async () => {
      await publish(false);
      mocks.stageBundledRuntime.mockImplementation(
        async (_: string, destination: string) => {
          fs.mkdirSync(destination);
          fs.writeFileSync(path.join(destination, 'server.jar'), 'staged');
        },
      );
      await expect(performStandaloneUpdate(installed, '2.0.0')).resolves.toBe(
        'done',
      );
      expect(mocks.stageBundledRuntime).toHaveBeenCalledWith(
        runtime(installed),
        expect.stringMatching(/lib\/managed-runtime$/),
        { runtimeVersion: '2.0.0' },
      );
      expect(jar(installed)).toBe('staged');
      expect(
        JSON.parse(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ),
      ).toEqual({ ...manifest, version: '2.0.0' });
      expect(jar(`${installed}.old`)).toBe('old');
    });

    it('uses the target CLI runtime pin when a release reuses a runtime version', async () => {
      const runtimeTarget = {
        runtimeVersion: '1.9.0',
        serverSha256: 'c'.repeat(64),
      };
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify({ ...manifest, managedLocal: undefined }),
      );
      fs.writeFileSync(
        path.join(bundle, 'lib', 'package.json'),
        JSON.stringify({
          managedRuntimeAdoption: 1,
          managedRuntimeVersion: runtimeTarget.runtimeVersion,
          managedRuntimeServerSha256: runtimeTarget.serverSha256,
        }),
      );
      await publish(false);
      const update = await prepareStandaloneUpdate(installed, '2.0.0', {
        managedRuntime: 'installed',
      });
      expect(update.managedRuntimeTarget).toEqual(runtimeTarget);
      expect(mocks.stageBundledRuntime).not.toHaveBeenCalled();

      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify(manifest),
      );
      await publish(true);
      await expect(
        prepareStandaloneUpdate(installed, '2.0.0'),
      ).resolves.toMatchObject({ managedRuntimeTarget: runtimeTarget });
      expect(mocks.verifyBundledRuntime).toHaveBeenCalledWith(
        expect.stringMatching(/lib\/managed-runtime$/),
        runtimeTarget,
      );

      fs.rmSync(runtime(bundle), { recursive: true, force: true });
      await publish(false);
      mocks.stageBundledRuntime.mockImplementation(
        async (_: string, destination: string) => {
          fs.mkdirSync(destination, { recursive: true });
          fs.writeFileSync(path.join(destination, 'server.jar'), 'staged');
        },
      );
      await expect(
        prepareStandaloneUpdate(installed, '2.0.0'),
      ).resolves.toMatchObject({ managedRuntimeTarget: runtimeTarget });
      expect(mocks.stageBundledRuntime).toHaveBeenCalledWith(
        runtime(installed),
        expect.stringMatching(/lib\/managed-runtime$/),
        runtimeTarget,
      );
    });

    it.each([true, false])(
      'fails preparation without publishing a plain archive (dedicated=%s)',
      async (full) => {
        await publish(full);
        (full
          ? mocks.verifyBundledRuntime
          : mocks.stageBundledRuntime
        ).mockRejectedValue(new Error('bad JAR'));
        await expect(
          prepareStandaloneUpdate(installed, '2.0.0'),
        ).rejects.toThrow('bad JAR');
        expect(jar(installed)).toBe('old');
        expect(fs.readdirSync(path.dirname(installed))).toEqual(['installed']);
      },
    );

    it('rejects links even when they point inside the bundle', async () => {
      fs.symlinkSync('cli.js', path.join(bundle, 'lib', 'link'));
      await publish(true);
      await expect(prepareStandaloneUpdate(installed, '2.0.0')).rejects.toThrow(
        'Unsafe managed-local archive entry',
      );
      expect(mocks.verifyBundledRuntime).not.toHaveBeenCalled();
    });

    it('refuses a replaced installation and releases its lock', async () => {
      await publish(true);
      const update = await prepareStandaloneUpdate(installed, '2.0.0');
      fs.renameSync(installed, `${installed}.moved`);
      fs.cpSync(`${installed}.moved`, installed, { recursive: true });
      await expect(update.activate()).rejects.toThrow(
        'changed during download',
      );
      expect(jar(installed)).toBe('old');
      expect(
        fs.existsSync(path.join(path.dirname(installed), '.qwen-update.lock')),
      ).toBe(false);
    });

    it('rejects runtime metadata changed between prepare and activation', async () => {
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify({ ...manifest, managedLocal: undefined }),
      );
      fs.writeFileSync(
        path.join(bundle, 'lib', 'package.json'),
        JSON.stringify({
          managedRuntimeAdoption: 1,
          managedRuntimeVersion: '1.9.0',
          managedRuntimeServerSha256: 'd'.repeat(64),
        }),
      );
      await publish(false);
      const update = await prepareStandaloneUpdate(installed, '2.0.0', {
        managedRuntime: 'installed',
      });
      const packagePath = stagedPackagePath();
      const stagedPackage = JSON.parse(
        fs.readFileSync(packagePath, 'utf8'),
      ) as Record<string, unknown>;
      fs.writeFileSync(
        packagePath,
        JSON.stringify({ ...stagedPackage, managedRuntimeVersion: '9.9.9' }),
      );
      await expect(update.activate()).rejects.toThrow(
        'Target CLI runtime metadata changed during download',
      );
      expect(
        JSON.parse(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ).version,
      ).toBe('1.0.0');
    });

    it('rejects adoption support removed between prepare and activation', async () => {
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify({ ...manifest, managedLocal: undefined }),
      );
      fs.writeFileSync(
        path.join(bundle, 'lib', 'package.json'),
        JSON.stringify({
          managedRuntimeAdoption: 1,
          managedRuntimeVersion: '1.9.0',
        }),
      );
      await publish(false);
      const update = await prepareStandaloneUpdate(installed, '2.0.0', {
        managedRuntime: 'explicit',
      });
      const packagePath = stagedPackagePath();
      const stagedPackage = JSON.parse(
        fs.readFileSync(packagePath, 'utf8'),
      ) as Record<string, unknown>;
      delete stagedPackage['managedRuntimeAdoption'];
      fs.writeFileSync(packagePath, JSON.stringify(stagedPackage));
      await expect(update.activate()).rejects.toThrow(
        'does not support Managed runtime adoption',
      );
      expect(
        JSON.parse(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ).version,
      ).toBe('1.0.0');
    });

    it.each(['installed', 'explicit'] as const)(
      'stages %s beside the install and preserves unrelated backups',
      async (managedRuntime) => {
        fs.writeFileSync(
          path.join(installed, 'manifest.json'),
          JSON.stringify({ ...manifest, managedLocal: undefined }),
        );
        fs.writeFileSync(
          path.join(bundle, 'lib', 'package.json'),
          JSON.stringify({ managedRuntimeAdoption: 1 }),
        );
        await publish(false);
        const update = await prepareStandaloneUpdate(installed, '2.0.0', {
          managedRuntime,
        });
        expect(fs.readdirSync(path.dirname(installed))).toContainEqual(
          expect.stringMatching(/^\.qwen-code-update-/),
        );
        fs.mkdirSync(`${installed}.old`);
        fs.writeFileSync(`${installed}.old/data`, 'keep');
        await expect(update.activate()).resolves.toBe('done');
        expect(fs.readFileSync(movedBackupPath('data'), 'utf8')).toBe('keep');
        expect(
          JSON.parse(
            fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
          ).version,
        ).toBe('2.0.0');
      },
    );

    it('moves an unrelated rollback path aside without deleting it', async () => {
      await publish(true);
      fs.writeFileSync(`${installed}.old`, 'unrelated');
      await expect(performStandaloneUpdate(installed, '2.0.0')).resolves.toBe(
        'done',
      );
      expect(jar(installed)).toBe('new');
      expect(fs.readFileSync(movedBackupPath(), 'utf8')).toBe('unrelated');
    });

    it('moves a backup without a manifest aside without deleting it', async () => {
      await publish(true);
      fs.mkdirSync(`${installed}.old`);
      fs.writeFileSync(path.join(`${installed}.old`, 'keep.txt'), 'keep');
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      try {
        await expect(performStandaloneUpdate(installed, '2.0.0')).resolves.toBe(
          'done',
        );
        expect(stderr).toHaveBeenCalledWith(
          expect.stringMatching(
            /Warning: Moved unrecognized backup at .+\.old aside to .+\.qwen-backup-.+\/bundle\./u,
          ),
        );
      } finally {
        stderr.mockRestore();
      }
      expect(jar(installed)).toBe('new');
      expect(fs.readFileSync(movedBackupPath('keep.txt'), 'utf8')).toBe('keep');
    });

    it('continues when stderr is closed while moving an unrecognized backup', async () => {
      await publish(true);
      fs.mkdirSync(`${installed}.old`);
      fs.writeFileSync(path.join(`${installed}.old`, 'keep.txt'), 'keep');
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => {
          throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
        });
      try {
        await expect(performStandaloneUpdate(installed, '2.0.0')).resolves.toBe(
          'done',
        );
      } finally {
        stderr.mockRestore();
      }
      expect(jar(installed)).toBe('new');
      expect(fs.readFileSync(movedBackupPath('keep.txt'), 'utf8')).toBe('keep');
    });

    it('rotates a legacy backup whose manifest omits target', async () => {
      const backup = await publishWithBackup(false);
      const manifestPath = path.join(backup, 'manifest.json');
      const legacy = JSON.parse(
        fs.readFileSync(manifestPath, 'utf8'),
      ) as Record<string, unknown>;
      delete legacy['target'];
      fs.writeFileSync(manifestPath, JSON.stringify(legacy));
      fs.writeFileSync(path.join(backup, 'keep.txt'), 'keep');
      const update = await prepareStandaloneUpdate(installed, '2.0.0', {
        managedRuntime: 'installed',
      });
      await expect(update.activate()).resolves.toBe('done');
      expect(
        JSON.parse(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ).version,
      ).toBe('2.0.0');
      expect(
        fs
          .readdirSync(path.dirname(installed))
          .filter((entry) => entry.startsWith('.qwen-backup-')),
      ).toEqual([]);
      expect(fs.existsSync(path.join(backup, 'keep.txt'))).toBe(false);
    });

    async function publishWithBackup(
      full: boolean,
      name = manifest.name,
      version = '0.9.0',
    ) {
      const current = { ...manifest, managedLocal: full || undefined };
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify(current),
      );
      await publish(full);
      const backup = `${installed}.old`;
      fs.cpSync(bundle, backup, { recursive: true });
      fs.writeFileSync(
        path.join(backup, 'manifest.json'),
        JSON.stringify({ ...current, name, version }),
      );
      return backup;
    }

    it.each([true, false])(
      'preserves Managed state created during the activation hook (full=%s)',
      async (full) => {
        const backup = await publishWithBackup(full);
        const update = await prepareStandaloneUpdate(installed, '2.0.0', {
          managedRuntime: 'installed',
        });
        const state = path.join(backup, 'data', 'state.json');
        const rollback = vi.fn();
        await expect(
          update.activate(async () => {
            fs.mkdirSync(path.dirname(state));
            fs.writeFileSync(state, '{}');
            return { rollback };
          }),
        ).rejects.toThrow('overlaps the standalone installation');
        expect(rollback).toHaveBeenCalledOnce();
        expect(fs.readFileSync(state, 'utf8')).toBe('{}');
        expect(jar(installed)).toBe('old');
        expect(fs.readdirSync(path.dirname(installed)).sort()).toEqual([
          'installed',
          'installed.old',
        ]);
      },
    );

    it('keeps both installations if the live directory changes during activation', async () => {
      const backup = await publishWithBackup(false);
      const update = await prepareStandaloneUpdate(installed, '2.0.0', {
        managedRuntime: 'installed',
      });
      const rollback = vi.fn();
      const sentinel = path.join(installed, 'keep.txt');
      await expect(
        update.activate(async () => {
          const moved = `${installed}.moved`;
          fs.renameSync(installed, moved);
          fs.cpSync(moved, installed, { recursive: true });
          fs.writeFileSync(sentinel, 'keep');
          return { rollback };
        }),
      ).rejects.toThrow('changed during download');
      expect(rollback).toHaveBeenCalledOnce();
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
      expect(
        JSON.parse(fs.readFileSync(path.join(backup, 'manifest.json'), 'utf8'))
          .version,
      ).toBe('0.9.0');
    });

    it.each([
      { managed: true, name: '@other/unrelated', version: '0.9.0' },
      { managed: true, name: manifest.name, version: 'invalid' },
      { managed: false, name: '@other/unrelated', version: '0.9.0' },
    ])(
      'moves a Node backup with invalid package identity aside %j',
      async ({ managed, name, version }) => {
        const backup = await publishWithBackup(false, name, version);
        fs.writeFileSync(path.join(backup, 'keep.txt'), 'keep');
        const update = await prepareStandaloneUpdate(
          installed,
          '2.0.0',
          managed ? { managedRuntime: 'installed' } : undefined,
        );
        await expect(update.activate()).resolves.toBe('done');
        expect(fs.readFileSync(movedBackupPath('keep.txt'), 'utf8')).toBe(
          'keep',
        );
        expect(
          JSON.parse(
            fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
          ).version,
        ).toBe('2.0.0');
      },
    );

    it.each([true, false])(
      'rotates a valid previous backup on activation (full=%s)',
      async (full) => {
        const backup = await publishWithBackup(full);
        const update = await prepareStandaloneUpdate(installed, '2.0.0', {
          managedRuntime: 'installed',
        });
        await expect(update.activate()).resolves.toBe('done');
        expect(jar(backup)).toBe('old');
      },
    );

    it('prepares the runtime cache for a CLI update before activating', async () => {
      fs.writeFileSync(
        path.join(installed, 'lib', 'package.json'),
        JSON.stringify({ managedRuntimeVersion: '1.0.0' }),
      );
      fs.writeFileSync(path.join(installed, 'lib', 'cli.js'), '');
      fs.writeFileSync(
        path.join(bundle, 'lib', 'package.json'),
        JSON.stringify({ managedRuntimeAdoption: 1 }),
      );
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', path.join(root, 'source'));
      const prepare = vi.fn(async () => {});
      const recheck = vi.fn(async () => {});
      const rollback = vi.fn();
      const commit = vi.fn(async () => ({
        adoptionMarker: {
          path: '/marker',
          content: '/source',
          previousContent: null,
        },
        rollback,
      }));
      mocks.resolveManagedLocalRuntime.mockResolvedValue({
        source: 'explicit',
        adopted: true,
        java: '/jre/bin/java',
        serverJar: '/runtime/server.jar',
        cliEntry: '/runtime/cli.js',
        serverSha256: 'a'.repeat(64),
        protocolVersion: 1,
      });
      mocks.readManagedLocalRuntimeMetadata.mockResolvedValue({
        javaSource: 'bundled',
      });
      mocks.resolveManagedUpdate.mockResolvedValue({
        dataDir: '/data',
        explicitPath: '/source',
        needsConsent: false,
        prepare,
        recheck,
        commit,
      });
      await publish(true);
      mocks.verifyBundledRuntime.mockResolvedValue(undefined);
      await expect(performStandaloneUpdate(installed, '2.0.0')).resolves.toBe(
        'done',
      );
      expect(prepare).toHaveBeenCalledWith({ runtimeVersion: '2.0.0' });
      expect(recheck).toHaveBeenCalledWith({ runtimeVersion: '2.0.0' });
      expect(commit).toHaveBeenCalledWith({ runtimeVersion: '2.0.0' });
      expect(rollback).not.toHaveBeenCalled();
      expect(
        JSON.parse(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ).version,
      ).toBe('2.0.0');
    });

    it('rolls back an activation hook when the staged swap fails', async () => {
      await publish(true);
      const update = await prepareStandaloneUpdate(installed, '2.0.0');
      const rollback = vi.fn();
      const parent = path.dirname(installed);
      await expect(
        update.activate(async () => {
          for (const entry of fs.readdirSync(parent)) {
            if (entry.startsWith('.qwen-code-update-')) {
              fs.rmSync(path.join(parent, entry), {
                recursive: true,
                force: true,
              });
            }
          }
          return { rollback };
        }),
      ).rejects.toThrow();
      expect(rollback).toHaveBeenCalledOnce();
      expect(
        JSON.parse(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ).version,
      ).toBe('1.0.0');
    });

    it('ignores an invalid current runtime cache when preparing a regular standalone update', async () => {
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify({ ...manifest, managedLocal: undefined }),
      );
      fs.writeFileSync(
        path.join(installed, 'lib', 'package.json'),
        JSON.stringify({ managedRuntimeVersion: '1.0.0' }),
      );
      fs.writeFileSync(path.join(installed, 'lib', 'cli.js'), '');
      fs.mkdirSync(
        path.join(
          Storage.getGlobalQwenDir(),
          'managed-runtime',
          '1.0.0',
          target,
        ),
        { recursive: true },
      );
      mocks.resolveManagedLocalRuntime.mockRejectedValueOnce(
        new Error('No compatible Managed runtime cache is available.'),
      );
      await publish(false);
      await expect(performStandaloneUpdate(installed, '2.0.0')).resolves.toBe(
        'done',
      );
      expect(mocks.resolveManagedLocalRuntime).toHaveBeenCalledTimes(1);
      expect(mocks.resolveManagedLocalRuntime).toHaveBeenCalledWith(
        path.join(installed, 'lib', 'cli.js'),
        undefined,
        expect.objectContaining({ cacheOnly: true }),
      );
      expect(mocks.resolveManagedUpdate).not.toHaveBeenCalled();
    });

    it('activates a simple prepared standalone update even when a managed cache exists', async () => {
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify({ ...manifest, managedLocal: undefined }),
      );
      fs.writeFileSync(
        path.join(installed, 'lib', 'package.json'),
        JSON.stringify({ managedRuntimeVersion: '1.0.0' }),
      );
      fs.writeFileSync(path.join(installed, 'lib', 'cli.js'), '');
      const cached = path.join(
        Storage.getGlobalQwenDir(),
        'managed-runtime',
        '0.9.0',
        target,
      );
      fs.mkdirSync(path.join(cached, 'jre', 'bin'), { recursive: true });
      fs.writeFileSync(
        path.join(cached, 'manifest.json'),
        JSON.stringify({ javaSource: 'bundled' }),
      );
      fs.writeFileSync(path.join(cached, 'server.jar'), 'jar');
      fs.writeFileSync(path.join(cached, 'jre', 'bin', 'java'), '');
      mocks.resolveManagedLocalRuntime.mockResolvedValue({
        source: 'installed',
        java: '/cache/jre/bin/java',
        serverJar: '/cache/server.jar',
        cliEntry: '/cache/cli.js',
        serverSha256: 'b'.repeat(64),
        protocolVersion: 1,
      });
      await publish(false);
      const prepared = await prepareStandaloneUpdate(installed, '2.0.0');
      await expect(prepared.activate()).resolves.toBe('done');
      expect(mocks.resolveManagedLocalRuntime).not.toHaveBeenCalled();
      expect(mocks.resolveManagedUpdate).not.toHaveBeenCalled();
      expect(
        JSON.parse(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ).version,
      ).toBe('2.0.0');
    });

    it('prepares an installed bundled-JRE cache for a regular standalone CLI update', async () => {
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify({ ...manifest, managedLocal: undefined }),
      );
      fs.writeFileSync(
        path.join(installed, 'lib', 'package.json'),
        JSON.stringify({ managedRuntimeVersion: '1.0.0' }),
      );
      fs.writeFileSync(path.join(installed, 'lib', 'cli.js'), '');
      const fallbackCache = path.join(
        Storage.getGlobalQwenDir(),
        'managed-runtime',
        '0.9.0',
        target,
      );
      fs.mkdirSync(path.join(fallbackCache, 'jre', 'bin'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(fallbackCache, 'manifest.json'),
        JSON.stringify({ javaSource: 'bundled' }),
      );
      fs.writeFileSync(path.join(fallbackCache, 'server.jar'), 'jar');
      fs.writeFileSync(path.join(fallbackCache, 'jre', 'bin', 'java'), '');
      const prepare = vi.fn(async () => {});
      mocks.resolveManagedLocalRuntime.mockResolvedValue({
        source: 'installed',
        java: '/cache/jre/bin/java',
        serverJar: '/cache/server.jar',
        cliEntry: '/cache/cli.js',
        serverSha256: 'b'.repeat(64),
        protocolVersion: 1,
      });
      mocks.readManagedLocalRuntimeMetadata.mockResolvedValue({
        javaSource: 'bundled',
      });
      mocks.resolveManagedUpdate.mockResolvedValue({
        dataDir: '/data',
        needsConsent: false,
        prepare,
      });
      await publish(false);
      await expect(performStandaloneUpdate(installed, '2.0.0')).resolves.toBe(
        'done',
      );
      expect(mocks.resolveManagedLocalRuntime).toHaveBeenCalledTimes(2);
      expect(mocks.resolveManagedLocalRuntime).toHaveBeenNthCalledWith(
        1,
        path.join(installed, 'lib', 'cli.js'),
        undefined,
        expect.objectContaining({
          cacheOnly: true,
          preferBundledCacheFallback: true,
        }),
      );
      expect(prepare).toHaveBeenCalledWith({ runtimeVersion: '2.0.0' });
      expect(
        JSON.parse(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ).version,
      ).toBe('2.0.0');
    });

    it('refuses an explicit downgrade for a managed runtime installation', async () => {
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify({
          ...manifest,
          managedLocal: undefined,
          version: '2.0.0',
        }),
      );
      fs.writeFileSync(
        path.join(installed, 'lib', 'package.json'),
        JSON.stringify({ managedRuntimeVersion: '2.0.0' }),
      );
      fs.writeFileSync(path.join(installed, 'lib', 'cli.js'), '');
      mocks.resolveManagedLocalRuntime.mockResolvedValue({
        source: 'installed',
        java: '/cache/jre/bin/java',
        serverJar: '/cache/server.jar',
        cliEntry: '/cache/cli.js',
        serverSha256: 'b'.repeat(64),
        protocolVersion: 1,
      });
      await expect(performStandaloneUpdate(installed, '1.0.0')).rejects.toThrow(
        'Installing an older version',
      );
      expect(mocks.resolveManagedUpdate).not.toHaveBeenCalled();
    });

    it('blocks CLI updates when managed data or an explicit runtime overlaps the install', async () => {
      const data = path.join(installed, 'data');
      fs.mkdirSync(data);
      fs.writeFileSync(path.join(data, 'state.json'), '{}');
      await expect(performStandaloneUpdate(installed, '2.0.0')).rejects.toThrow(
        'overlaps the standalone installation',
      );
      fs.rmSync(data, { recursive: true });
      const failedData = `${installed}.failed`;
      fs.mkdirSync(failedData);
      fs.writeFileSync(path.join(failedData, 'state.json'), '{}');
      await expect(performStandaloneUpdate(installed, '2.0.0')).rejects.toThrow(
        'overlaps the standalone installation',
      );
      fs.rmSync(failedData, { recursive: true });
      const parentState = path.join(path.dirname(installed), 'state.json');
      fs.writeFileSync(
        parentState,
        JSON.stringify({
          schemaVersion: 1,
          installationId: 'id',
          publicToken: 'token',
        }),
      );
      await expect(performStandaloneUpdate(installed, '2.0.0')).rejects.toThrow(
        'overlaps the standalone installation',
      );
      fs.rmSync(parentState);
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', `${installed}.failed`);
      await expect(prepareStandaloneUpdate(installed, '2.0.0')).rejects.toThrow(
        'overlaps the standalone installation',
      );
    });
  },
);
