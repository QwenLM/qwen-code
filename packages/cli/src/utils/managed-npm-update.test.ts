/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tar from 'tar';
import { nativePlatformPackageName } from '@qwen-code/qwen-code-core/utils/native-platform-package.js';
import {
  activateManagedNpmUpdate,
  cleanupManagedNpmUpdate,
  installManagedNpmUpdate,
  prepareManagedNpmUpdate,
  stageManagedNpmUpdate,
} from './managed-npm-update.js';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { createHash } from 'node:crypto';
import { mockCompromisedLock } from '../test-utils/mock-compromised-lock.js';
import * as npmRuntime from './npm-runtime.js';

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-npm-update-'));
  temporaryDirectories.push(directory);
  return directory;
}

function writeNativePlatformPackage(
  prefix: string,
  packageName: string,
  version: string,
  options?: { withBinaries?: boolean },
): string {
  const pkgRoot = path.join(prefix, 'node_modules', ...packageName.split('/'));
  fs.mkdirSync(pkgRoot, { recursive: true });
  fs.writeFileSync(
    path.join(pkgRoot, 'package.json'),
    JSON.stringify({ name: packageName, version }),
  );
  if (options?.withBinaries) {
    const vendorDir = `${process.arch}-${process.platform}`;
    for (const [tool, bin] of [
      ['ripgrep', 'rg'],
      ['session-scan', 'qwen-session-scan'],
      ['landlock-run', 'qwen-landlock-run'],
    ] as const) {
      const filePath = path.join(pkgRoot, 'vendor', tool, vendorDir, bin);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, '#!/bin/sh\n');
      fs.chmodSync(filePath, 0o644);
    }
  }
  return pkgRoot;
}

function writeInstallation(
  prefix: string,
  version: string,
  options?: {
    declareNativeVersion?: string;
    installNativeVersion?: string;
    withNativeBinaries?: boolean;
  },
): void {
  const packageRoot = path.join(
    prefix,
    'node_modules',
    '@qwen-code',
    'qwen-code',
  );
  fs.mkdirSync(packageRoot, { recursive: true });
  const nativePkg = nativePlatformPackageName();
  const manifest: Record<string, unknown> = {
    name: '@qwen-code/qwen-code',
    version,
  };
  if (options?.declareNativeVersion && nativePkg) {
    manifest['optionalDependencies'] = {
      [nativePkg]: options.declareNativeVersion,
    };
  }
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify(manifest),
  );
  fs.writeFileSync(path.join(packageRoot, 'cli.js'), '');
  fs.writeFileSync(
    path.join(packageRoot, 'cli-entry.js'),
    `if (process.argv.includes('--version')) process.stdout.write('${version}\\n'); else await import('./cli.js');\n`,
  );
  if (options?.installNativeVersion && nativePkg) {
    writeNativePlatformPackage(
      prefix,
      nativePkg,
      options.installNativeVersion,
      {
        withBinaries: options.withNativeBinaries,
      },
    );
  }
}

function writeBaseInstallation(root: string, version = '1.0.0'): string {
  const packageRoot = path.join(
    root,
    'global',
    'node_modules',
    '@qwen-code',
    'qwen-code',
  );
  const bootstrap = path.join(packageRoot, 'cli-entry.js');
  fs.mkdirSync(path.dirname(bootstrap), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', version }),
  );
  fs.writeFileSync(bootstrap, 'global launcher');
  return bootstrap;
}

function vendoredRipgrepDir(prefix: string): string {
  return path.join(
    prefix,
    'node_modules',
    '@qwen-code',
    'qwen-code',
    'vendor',
    'ripgrep',
  );
}

// Mirror the published tarball: pnpm pack normalizes every non-`bin` file to
// 0644, including the vendored ripgrep binaries (#12668). The win32 directory
// ships rg.exe instead of rg and must not fail activation, and COPYING is the
// non-directory entry the real tree carries beside the platform directories —
// so the heal tries `COPYING/rg` and has to swallow that failure too.
function writeVendoredRipgrep(prefix: string): string {
  const ripgrepDir = vendoredRipgrepDir(prefix);
  for (const platform of ['x64-linux', 'arm64-darwin', 'x64-win32']) {
    fs.mkdirSync(path.join(ripgrepDir, platform), { recursive: true });
  }
  for (const binary of ['x64-linux/rg', 'arm64-darwin/rg']) {
    const filePath = path.join(ripgrepDir, binary);
    fs.writeFileSync(filePath, 'fake rg');
    fs.chmodSync(filePath, 0o644);
  }
  fs.writeFileSync(path.join(ripgrepDir, 'x64-win32', 'rg.exe'), 'fake');
  fs.writeFileSync(path.join(ripgrepDir, 'COPYING'), 'license');
  return ripgrepDir;
}

// Windows has no POSIX mode bits; stat reports 0o666 for a writable regular
// file, so the exec-bit assertion is only meaningful on the POSIX installs
// this heals. Guarding the assertion rather than the case keeps the win32
// fixture above — the only coverage of the ENOENT swallow — running everywhere.
function expectExecBit(filePath: string): void {
  if (process.platform !== 'win32') {
    expect(fs.statSync(filePath).mode & 0o111).not.toBe(0);
  }
}

// Rewind an activated payload to the state a build without the heal leaves it
// in, so the heal of an already-adopted version directory is observable.
function clearVendoredRipgrepExecBits(prefix: string): void {
  for (const binary of ['x64-linux/rg', 'arm64-darwin/rg']) {
    fs.chmodSync(path.join(vendoredRipgrepDir(prefix), binary), 0o644);
  }
}

beforeEach(() => {
  vi.stubEnv('NPM_CONFIG_GLOBALCONFIG', '/global/npmrc');
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('managed npm update', () => {
  it('installs with the original Node interpreter after a Bun handoff', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const originalNode = path.join(root, 'node', 'bin', 'node');
    const nodePath = vi
      .spyOn(npmRuntime, 'getNpmNodePath')
      .mockReturnValue(originalNode);
    const spawnFn = vi.fn(
      (_command: string, args: readonly string[]): ReturnType<typeof spawn> => {
        writeInstallation(args[args.indexOf('--prefix') + 1]!, '2.0.0');
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 0));
        return child as ReturnType<typeof spawn>;
      },
    );
    try {
      await stageManagedNpmUpdate(
        '2.0.0',
        bootstrap,
        path.join(root, 'updates'),
        spawnFn as unknown as typeof spawn,
      );
      expect(spawnFn).toHaveBeenCalledWith(
        originalNode,
        expect.arrayContaining([
          expect.stringMatching(/npm-cli\.js$/),
          'install',
        ]),
        expect.objectContaining({ windowsHide: true }),
      );
    } finally {
      nodePath.mockRestore();
    }
  });

  it('downloads and validates a staged payload without activating it', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const spawnFn = vi.fn(
      (_command: string, args: readonly string[]): ReturnType<typeof spawn> => {
        writeInstallation(args[args.indexOf('--prefix') + 1]!, '2.0.0');
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 0));
        return child as ReturnType<typeof spawn>;
      },
    );

    const update = await stageManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
      spawnFn as unknown as typeof spawn,
    );

    expect(fs.existsSync(update.stagingDir)).toBe(true);
    expect(fs.existsSync(update.versionDir)).toBe(false);
    expect(fs.existsSync(path.join(update.launcherRoot, 'active.json'))).toBe(
      false,
    );
    expect(fs.readFileSync(bootstrap, 'utf8')).toBe('global launcher');
    await activateManagedNpmUpdate(update, '2.0.0', bootstrap);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(update.launcherRoot, 'active.json'), 'utf8'),
      ),
    ).toMatchObject({ version: '2.0.0' });
  });

  it.each([0, 1])(
    'cleans failed download or validation (exit code %s)',
    async (exitCode) => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      let stagingDir = '';
      const spawnFn = vi.fn(
        (
          _command: string,
          args: readonly string[],
        ): ReturnType<typeof spawn> => {
          stagingDir = args[args.indexOf('--prefix') + 1]!;
          writeInstallation(stagingDir, '9.0.0');
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('close', exitCode));
          return child as ReturnType<typeof spawn>;
        },
      );
      await expect(
        stageManagedNpmUpdate(
          '2.0.0',
          bootstrap,
          path.join(root, 'updates'),
          spawnFn as unknown as typeof spawn,
        ),
      ).rejects.toThrow(
        exitCode === 0 ? 'did not match' : 'npm install exited',
      );
      expect(fs.existsSync(stagingDir)).toBe(false);
    },
  );

  it('stages an exact version for one launcher', () => {
    const root = makeTemporaryDirectory();
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      writeBaseInstallation(root),
      path.join(root, 'updates'),
    );

    expect(update.installArgs).toEqual([
      'install',
      '--globalconfig',
      path.resolve('/global/npmrc'),
      '--prefix',
      update.stagingDir,
      '--global=false',
      '--no-save',
      '--package-lock=false',
      '--no-audit',
      '--no-fund',
      '@qwen-code/qwen-code@2.0.0',
    ]);
    expect(update.versionDir).toBe(
      path.join(update.launcherRoot, 'versions', '2.0.0'),
    );
  });

  it('never overrides npm registry-host replacement', () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
    );
    // The option is host-wide in pacote, so forcing it would reroute every
    // non-@qwen-code tarball off a pass-through mirror.
    expect(update.installArgs).not.toContain('--replace-registry-host=never');
    expect(
      update.installArgs.some((a) => a.startsWith('--replace-registry-host')),
    ).toBe(false);
  });

  it('activates a verified install without changing running files', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const runningChunk = path.join(root, 'running', 'old.js');
    fs.mkdirSync(path.dirname(runningChunk));
    fs.writeFileSync(runningChunk, 'old chunk');
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
    );
    writeInstallation(update.stagingDir, '2.0.0');

    await activateManagedNpmUpdate(update, '2.0.0', bootstrap);

    expect(fs.existsSync(update.versionDir)).toBe(true);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(update.launcherRoot, 'active.json'), 'utf8'),
      ),
    ).toMatchObject({
      version: '2.0.0',
      bootstrap: fs.realpathSync(bootstrap),
      baseVersion: '1.0.0',
    });
    expect(fs.readFileSync(bootstrap, 'utf8')).toBe('global launcher');
    expect(fs.readFileSync(runningChunk, 'utf8')).toBe('old chunk');
  });

  it('restores the exec bit on vendored ripgrep binaries during activation', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
    );
    writeInstallation(update.stagingDir, '2.0.0');
    writeVendoredRipgrep(update.stagingDir);

    await activateManagedNpmUpdate(update, '2.0.0', bootstrap);

    const activatedRipgrep = vendoredRipgrepDir(update.versionDir);
    for (const binary of ['x64-linux/rg', 'arm64-darwin/rg']) {
      expectExecBit(path.join(activatedRipgrep, binary));
    }
  });

  it.skipIf(process.platform === 'win32')(
    'restores exec bits on split @qwen-code/native-* package binaries during activation',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      const update = prepareManagedNpmUpdate(
        '2.0.0',
        bootstrap,
        path.join(root, 'updates'),
      );
      writeInstallation(update.stagingDir, '2.0.0');
      const nativePkg = `@qwen-code/native-${process.platform}-${process.arch}`;
      const vendorDir = `${process.arch}-${process.platform}`;
      const binaries = [
        path.join(
          update.stagingDir,
          'node_modules',
          nativePkg,
          'vendor',
          'ripgrep',
          vendorDir,
          'rg',
        ),
        path.join(
          update.stagingDir,
          'node_modules',
          nativePkg,
          'vendor',
          'session-scan',
          vendorDir,
          'qwen-session-scan',
        ),
        path.join(
          update.stagingDir,
          'node_modules',
          nativePkg,
          'vendor',
          'landlock-run',
          vendorDir,
          'qwen-landlock-run',
        ),
      ];
      for (const filePath of binaries) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, '#!/bin/sh\n');
        fs.chmodSync(filePath, 0o644);
      }

      await activateManagedNpmUpdate(update, '2.0.0', bootstrap);

      for (const rel of [
        ['ripgrep', vendorDir, 'rg'],
        ['session-scan', vendorDir, 'qwen-session-scan'],
        ['landlock-run', vendorDir, 'qwen-landlock-run'],
      ]) {
        expectExecBit(
          path.join(
            update.versionDir,
            'node_modules',
            nativePkg,
            'vendor',
            ...rel,
          ),
        );
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'still activates when chmod fails on a vendored binary',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      const update = prepareManagedNpmUpdate(
        '2.0.0',
        bootstrap,
        path.join(root, 'updates'),
      );
      writeInstallation(update.stagingDir, '2.0.0');
      const stagedRipgrep = writeVendoredRipgrep(update.stagingDir);
      // A self-referential symlink makes chmod fail ELOOP: the portable way to
      // force a failure here, needing neither a read-only mount nor a non-root
      // uid, so it behaves the same on a laptop and on CI. Skipped on win32
      // because creating a symlink there needs a privilege tests do not have.
      const looped = path.join(stagedRipgrep, 'x64-linux', 'rg');
      fs.rmSync(looped);
      fs.symlinkSync('rg', looped);

      // A binary that cannot be chmod'ed must not turn into a failed
      // self-update: a non-zero worker exit is reported as `update-failed`.
      await expect(
        activateManagedNpmUpdate(update, '2.0.0', bootstrap),
      ).resolves.toBeUndefined();

      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(update.launcherRoot, 'active.json'),
            'utf8',
          ),
        ),
      ).toMatchObject({ version: '2.0.0' });
      // The failure does not abort the loop: the remaining binaries heal.
      const activatedRipgrep = vendoredRipgrepDir(update.versionDir);
      expectExecBit(path.join(activatedRipgrep, 'arm64-darwin', 'rg'));
    },
  );

  it('heals the payload it adopts when the rename collides', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const updateRoot = path.join(root, 'updates');
    const adopted = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
    writeInstallation(adopted.versionDir, '2.0.0');
    writeVendoredRipgrep(adopted.versionDir);
    const staged = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
    writeInstallation(staged.stagingDir, '2.0.0');
    writeVendoredRipgrep(staged.stagingDir);

    await activateManagedNpmUpdate(staged, '2.0.0', bootstrap);

    // The freshly healed staging tree is discarded, so the surviving payload
    // has to be healed in its place — otherwise the pointer keeps naming a
    // 0644 tree and no further update fires for this version.
    expect(staged.versionDir).toBe(adopted.versionDir);
    expect(fs.existsSync(staged.stagingDir)).toBe(false);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(staged.launcherRoot, 'active.json'), 'utf8'),
      ),
    ).toMatchObject({ version: '2.0.0' });
    expectExecBit(
      path.join(vendoredRipgrepDir(staged.versionDir), 'x64-linux', 'rg'),
    );
  });

  it('heals the higher version it keeps pointing at', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const updateRoot = path.join(root, 'updates');
    const newer = prepareManagedNpmUpdate('3.0.0', bootstrap, updateRoot);
    writeInstallation(newer.stagingDir, '3.0.0');
    writeVendoredRipgrep(newer.stagingDir);
    await activateManagedNpmUpdate(newer, '3.0.0', bootstrap);
    clearVendoredRipgrepExecBits(newer.versionDir);

    const older = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
    writeInstallation(older.stagingDir, '2.0.0');
    await expect(
      activateManagedNpmUpdate(older, '2.0.0', bootstrap, 'installed'),
    ).rejects.toThrow('newer CLI');
    await activateManagedNpmUpdate(older, '2.0.0', bootstrap);

    // The pointer stays on 3.0.0 and that directory is what the launcher runs,
    // so it is the one that has to come out healed.
    expect(
      JSON.parse(
        fs.readFileSync(path.join(older.launcherRoot, 'active.json'), 'utf8'),
      ),
    ).toMatchObject({ version: '3.0.0' });
    expectExecBit(
      path.join(vendoredRipgrepDir(newer.versionDir), 'x64-linux', 'rg'),
    );
  });

  it('rejects a staged npm target whose runtime pin differs from the prepared target', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
    );
    writeInstallation(update.stagingDir, '2.0.0');
    const file = path.join(
      update.stagingDir,
      'node_modules',
      '@qwen-code',
      'qwen-code',
      'package.json',
    );
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(file, 'utf8')),
        managedRuntimeAdoption: 1,
        managedRuntimeVersion: '1.9.0',
      }),
    );
    await expect(
      activateManagedNpmUpdate(update, '2.0.0', bootstrap, 'installed', {
        runtimeVersion: '1.8.0',
      }),
    ).rejects.toThrow(
      'Staged target CLI does not match the prepared Managed runtime',
    );
  });

  it('verifies active target Managed runtime metadata after a version collision', async () => {
    for (const [stagedFields, activeFields, message] of [
      [
        {
          managedRuntimeAdoption: 1,
          managedRuntimeVersion: '1.9.0',
          managedRuntimeServerSha256: 'a'.repeat(64),
        },
        { managedRuntimeAdoption: 1, managedRuntimeVersion: '1.8.0' },
        'does not match the prepared Managed runtime',
      ],
      [
        { managedRuntimeAdoption: 1, managedRuntimeVersion: '1.9.0' },
        { managedRuntimeAdoption: 0, managedRuntimeVersion: '1.9.0' },
        'does not support Managed runtime adoption',
      ],
    ] as const) {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      const update = prepareManagedNpmUpdate(
        '2.0.0',
        bootstrap,
        path.join(root, 'updates'),
      );
      writeInstallation(update.stagingDir, '2.0.0');
      writeInstallation(update.versionDir, '2.0.0');
      const writeMetadata = (
        prefix: string,
        fields: Record<string, unknown>,
      ) => {
        const file = path.join(
          prefix,
          'node_modules',
          '@qwen-code',
          'qwen-code',
          'package.json',
        );
        fs.writeFileSync(
          file,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(file, 'utf8')),
            ...fields,
          }),
        );
      };
      writeMetadata(update.stagingDir, stagedFields);
      writeMetadata(update.versionDir, activeFields);
      await expect(
        activateManagedNpmUpdate(update, '2.0.0', bootstrap, 'explicit'),
      ).rejects.toThrow(message);
    }
  });

  it('still activates when the lock is compromised during activation', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
    );
    writeInstallation(update.stagingDir, '2.0.0');

    const { lockSpy, getOnCompromised } = mockCompromisedLock();

    try {
      await expect(
        activateManagedNpmUpdate(update, '2.0.0', bootstrap),
      ).resolves.toBeUndefined();
      expect(getOnCompromised()).toBeTypeOf('function');
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(update.launcherRoot, 'active.json'),
            'utf8',
          ),
        ),
      ).toMatchObject({ version: '2.0.0' });
    } finally {
      lockSpy.mockRestore();
    }
  });

  it('installs and activates inside the managed worker', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const updateRoot = path.join(root, 'updates');
    vi.stubEnv('NPM_CONFIG_USERCONFIG', 'config/npmrc');
    const spawnFn = vi.fn(
      (
        _command: string,
        args: readonly string[],
        _options: object,
      ): ReturnType<typeof spawn> => {
        const prefix = args[args.indexOf('--prefix') + 1]!;
        writeInstallation(prefix, '2.0.0');
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 0));
        return child as ReturnType<typeof spawn>;
      },
    );

    await installManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      updateRoot,
      spawnFn as unknown as typeof spawn,
    );

    expect(spawnFn).toHaveBeenCalledWith(
      process.execPath,
      [
        expect.stringMatching(/npm-cli\.js$/),
        'install',
        '--globalconfig',
        path.resolve('/global/npmrc'),
        '--prefix',
        expect.any(String),
        '--global=false',
        '--no-save',
        '--package-lock=false',
        '--no-audit',
        '--no-fund',
        '@qwen-code/qwen-code@2.0.0',
      ],
      expect.objectContaining({
        env: expect.objectContaining({
          NPM_CONFIG_USERCONFIG: path.resolve('config/npmrc'),
        }),
        stdio: ['ignore', 'ignore', 'inherit'],
        timeout: 10 * 60_000,
        windowsHide: true,
      }),
    );
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(
            updateRoot,
            createHash('sha256')
              .update(fs.realpathSync(bootstrap))
              .digest('hex')
              .slice(0, 16),
            'active.json',
          ),
          'utf8',
        ),
      ),
    ).toMatchObject({ version: '2.0.0' });
  });

  it.each([
    ['a mismatched package', '2.0.1', false, 'did not match'],
    ['a failed smoke test', '2.0.0', true, 'Command failed'],
  ])('rejects %s', async (_name, installed, brokenBundle, error) => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
    );
    writeInstallation(update.stagingDir, installed);
    if (brokenBundle) {
      fs.writeFileSync(
        path.join(
          update.stagingDir,
          'node_modules',
          '@qwen-code',
          'qwen-code',
          'cli.js',
        ),
        'this is not valid JavaScript !!!\n',
      );
    }

    await expect(
      activateManagedNpmUpdate(update, '2.0.0', bootstrap),
    ).rejects.toThrow(error);
    expect(fs.existsSync(path.join(update.launcherRoot, 'active.json'))).toBe(
      false,
    );
  });

  it('does not mask a global install that changes while staging', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
    );
    writeInstallation(update.stagingDir, '2.0.0');
    writeBaseInstallation(root, '1.1.0');

    await expect(
      activateManagedNpmUpdate(update, '2.0.0', bootstrap),
    ).rejects.toThrow('changed during update');
  });

  it('replaces a higher pointer from an older global install', async () => {
    const root = makeTemporaryDirectory();
    const updateRoot = path.join(root, 'updates');
    const bootstrap = writeBaseInstallation(root);
    const oldUpdate = prepareManagedNpmUpdate('3.0.0', bootstrap, updateRoot);
    writeInstallation(oldUpdate.stagingDir, '3.0.0');
    await activateManagedNpmUpdate(oldUpdate, '3.0.0', bootstrap);

    writeBaseInstallation(root, '2.0.0');
    const newUpdate = prepareManagedNpmUpdate('2.1.0', bootstrap, updateRoot);
    writeInstallation(newUpdate.stagingDir, '2.1.0');
    await activateManagedNpmUpdate(newUpdate, '2.1.0', bootstrap);

    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(newUpdate.launcherRoot, 'active.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ version: '2.1.0', baseVersion: '2.0.0' });
  });

  it('keeps the highest concurrently activated version', async () => {
    const root = makeTemporaryDirectory();
    const updateRoot = path.join(root, 'updates');
    const bootstrap = writeBaseInstallation(root);
    const older = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
    const newer = prepareManagedNpmUpdate('3.0.0', bootstrap, updateRoot);
    writeInstallation(older.stagingDir, '2.0.0');
    writeInstallation(newer.stagingDir, '3.0.0');

    await Promise.all([
      activateManagedNpmUpdate(older, '2.0.0', bootstrap),
      activateManagedNpmUpdate(newer, '3.0.0', bootstrap),
    ]);

    const active = JSON.parse(
      fs.readFileSync(path.join(newer.launcherRoot, 'active.json'), 'utf8'),
    ) as { version: string };
    expect(active.version).toBe('3.0.0');
    expect(
      fs.existsSync(path.join(newer.launcherRoot, 'versions', active.version)),
    ).toBe(true);
  });

  it('reuses a valid payload activated concurrently for the same version', async () => {
    const root = makeTemporaryDirectory();
    const updateRoot = path.join(root, 'updates');
    const bootstrap = writeBaseInstallation(root);
    const first = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
    const second = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
    writeInstallation(first.stagingDir, '2.0.0');
    writeInstallation(second.stagingDir, '2.0.0');

    await Promise.all([
      activateManagedNpmUpdate(first, '2.0.0', bootstrap),
      activateManagedNpmUpdate(second, '2.0.0', bootstrap),
    ]);

    expect(
      JSON.parse(
        fs.readFileSync(path.join(first.launcherRoot, 'active.json'), 'utf8'),
      ),
    ).toMatchObject({ version: '2.0.0' });
    expect(fs.existsSync(first.versionDir)).toBe(true);
    expect(fs.existsSync(first.stagingDir)).toBe(false);
    expect(fs.existsSync(second.stagingDir)).toBe(false);
  });

  it('isolates payloads for different launchers', async () => {
    const root = makeTemporaryDirectory();
    const updateRoot = path.join(root, 'updates');
    const launcherRoots = new Set<string>();

    for (const bootstrap of [
      writeBaseInstallation(path.join(root, 'node-22')),
      writeBaseInstallation(path.join(root, 'node-24')),
    ]) {
      const update = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
      writeInstallation(update.stagingDir, '2.0.0');
      await activateManagedNpmUpdate(update, '2.0.0', bootstrap);
      launcherRoots.add(update.launcherRoot);
    }

    expect(launcherRoots).toHaveLength(2);
  });

  it('removes a failed staging directory', async () => {
    const root = makeTemporaryDirectory();
    const update = prepareManagedNpmUpdate(
      '2.0.0',
      writeBaseInstallation(root),
      path.join(root, 'updates'),
    );

    await cleanupManagedNpmUpdate(update);

    expect(fs.existsSync(update.stagingDir)).toBe(false);
  });

  it('preserves artifacts whose owning process cannot be proven dead', () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const updateRoot = path.join(root, 'updates');
    const current = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
    const versionsDir = path.dirname(current.stagingDir);
    const missingPid = 999999999;
    const unprovenStagingDir = fs.mkdtempSync(
      path.join(versionsDir, `.2.1.0-${missingPid}-`),
    );
    const unprovenActiveFile = path.join(
      current.launcherRoot,
      `active.json.${missingPid}`,
    );
    const activeStagingDir = fs.mkdtempSync(
      path.join(versionsDir, `.2.2.0-${process.pid}-`),
    );
    const activeTemporaryFile = path.join(
      current.launcherRoot,
      `active.json.${process.pid}`,
    );
    const versionDir = path.join(versionsDir, '1.0.0');
    const unknownDir = path.join(versionsDir, 'unrelated');
    const nonSemverDir = path.join(
      versionsDir,
      `.not-semver-${missingPid}-abc123`,
    );
    const stagingSymlink = path.join(
      versionsDir,
      `.2.3.0-${missingPid}-abcdef`,
    );
    fs.writeFileSync(unprovenActiveFile, 'stale');
    fs.writeFileSync(activeTemporaryFile, 'active');
    fs.mkdirSync(versionDir);
    fs.mkdirSync(unknownDir);
    fs.mkdirSync(nonSemverDir);
    fs.symlinkSync(
      versionDir,
      stagingSymlink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    prepareManagedNpmUpdate('3.0.0', bootstrap, updateRoot);

    expect(fs.existsSync(unprovenStagingDir)).toBe(true);
    expect(fs.existsSync(unprovenActiveFile)).toBe(true);
    expect(fs.existsSync(current.stagingDir)).toBe(true);
    expect(fs.existsSync(activeStagingDir)).toBe(true);
    expect(fs.existsSync(activeTemporaryFile)).toBe(true);
    expect(fs.existsSync(versionDir)).toBe(true);
    expect(fs.existsSync(unknownDir)).toBe(true);
    expect(fs.existsSync(nonSemverDir)).toBe(true);
    expect(fs.existsSync(stagingSymlink)).toBe(true);
  });

  it('reclaims artifacts only after a matching lease proves the process dead', async () => {
    const root = makeTemporaryDirectory();
    const bootstrap = writeBaseInstallation(root);
    const current = prepareManagedNpmUpdate(
      '2.0.0',
      bootstrap,
      path.join(root, 'updates'),
    );
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 60_000)'],
      { stdio: 'ignore' },
    );
    try {
      await once(child, 'spawn');
      const childPid = child.pid;
      if (childPid === undefined) throw new Error('child PID is unavailable');
      const pidNs = readPidNamespaceId();
      const procStart = readProcStartToken(childPid);
      if (process.platform === 'linux') {
        expect(pidNs).not.toBeNull();
        expect(procStart).not.toBeNull();
      }
      const leasesDir = path.join(current.launcherRoot, 'leases');
      fs.mkdirSync(leasesDir, { recursive: true });
      fs.writeFileSync(
        path.join(leasesDir, `${childPid}.json`),
        JSON.stringify({
          version: '2.1.0',
          pid: childPid,
          pidNs,
          procStart,
          startedAt: new Date().toISOString(),
        }),
      );
      const staleStaging = path.join(
        path.dirname(current.stagingDir),
        `.2.1.0-${childPid}-abc123`,
      );
      const legacyTemporary = path.join(
        current.launcherRoot,
        `active.json.${childPid}`,
      );
      const suffixedTemporary = path.join(
        current.launcherRoot,
        `active.json.${childPid}-abcd1234`,
      );
      const historicalOwner = { pid: childPid, pidNs, procStart };
      fs.mkdirSync(staleStaging);
      fs.writeFileSync(
        path.join(staleStaging, '.qwen-owner.json'),
        JSON.stringify({ ...historicalOwner, version: '2.1.0' }),
      );
      fs.writeFileSync(
        legacyTemporary,
        JSON.stringify({ ...historicalOwner, version: '2.1.0' }),
      );
      fs.writeFileSync(
        suffixedTemporary,
        JSON.stringify({ ...historicalOwner, version: '3.0.0' }),
      );
      const exited = once(child, 'exit');
      child.kill();
      await exited;

      prepareManagedNpmUpdate(
        '3.0.0',
        bootstrap,
        path.dirname(current.launcherRoot),
      );

      expect(fs.existsSync(staleStaging)).toBe(false);
      expect(fs.existsSync(legacyTemporary)).toBe(false);
      expect(fs.existsSync(suffixedTemporary)).toBe(false);
    } finally {
      if (
        child.pid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
  });

  const currentNativePkg = nativePlatformPackageName();

  it.skipIf(!currentNativePkg)(
    'does not retry when the declared platform native package lands on the initial install',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      const spawnFn = vi.fn(
        (
          _command: string,
          args: readonly string[],
        ): ReturnType<typeof spawn> => {
          const prefix = args[args.indexOf('--prefix') + 1]!;
          writeInstallation(prefix, '2.0.0', {
            declareNativeVersion: '2.0.0',
            installNativeVersion: '2.0.0',
          });
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('close', 0));
          return child as ReturnType<typeof spawn>;
        },
      );

      const update = await stageManagedNpmUpdate(
        '2.0.0',
        bootstrap,
        path.join(root, 'updates'),
        spawnFn as unknown as typeof spawn,
      );

      expect(spawnFn).toHaveBeenCalledTimes(1);
      await activateManagedNpmUpdate(update, '2.0.0', bootstrap);
      expect(
        fs.existsSync(
          path.join(
            update.versionDir,
            'node_modules',
            ...currentNativePkg!.split('/'),
            'package.json',
          ),
        ),
      ).toBe(true);
    },
  );

  it.skipIf(!currentNativePkg)(
    'retries explicitly with --prefer-online when npm silently skips the declared native package',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      const calls: Array<readonly string[]> = [];
      const spawnFn = vi.fn(
        (
          _command: string,
          args: readonly string[],
        ): ReturnType<typeof spawn> => {
          calls.push([...args]);
          const prefix = args[args.indexOf('--prefix') + 1]!;
          if (calls.length === 1) {
            writeInstallation(prefix, '2.0.0', {
              declareNativeVersion: '2.0.0',
            });
          } else {
            writeInstallation(prefix, '2.0.0', {
              declareNativeVersion: '2.0.0',
              installNativeVersion: '2.0.0',
            });
          }
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('close', 0));
          return child as ReturnType<typeof spawn>;
        },
      );

      const update = await stageManagedNpmUpdate(
        '2.0.0',
        bootstrap,
        path.join(root, 'updates'),
        spawnFn as unknown as typeof spawn,
      );

      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual([
        expect.stringMatching(/npm-cli\.js$/),
        'install',
        '--globalconfig',
        path.resolve('/global/npmrc'),
        '--prefix',
        update.stagingDir,
        '--global=false',
        '--no-save',
        '--package-lock=false',
        '--no-audit',
        '--no-fund',
        '--prefer-online',
        '@qwen-code/qwen-code@2.0.0',
        `${currentNativePkg}@2.0.0`,
      ]);
    },
  );

  it.skipIf(!currentNativePkg)(
    'fails staging and cleans up when the explicit native package retry exits non-zero',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      let stagingDir = '';
      let attempts = 0;
      const spawnFn = vi.fn(
        (
          _command: string,
          args: readonly string[],
        ): ReturnType<typeof spawn> => {
          attempts += 1;
          stagingDir = args[args.indexOf('--prefix') + 1]!;
          if (attempts === 1) {
            writeInstallation(stagingDir, '2.0.0', {
              declareNativeVersion: '2.0.0',
            });
          }
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('close', attempts === 1 ? 0 : 1));
          return child as ReturnType<typeof spawn>;
        },
      );

      await expect(
        stageManagedNpmUpdate(
          '2.0.0',
          bootstrap,
          path.join(root, 'updates'),
          spawnFn as unknown as typeof spawn,
        ),
      ).rejects.toThrow(
        new RegExp(
          `${currentNativePkg!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@2\\.0\\.0 could not be installed.*@qwen-code:registry=https://registry\\.npmjs\\.org.*replace-registry-host=never`,
        ),
      );
      expect(attempts).toBe(2);
      expect(fs.existsSync(stagingDir)).toBe(false);
    },
  );

  it.skipIf(!currentNativePkg)(
    'rejects staging when retry exits 0 without landing the matching native package version',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      let stagingDir = '';
      let attempts = 0;
      const spawnFn = vi.fn(
        (
          _command: string,
          args: readonly string[],
        ): ReturnType<typeof spawn> => {
          attempts += 1;
          stagingDir = args[args.indexOf('--prefix') + 1]!;
          writeInstallation(stagingDir, '2.0.0', {
            declareNativeVersion: '2.0.0',
            ...(attempts === 2 ? { installNativeVersion: '1.9.9' } : {}),
          });
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('close', 0));
          return child as ReturnType<typeof spawn>;
        },
      );

      await expect(
        stageManagedNpmUpdate(
          '2.0.0',
          bootstrap,
          path.join(root, 'updates'),
          spawnFn as unknown as typeof spawn,
        ),
      ).rejects.toThrow(
        `missing platform native package ${currentNativePkg}@2.0.0`,
      );
      expect(attempts).toBe(2);
      expect(fs.existsSync(stagingDir)).toBe(false);
    },
  );

  it.skipIf(!currentNativePkg)(
    'gives the mirror remedy and host-wide disclosure when npm silently skips the native package',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      // Both attempts exit 0 without landing the native package: npm skipped
      // the optional dependency because the mirror lacks its packument.
      const spawnFn = vi.fn(
        (
          _command: string,
          args: readonly string[],
        ): ReturnType<typeof spawn> => {
          const stagingDir = args[args.indexOf('--prefix') + 1]!;
          writeInstallation(stagingDir, '2.0.0', {
            declareNativeVersion: '2.0.0',
          });
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('close', 0));
          return child as ReturnType<typeof spawn>;
        },
      );

      const message = await stageManagedNpmUpdate(
        '2.0.0',
        bootstrap,
        path.join(root, 'updates'),
        spawnFn as unknown as typeof spawn,
      ).then(
        () => '',
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      expect(message).toMatch(
        /missing platform native package.*@qwen-code:registry=https:\/\/registry\.npmjs\.org.*replace-registry-host=never/,
      );
      // The option this file refuses to pass must not be recommended as a
      // persistent user setting without saying it applies to every package.
      expect(message).toContain('host-wide');
      expect(message).toContain('not just @qwen-code');
      expect(message).toContain('npm_config_replace_registry_host=never');
      expect(message).toContain('over persisting it in ~/.npmrc');
    },
  );

  it.skipIf(!currentNativePkg)(
    'rejects direct activation when a staged payload omits its declared native package',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      const update = prepareManagedNpmUpdate(
        '2.0.0',
        bootstrap,
        path.join(root, 'updates'),
      );
      writeInstallation(update.stagingDir, '2.0.0', {
        declareNativeVersion: '2.0.0',
      });

      await expect(
        activateManagedNpmUpdate(update, '2.0.0', bootstrap),
      ).rejects.toThrow(
        `missing platform native package ${currentNativePkg}@2.0.0`,
      );
      expect(fs.existsSync(path.join(update.launcherRoot, 'active.json'))).toBe(
        false,
      );
    },
  );

  it.skipIf(!currentNativePkg)(
    'adopts the missing native package when colliding with an existing same-version directory',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      const updateRoot = path.join(root, 'updates');
      const existing = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
      writeInstallation(existing.versionDir, '2.0.0', {
        declareNativeVersion: '2.0.0',
      });
      const existingCliPath = path.join(
        existing.versionDir,
        'node_modules',
        '@qwen-code',
        'qwen-code',
        'cli.js',
      );
      fs.writeFileSync(existingCliPath, '// live session chunk\n');

      const staged = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
      writeInstallation(staged.stagingDir, '2.0.0', {
        declareNativeVersion: '2.0.0',
        installNativeVersion: '2.0.0',
        withNativeBinaries: true,
      });

      await activateManagedNpmUpdate(staged, '2.0.0', bootstrap);

      expect(fs.existsSync(staged.stagingDir)).toBe(false);
      expect(fs.readFileSync(existingCliPath, 'utf8')).toBe(
        '// live session chunk\n',
      );
      const adoptedRoot = path.join(
        existing.versionDir,
        'node_modules',
        ...currentNativePkg!.split('/'),
      );
      expect(
        JSON.parse(
          fs.readFileSync(path.join(adoptedRoot, 'package.json'), 'utf8'),
        ),
      ).toMatchObject({ name: currentNativePkg, version: '2.0.0' });
      const vendorDir = `${process.arch}-${process.platform}`;
      expectExecBit(
        path.join(
          adoptedRoot,
          'vendor',
          'session-scan',
          vendorDir,
          'qwen-session-scan',
        ),
      );
    },
  );

  it.skipIf(!currentNativePkg)(
    'does not downgrade a higher active version whose payload lacks the native package',
    async () => {
      const root = makeTemporaryDirectory();
      const bootstrap = writeBaseInstallation(root);
      const updateRoot = path.join(root, 'updates');
      const newer = prepareManagedNpmUpdate('3.0.0', bootstrap, updateRoot);
      writeInstallation(newer.versionDir, '3.0.0', {
        declareNativeVersion: '3.0.0',
      });
      fs.writeFileSync(
        path.join(newer.launcherRoot, 'active.json'),
        JSON.stringify({
          version: '3.0.0',
          bootstrap: fs.realpathSync(bootstrap),
          baseVersion: newer.baseVersion,
          bootstrapCtimeMs: newer.bootstrapCtimeMs,
        }),
      );

      const older = prepareManagedNpmUpdate('2.0.0', bootstrap, updateRoot);
      writeInstallation(older.stagingDir, '2.0.0', {
        declareNativeVersion: '2.0.0',
        installNativeVersion: '2.0.0',
      });

      await activateManagedNpmUpdate(older, '2.0.0', bootstrap);

      expect(
        JSON.parse(
          fs.readFileSync(path.join(older.launcherRoot, 'active.json'), 'utf8'),
        ),
      ).toMatchObject({ version: '3.0.0' });
    },
  );
});

describe('global npm configuration', () => {
  it('resolves it with real npm when npm refuses to print the path', () => {
    // npm will not print a value that looks like a secret, and a UUID in the
    // global prefix is enough to trip its redaction.
    for (const key of Object.keys(process.env)) {
      if (/^npm_config_(globalconfig|prefix|userconfig)$/i.test(key)) {
        vi.stubEnv(key, undefined);
      }
    }
    const root = makeTemporaryDirectory();
    const prefix = path.join(root, 'node-123e4567-e89b-12d3-a456-426614174000');
    fs.mkdirSync(prefix);
    vi.stubEnv('NPM_CONFIG_PREFIX', prefix);
    // A developer's ~/.npmrc must not decide the global configuration here.
    vi.stubEnv('NPM_CONFIG_USERCONFIG', path.join(root, 'npmrc'));

    const update = prepareManagedNpmUpdate(
      '2.0.0',
      writeBaseInstallation(root),
      path.join(root, 'updates'),
    );

    expect(update.installArgs.slice(1, 3)).toEqual([
      '--globalconfig',
      path.resolve(prefix, 'etc', 'npmrc'),
    ]);
  }, 60_000);
});

async function createNpmTarball(
  root: string,
  files: ReadonlyArray<{ path: string; content: string }>,
): Promise<Buffer> {
  const pkgRoot = fs.mkdtempSync(path.join(root, 'tar-'));
  for (const file of files) {
    const dest = path.join(pkgRoot, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.content);
  }
  const tgzPath = path.join(pkgRoot, 'payload.tgz');
  await tar.create(
    { cwd: pkgRoot, file: tgzPath, gzip: true, portable: true },
    files.map((file) => file.path),
  );
  return fs.readFileSync(tgzPath);
}

function listenLoopback(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function scrubNpmEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (/^(npm_config_|http_proxy|https_proxy|all_proxy|no_proxy)/i.test(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  vi.stubEnv('NO_PROXY', '127.0.0.1,localhost');
}

interface RegistryFixture {
  bootstrap: string;
  updateRoot: string;
  version: string;
  nativePkg: string;
  nativeShort: string;
  mainManifest: Record<string, unknown>;
  nativeManifest: Record<string, unknown>;
  mainTgz: Buffer;
  nativeTgz: Buffer;
  depName: string;
  depManifest: Record<string, unknown>;
  depTgz: Buffer;
  depTarballPath: string;
  mainTarballPath: string;
  nativeTarballPath: string;
  packument: (
    manifest: Record<string, unknown>,
    tgz: Buffer,
    tarball: string,
  ) => string;
  useUserConfig: (lines: string[]) => void;
}

async function createRegistryFixture(
  nativePkg: string,
): Promise<RegistryFixture> {
  const root = makeTemporaryDirectory();
  const bootstrap = writeBaseInstallation(root);
  const version = '2.0.0';
  const nativeShort = nativePkg.split('/')[1]!;
  const depName = 'r8-plain-dep';
  const depManifest = { name: depName, version };
  const mainManifest = {
    name: '@qwen-code/qwen-code',
    version,
    dependencies: { [depName]: version },
    optionalDependencies: { [nativePkg]: version },
  };
  const nativeManifest = {
    name: nativePkg,
    version,
    os: [process.platform],
    cpu: [process.arch],
  };
  const mainTgz = await createNpmTarball(root, [
    { path: 'package/package.json', content: JSON.stringify(mainManifest) },
    { path: 'package/cli.js', content: '' },
    {
      path: 'package/cli-entry.js',
      content: `if (process.argv.includes('--version')) process.stdout.write('${version}\\n');\n`,
    },
  ]);
  const nativeTgz = await createNpmTarball(root, [
    { path: 'package/package.json', content: JSON.stringify(nativeManifest) },
  ]);
  const depTgz = await createNpmTarball(root, [
    { path: 'package/package.json', content: JSON.stringify(depManifest) },
  ]);
  return {
    bootstrap,
    updateRoot: path.join(root, 'updates'),
    version,
    nativePkg,
    nativeShort,
    mainManifest,
    nativeManifest,
    mainTgz,
    nativeTgz,
    depName,
    depManifest,
    depTgz,
    depTarballPath: `/${depName}/-/${depName}-${version}.tgz`,
    mainTarballPath: `/@qwen-code/qwen-code/-/qwen-code-${version}.tgz`,
    nativeTarballPath: `/@qwen-code/${nativeShort}/-/${nativeShort}-${version}.tgz`,
    packument: (manifest, tgz, tarball) =>
      JSON.stringify({
        name: manifest['name'],
        'dist-tags': { latest: version },
        versions: {
          [version]: {
            ...manifest,
            dist: {
              shasum: createHash('sha1').update(tgz).digest('hex'),
              integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}`,
              tarball,
            },
          },
        },
      }),
    useUserConfig: (lines) => {
      const userConfigPath = path.join(root, 'user-npmrc');
      fs.writeFileSync(
        userConfigPath,
        [...lines, 'update-notifier=false', ''].join('\n'),
      );
      vi.stubEnv('NPM_CONFIG_GLOBALCONFIG', path.join(root, 'global-npmrc'));
      vi.stubEnv('NPM_CONFIG_USERCONFIG', userConfigPath);
      vi.stubEnv('NPM_CONFIG_CACHE', path.join(root, 'npm-cache'));
    },
  };
}

async function closeServers(
  ...servers: Array<{ server: http.Server }>
): Promise<void> {
  await Promise.all(
    servers.map(
      (entry) =>
        new Promise<void>((resolve) => entry.server.close(() => resolve())),
    ),
  );
}

function serveRegistry(
  fixture: RegistryFixture,
  tarballBaseUrl: () => string,
  onTarball?: (path: string) => void,
): http.RequestListener {
  return (req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    if (url === '/@qwen-code/qwen-code') {
      res.setHeader('content-type', 'application/json');
      res.end(
        fixture.packument(
          fixture.mainManifest,
          fixture.mainTgz,
          `${tarballBaseUrl()}${fixture.mainTarballPath}`,
        ),
      );
      return;
    }
    if (url === `/@qwen-code/${fixture.nativeShort}`) {
      res.setHeader('content-type', 'application/json');
      res.end(
        fixture.packument(
          fixture.nativeManifest,
          fixture.nativeTgz,
          `${tarballBaseUrl()}${fixture.nativeTarballPath}`,
        ),
      );
      return;
    }
    if (url === `/${fixture.depName}`) {
      res.setHeader('content-type', 'application/json');
      res.end(
        fixture.packument(
          fixture.depManifest,
          fixture.depTgz,
          `${tarballBaseUrl()}${fixture.depTarballPath}`,
        ),
      );
      return;
    }
    if (url === fixture.depTarballPath) {
      onTarball?.(url);
      res.setHeader('content-type', 'application/octet-stream');
      res.end(fixture.depTgz);
      return;
    }
    if (url === fixture.mainTarballPath) {
      onTarball?.(url);
      res.setHeader('content-type', 'application/octet-stream');
      res.end(fixture.mainTgz);
      return;
    }
    if (url === fixture.nativeTarballPath) {
      onTarball?.(url);
      res.setHeader('content-type', 'application/octet-stream');
      res.end(fixture.nativeTgz);
      return;
    }
    res.statusCode = 404;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'not found' }));
  };
}

function expectNativeInstalled(
  fixture: RegistryFixture,
  update: { versionDir: string },
): void {
  const installed = JSON.parse(
    fs.readFileSync(
      path.join(
        update.versionDir,
        'node_modules',
        ...fixture.nativePkg.split('/'),
        'package.json',
      ),
      'utf8',
    ),
  ) as { name: string; version: string };
  expect(installed).toMatchObject({
    name: fixture.nativePkg,
    version: fixture.version,
  });
}

describe('scoped registry tarball routing with real npm', () => {
  const currentNativePkg = nativePlatformPackageName();

  it.skipIf(!currentNativePkg)(
    'keeps non-scoped dependencies on a pass-through mirror with a distinct scoped registry',
    async () => {
      scrubNpmEnv();
      const fixture = await createRegistryFixture(currentNativePkg!);
      const mirrorTarballs: string[] = [];
      const scopedRequests: string[] = [];
      let egressConnects = 0;
      const serveScoped = serveRegistry(
        fixture,
        () => 'https://registry.npmjs.org',
      );
      const scoped = await listenLoopback((req, res) => {
        scopedRequests.push(
          decodeURIComponent((req.url ?? '/').split('?')[0]!),
        );
        serveScoped(req, res);
      });
      const mirror = await listenLoopback(
        serveRegistry(
          fixture,
          () => 'https://registry.npmjs.org',
          (url) => mirrorTarballs.push(url),
        ),
      );
      const proxy = await listenLoopback((_req, res) => {
        res.statusCode = 403;
        res.end('egress denied');
      });
      proxy.server.on('connect', (_req, socket) => {
        egressConnects += 1;
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      });
      try {
        fixture.useUserConfig([
          `registry=${mirror.baseUrl}`,
          `@qwen-code:registry=${scoped.baseUrl}`,
        ]);
        vi.stubEnv('HTTPS_PROXY', proxy.baseUrl);
        vi.stubEnv('HTTP_PROXY', proxy.baseUrl);
        vi.stubEnv('NO_PROXY', '127.0.0.1,localhost');

        const update = await stageManagedNpmUpdate(
          fixture.version,
          fixture.bootstrap,
          fixture.updateRoot,
        );
        await activateManagedNpmUpdate(
          update,
          fixture.version,
          fixture.bootstrap,
        );
        // A host-wide `never` would send this non-@qwen-code tarball to the
        // advertised public host instead of the configured mirror.
        expect(mirrorTarballs).toContain(fixture.depTarballPath);
        expect(scopedRequests).toEqual(
          expect.arrayContaining([
            '/@qwen-code/qwen-code',
            `/@qwen-code/${fixture.nativeShort}`,
          ]),
        );
        expect(egressConnects).toBe(0);
        expectNativeInstalled(fixture, update);
      } finally {
        await closeServers(scoped, mirror, proxy);
      }
    },
    90_000,
  );

  it.skipIf(!currentNativePkg)(
    'completes a scoped recovery through the public tarball proxy only with the single-install override',
    async () => {
      scrubNpmEnv();
      let fixture = await createRegistryFixture(currentNativePkg!);
      let mirrorLag = true;
      let unsyncedNativeRequests = 0;
      const publicTarballHost = 'http://registry.npmjs.org';
      const serveScoped = (
        req: http.IncomingMessage,
        res: http.ServerResponse,
      ) => {
        const path = decodeURIComponent((req.url ?? '/').split('?')[0]!);
        if (mirrorLag && path === fixture.nativeTarballPath) {
          unsyncedNativeRequests += 1;
          res.statusCode = 404;
          res.end('native tarball has not synced');
          return;
        }
        serveRegistry(fixture, () => publicTarballHost)(req, res);
      };
      const origin = await listenLoopback(serveScoped);
      const mirror = await listenLoopback(serveScoped);
      const publicTarballs: string[] = [];
      const proxy = await listenLoopback((req, res) => {
        const url = new URL(req.url ?? '/', publicTarballHost);
        if (url.hostname !== 'registry.npmjs.org') {
          res.statusCode = 403;
          res.end('unexpected proxy destination');
          return;
        }
        const target = new URL(origin.baseUrl);
        const forwarded = http.request(
          {
            hostname: target.hostname,
            port: target.port,
            path: `${url.pathname}${url.search}`,
            method: req.method,
            headers: { ...req.headers, host: target.host },
          },
          (upstream) => {
            res.writeHead(upstream.statusCode ?? 502, upstream.headers);
            upstream.pipe(res);
          },
        );
        forwarded.once('error', (error) => {
          res.statusCode = 502;
          res.end(error.message);
        });
        if (
          url.pathname.startsWith('/@qwen-code/') ||
          url.pathname.startsWith(`/${fixture.depName}/`)
        ) {
          publicTarballs.push(url.pathname);
        }
        req.pipe(forwarded);
      });
      try {
        fixture.useUserConfig([
          `registry=${mirror.baseUrl}`,
          `@qwen-code:registry=${origin.baseUrl}`,
        ]);
        vi.stubEnv('HTTP_PROXY', proxy.baseUrl);
        vi.stubEnv('HTTPS_PROXY', proxy.baseUrl);
        vi.stubEnv('http_proxy', proxy.baseUrl);
        vi.stubEnv('https_proxy', proxy.baseUrl);
        vi.stubEnv('NO_PROXY', '127.0.0.1,localhost');
        vi.stubEnv('no_proxy', '127.0.0.1,localhost');

        await expect(
          stageManagedNpmUpdate(
            fixture.version,
            fixture.bootstrap,
            fixture.updateRoot,
          ),
        ).rejects.toThrow(
          /missing platform native package|could not be installed/,
        );
        expect(unsyncedNativeRequests).toBeGreaterThan(0);
        expect(publicTarballs).toEqual([]);

        mirrorLag = false;
        fixture = await createRegistryFixture(currentNativePkg!);
        fixture.useUserConfig([
          `registry=${mirror.baseUrl}`,
          `@qwen-code:registry=${origin.baseUrl}`,
        ]);
        vi.stubEnv('npm_config_replace_registry_host', 'never');
        const update = await stageManagedNpmUpdate(
          fixture.version,
          fixture.bootstrap,
          fixture.updateRoot,
        );
        await activateManagedNpmUpdate(
          update,
          fixture.version,
          fixture.bootstrap,
        );
        expect(publicTarballs).toEqual(
          expect.arrayContaining([
            fixture.mainTarballPath,
            fixture.nativeTarballPath,
            fixture.depTarballPath,
          ]),
        );
        expectNativeInstalled(fixture, update);
      } finally {
        await closeServers(origin, mirror, proxy);
      }
    },
    90_000,
  );

  it.skipIf(!currentNativePkg)(
    'keeps a real native packument 404 fail-closed with the actionable mirror guidance',
    async () => {
      scrubNpmEnv();
      const fixture = await createRegistryFixture(currentNativePkg!);
      const requests: string[] = [];
      const nativePackuments: string[] = [];
      let egressConnects = 0;
      const serveMirror = serveRegistry(fixture, () => mirror.baseUrl);
      const mirror = await listenLoopback((req, res) => {
        const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
        requests.push(url);
        if (url === `/@qwen-code/${fixture.nativeShort}`) {
          nativePackuments.push(url);
          res.statusCode = 404;
          res.end('native packument has not synced');
          return;
        }
        serveMirror(req, res);
      });
      const proxy = await listenLoopback((_req, res) => {
        res.statusCode = 403;
        res.end('egress denied');
      });
      proxy.server.on('connect', (_req, socket) => {
        egressConnects += 1;
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      });
      try {
        fixture.useUserConfig([`registry=${mirror.baseUrl}`]);
        vi.stubEnv('HTTPS_PROXY', proxy.baseUrl);
        vi.stubEnv('HTTP_PROXY', proxy.baseUrl);

        let message = '';
        try {
          await stageManagedNpmUpdate(
            fixture.version,
            fixture.bootstrap,
            fixture.updateRoot,
          );
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        expect(message).toMatch(
          /missing platform native package|could not be installed/,
        );
        expect(message).toContain(
          'your npm registry mirror may not have synced it yet',
        );
        expect(message).toContain(
          '@qwen-code:registry=https://registry.npmjs.org',
        );
        expect(message).toContain('host-wide');
        expect(message).toContain('not just @qwen-code');
        expect(message).toContain('npm_config_replace_registry_host=never');
        expect(message).toContain('over persisting it in ~/.npmrc');
        expect(nativePackuments.length).toBeGreaterThan(0);
        expect(requests).toContain('/@qwen-code/qwen-code');
        expect(requests).toContain(`/${fixture.depName}`);
        expect(requests).not.toContain(fixture.nativeTarballPath);
        expect(egressConnects).toBe(0);
        const readStagingDirs = () =>
          fs
            .readdirSync(fixture.updateRoot, { recursive: true })
            .filter((entry) =>
              entry
                .toString()
                .split(path.sep)
                .some((component) =>
                  component.startsWith(`.${fixture.version}-`),
                ),
            );
        expect(readStagingDirs()).toEqual([]);
        const [launcherId] = fs.readdirSync(fixture.updateRoot);
        if (!launcherId) {
          throw new Error('Expected a staged launcher root');
        }
        // Independent proof that the cleanup assertion can see a remaining
        // staging directory, not merely that the original prefix is empty.
        const remnant = path.join(
          fixture.updateRoot,
          launcherId,
          'versions',
          `.${fixture.version}-sentinel`,
        );
        fs.mkdirSync(remnant, { recursive: true });
        expect(readStagingDirs()).toContain(
          path.join(launcherId, 'versions', `.${fixture.version}-sentinel`),
        );
        fs.rmSync(remnant, { recursive: true, force: true });
        expect(readStagingDirs()).toEqual([]);
      } finally {
        await closeServers(mirror, proxy);
      }
    },
    90_000,
  );

  it.skipIf(!currentNativePkg)(
    'leaves a mirror-only install entirely on the mirror',
    async () => {
      scrubNpmEnv();
      const fixture = await createRegistryFixture(currentNativePkg!);
      const mirrorTarballs: string[] = [];
      const mirror = await listenLoopback(
        serveRegistry(
          fixture,
          () => mirror.baseUrl,
          (url) => mirrorTarballs.push(url),
        ),
      );
      try {
        fixture.useUserConfig([`registry=${mirror.baseUrl}`]);
        const update = await stageManagedNpmUpdate(
          fixture.version,
          fixture.bootstrap,
          fixture.updateRoot,
        );
        await activateManagedNpmUpdate(
          update,
          fixture.version,
          fixture.bootstrap,
        );
        expect(mirrorTarballs).toEqual(
          expect.arrayContaining([
            fixture.mainTarballPath,
            fixture.nativeTarballPath,
          ]),
        );
        expectNativeInstalled(fixture, update);
      } finally {
        await closeServers(mirror);
      }
    },
    60_000,
  );

  it.skipIf(!currentNativePkg)(
    'keeps a pass-through mirror install on the mirror under the default npmjs rewrite',
    async () => {
      scrubNpmEnv();
      const fixture = await createRegistryFixture(currentNativePkg!);
      const mirrorTarballs: string[] = [];
      // A pass-through proxy serves upstream packuments verbatim, so the
      // advertised tarball host stays registry.npmjs.org and only npm's
      // default rewrite keeps the download on the configured mirror.
      const mirror = await listenLoopback(
        serveRegistry(
          fixture,
          () => 'https://registry.npmjs.org',
          (url) => mirrorTarballs.push(url),
        ),
      );
      try {
        fixture.useUserConfig([`registry=${mirror.baseUrl}`]);
        const refusingProxy = await listenLoopback((_req, res) => {
          res.statusCode = 403;
          res.end('egress denied');
        });
        let egressConnects = 0;
        refusingProxy.server.on('connect', (_req, socket) => {
          egressConnects += 1;
          socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        });
        vi.stubEnv('HTTPS_PROXY', refusingProxy.baseUrl);
        vi.stubEnv('HTTP_PROXY', refusingProxy.baseUrl);
        vi.stubEnv('NO_PROXY', '127.0.0.1,localhost');
        let update:
          | Awaited<ReturnType<typeof stageManagedNpmUpdate>>
          | undefined;
        try {
          update = await stageManagedNpmUpdate(
            fixture.version,
            fixture.bootstrap,
            fixture.updateRoot,
          );
        } finally {
          await closeServers(refusingProxy);
        }
        await activateManagedNpmUpdate(
          update,
          fixture.version,
          fixture.bootstrap,
        );
        expect(egressConnects).toBe(0);
        expect(mirrorTarballs).toEqual(
          expect.arrayContaining([
            fixture.mainTarballPath,
            fixture.nativeTarballPath,
          ]),
        );
        expectNativeInstalled(fixture, update);
      } finally {
        await closeServers(mirror);
      }
    },
    60_000,
  );
});
