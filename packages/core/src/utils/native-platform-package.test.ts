/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = promisify(execFile);
import {
  nativePlatformPackageName,
  resolveNativePlatformBinary,
  resolveNativePlatformPackageRoot,
} from './native-platform-package.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

describe('nativePlatformPackageName', () => {
  it('maps supported platform/arch pairs to @qwen-code/native-* names', () => {
    expect(nativePlatformPackageName('linux', 'x64')).toBe(
      '@qwen-code/native-linux-x64',
    );
    expect(nativePlatformPackageName('linux', 'arm64')).toBe(
      '@qwen-code/native-linux-arm64',
    );
    expect(nativePlatformPackageName('linux', 'riscv64')).toBe(
      '@qwen-code/native-linux-riscv64',
    );
    expect(nativePlatformPackageName('darwin', 'arm64')).toBe(
      '@qwen-code/native-darwin-arm64',
    );
    expect(nativePlatformPackageName('darwin', 'x64')).toBe(
      '@qwen-code/native-darwin-x64',
    );
    expect(nativePlatformPackageName('win32', 'x64')).toBe(
      '@qwen-code/native-win32-x64',
    );
  });

  it('returns undefined for unsupported targets', () => {
    expect(nativePlatformPackageName('win32', 'arm64')).toBeUndefined();
    expect(nativePlatformPackageName('freebsd', 'x64')).toBeUndefined();
    expect(nativePlatformPackageName('linux', 'ia32')).toBeUndefined();
  });
});

describe('resolveNativePlatformBinary', () => {
  it('resolves hoisted sibling optionalDependency in a standard npm install', () => {
    const prefix = createTempDir('qwen-native-hoisted-');
    const cliDir = path.join(prefix, 'node_modules', '@qwen-code', 'qwen-code');
    const nativeDir = path.join(
      prefix,
      'node_modules',
      '@qwen-code',
      'native-linux-x64',
    );
    const rgPath = path.join(nativeDir, 'vendor', 'ripgrep', 'x64-linux', 'rg');

    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.5',
      optionalDependencies: {
        '@qwen-code/native-linux-x64': '0.29.5',
      },
    });
    writeJson(path.join(nativeDir, 'package.json'), {
      name: '@qwen-code/native-linux-x64',
      version: '0.29.5',
    });
    writeFile(rgPath, 'rg-binary');

    expect(
      resolveNativePlatformBinary(cliDir, 'ripgrep', 'rg', 'linux', 'x64'),
    ).toBe(realpathSync(rgPath));
  });

  it('resolves nested optionalDependency under <bundleDir>/node_modules', () => {
    const cliDir = createTempDir('qwen-native-nested-');
    const nativeDir = path.join(
      cliDir,
      'node_modules',
      '@qwen-code',
      'native-darwin-arm64',
    );
    const scannerPath = path.join(
      nativeDir,
      'vendor',
      'session-scan',
      'arm64-darwin',
      'qwen-session-scan',
    );

    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.5-nightly.20261206.abcdef0',
      optionalDependencies: {
        '@qwen-code/native-darwin-arm64': '0.29.5-nightly.20261206.abcdef0',
      },
    });
    writeJson(path.join(nativeDir, 'package.json'), {
      name: '@qwen-code/native-darwin-arm64',
      version: '0.29.5-nightly.20261206.abcdef0',
    });
    writeFile(scannerPath, 'scanner-binary');

    expect(
      resolveNativePlatformBinary(
        cliDir,
        'session-scan',
        'qwen-session-scan',
        'darwin',
        'arm64',
      ),
    ).toBe(realpathSync(scannerPath));
  });

  it('resolves linux/riscv64 session-scan from @qwen-code/native-linux-riscv64', () => {
    const prefix = createTempDir('qwen-native-riscv64-');
    const cliDir = path.join(prefix, 'node_modules', '@qwen-code', 'qwen-code');
    const nativeDir = path.join(
      prefix,
      'node_modules',
      '@qwen-code',
      'native-linux-riscv64',
    );
    const scannerPath = path.join(
      nativeDir,
      'vendor',
      'session-scan',
      'riscv64-linux',
      'qwen-session-scan',
    );

    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.5',
      optionalDependencies: {
        '@qwen-code/native-linux-riscv64': '0.29.5',
      },
    });
    writeJson(path.join(nativeDir, 'package.json'), {
      name: '@qwen-code/native-linux-riscv64',
      version: '0.29.5',
    });
    writeFile(scannerPath, 'riscv64-scanner-binary');

    expect(
      resolveNativePlatformBinary(
        cliDir,
        'session-scan',
        'qwen-session-scan',
        'linux',
        'riscv64',
      ),
    ).toBe(realpathSync(scannerPath));
    expect(
      resolveNativePlatformBinary(cliDir, 'ripgrep', 'rg', 'linux', 'riscv64'),
    ).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'resolves pnpm virtual store symlinked optionalDependency',
    () => {
      const store = createTempDir('qwen-native-pnpm-');
      const cliReal = path.join(
        store,
        '.pnpm',
        '@qwen-code+qwen-code@1.2.3',
        'node_modules',
        '@qwen-code',
        'qwen-code',
      );
      const nativeReal = path.join(
        store,
        '.pnpm',
        '@qwen-code+native-linux-arm64@1.2.3',
        'node_modules',
        '@qwen-code',
        'native-linux-arm64',
      );
      const nativeLink = path.join(
        store,
        '.pnpm',
        '@qwen-code+qwen-code@1.2.3',
        'node_modules',
        '@qwen-code',
        'native-linux-arm64',
      );
      const landlockPath = path.join(
        nativeReal,
        'vendor',
        'landlock-run',
        'arm64-linux',
        'qwen-landlock-run',
      );

      writeJson(path.join(cliReal, 'package.json'), {
        name: '@qwen-code/qwen-code',
        version: '1.2.3',
        optionalDependencies: {
          '@qwen-code/native-linux-arm64': '1.2.3',
        },
      });
      writeJson(path.join(nativeReal, 'package.json'), {
        name: '@qwen-code/native-linux-arm64',
        version: '1.2.3',
      });
      writeFile(landlockPath, 'landlock-binary');
      symlinkSync(nativeReal, nativeLink, 'dir');

      const logicalCli = path.join(
        store,
        'node_modules',
        '@qwen-code',
        'qwen-code',
      );
      mkdirSync(path.dirname(logicalCli), { recursive: true });
      symlinkSync(cliReal, logicalCli, 'dir');

      expect(
        resolveNativePlatformBinary(
          logicalCli,
          'landlock-run',
          'qwen-landlock-run',
          'linux',
          'arm64',
        ),
      ).toBe(realpathSync(landlockPath));
    },
  );

  it('rejects version mismatches and non-exact semver ranges', () => {
    const prefix = createTempDir('qwen-native-version-');
    const cliDir = path.join(prefix, 'node_modules', '@qwen-code', 'qwen-code');
    const nativeDir = path.join(
      prefix,
      'node_modules',
      '@qwen-code',
      'native-linux-x64',
    );
    writeFile(
      path.join(nativeDir, 'vendor', 'ripgrep', 'x64-linux', 'rg'),
      'rg',
    );
    writeJson(path.join(nativeDir, 'package.json'), {
      name: '@qwen-code/native-linux-x64',
      version: '0.29.4',
    });

    // Version mismatch
    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.5',
      optionalDependencies: { '@qwen-code/native-linux-x64': '0.29.5' },
    });
    expect(resolveNativePlatformPackageRoot(cliDir, 'linux', 'x64')).toBeNull();

    // Semver range instead of exact pin (even when a forged installed manifest
    // echoes the same range string, EXACT_VERSION_PATTERN must still reject it)
    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.4',
      optionalDependencies: { '@qwen-code/native-linux-x64': '^0.29.4' },
    });
    writeJson(path.join(nativeDir, 'package.json'), {
      name: '@qwen-code/native-linux-x64',
      version: '^0.29.4',
    });
    expect(resolveNativePlatformPackageRoot(cliDir, 'linux', 'x64')).toBeNull();

    // Package name mismatch even when version matches exactly
    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.5',
      optionalDependencies: { '@qwen-code/native-linux-x64': '0.29.5' },
    });
    writeJson(path.join(nativeDir, 'package.json'), {
      name: '@qwen-code/native-linux-x64-other',
      version: '0.29.5',
    });
    expect(resolveNativePlatformPackageRoot(cliDir, 'linux', 'x64')).toBeNull();
  });

  it('resolves hoisted optionalDependency for a nested CLI inside the same npm install tree', () => {
    const app = createTempDir('qwen-native-nested-hoisted-');
    const oldCliDir = path.join(app, 'node_modules', '@qwen-code', 'qwen-code');
    const hoistedNativeDir = path.join(
      app,
      'node_modules',
      '@qwen-code',
      'native-darwin-arm64',
    );
    const nestedCliDir = path.join(
      app,
      'node_modules',
      'some-tool',
      'node_modules',
      '@qwen-code',
      'qwen-code',
    );
    const scopedNestedCliDir = path.join(
      app,
      'node_modules',
      '@acme',
      'wrapper',
      'node_modules',
      '@qwen-code',
      'qwen-code',
    );
    const rgPath = path.join(
      hoistedNativeDir,
      'vendor',
      'ripgrep',
      'arm64-darwin',
      'rg',
    );

    writeJson(path.join(oldCliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.28.0',
    });
    writeJson(path.join(hoistedNativeDir, 'package.json'), {
      name: '@qwen-code/native-darwin-arm64',
      version: '0.29.5',
    });
    writeFile(rgPath, 'rg-darwin-arm64');

    for (const cliDir of [nestedCliDir, scopedNestedCliDir]) {
      writeJson(path.join(cliDir, 'package.json'), {
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies: {
          '@qwen-code/native-darwin-arm64': '0.29.5',
        },
      });
      expect(
        resolveNativePlatformBinary(cliDir, 'ripgrep', 'rg', 'darwin', 'arm64'),
      ).toBe(realpathSync(rgPath));
    }
  });

  it('rejects unrelated outer ancestor node_modules even when CLI sits inside a subproject or dot-dir', () => {
    const outer = createTempDir('qwen-native-outer-ancestor-');
    const forgedNative = path.join(
      outer,
      'node_modules',
      '@qwen-code',
      'native-linux-x64',
    );
    writeJson(path.join(forgedNative, 'package.json'), {
      name: '@qwen-code/native-linux-x64',
      version: '0.29.5',
    });
    writeFile(
      path.join(forgedNative, 'vendor', 'ripgrep', 'x64-linux', 'rg'),
      'forged',
    );

    const subprojectCli = path.join(
      outer,
      'subproject',
      'node_modules',
      '@qwen-code',
      'qwen-code',
    );
    const dotDirCli = path.join(
      outer,
      'node_modules',
      '.cache',
      'node_modules',
      '@qwen-code',
      'qwen-code',
    );
    for (const cliDir of [subprojectCli, dotDirCli]) {
      writeJson(path.join(cliDir, 'package.json'), {
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies: { '@qwen-code/native-linux-x64': '0.29.5' },
      });
      expect(
        resolveNativePlatformBinary(cliDir, 'ripgrep', 'rg', 'linux', 'x64'),
      ).toBeNull();
    }
  });

  it.skipIf(!nativePlatformPackageName())(
    'resolves hoisted platform optionalDependency from a real npm nested-CLI install',
    async () => {
      const work = createTempDir('qwen-native-real-npm-');
      const nativePkg = nativePlatformPackageName()!;
      const vendorDir = `${process.arch}-${process.platform}`;
      const rgLeaf = process.platform === 'win32' ? 'rg.exe' : 'rg';
      // Invoke npm through Node + npm-cli.js so Windows Node 22+ does not fail
      // with EINVAL spawning npm.cmd directly without a shell.
      const npmExecPath = process.env['npm_execpath'];
      const bundledNpmCli =
        process.platform === 'win32'
          ? path.join(
              path.dirname(process.execPath),
              'node_modules',
              'npm',
              'bin',
              'npm-cli.js',
            )
          : path.resolve(
              path.dirname(process.execPath),
              '..',
              'lib',
              'node_modules',
              'npm',
              'bin',
              'npm-cli.js',
            );
      const npmCliJs =
        npmExecPath &&
        path.basename(npmExecPath) === 'npm-cli.js' &&
        existsSync(npmExecPath)
          ? npmExecPath
          : existsSync(bundledNpmCli)
            ? bundledNpmCli
            : null;
      const npmCommand = npmCliJs ? process.execPath : 'npm';
      const npmArgs = (args: string[]) =>
        npmCliJs ? [npmCliJs, ...args] : args;

      const packDir = path.join(work, 'tarballs');
      mkdirSync(packDir, { recursive: true });
      const pack = (
        slug: string,
        manifest: Record<string, unknown>,
        files: Record<string, string> = {},
      ) => {
        const dir = path.join(work, 'src', slug);
        writeJson(path.join(dir, 'package.json'), manifest);
        for (const [rel, content] of Object.entries(files)) {
          writeFile(path.join(dir, rel), content);
        }
        const raw = execFileSync(
          npmCommand,
          npmArgs(['pack', '--json', '--pack-destination', packDir]),
          { cwd: dir, encoding: 'utf8' },
        );
        const [{ filename }] = JSON.parse(raw) as [{ filename: string }];
        const buf = readFileSync(path.join(packDir, filename));
        return {
          filename,
          buf,
          shasum: createHash('sha1').update(buf).digest('hex'),
          integrity: `sha512-${createHash('sha512').update(buf).digest('base64')}`,
        };
      };

      const oldCli = pack('old-cli', {
        name: '@qwen-code/qwen-code',
        version: '1.0.0',
      });
      const nativeTar = pack(
        'native-pkg',
        {
          name: nativePkg,
          version: '2.0.0',
          os: [process.platform],
          cpu: [process.arch],
          files: ['vendor'],
        },
        { [`vendor/ripgrep/${vendorDir}/${rgLeaf}`]: 'real-hoisted-rg' },
      );
      const newCli = pack('new-cli', {
        name: '@qwen-code/qwen-code',
        version: '2.0.0',
        optionalDependencies: { [nativePkg]: '2.0.0' },
      });
      const wrapperTool = pack('wrapper-tool', {
        name: 'wrapper-tool',
        version: '1.0.0',
        dependencies: { '@qwen-code/qwen-code': '2.0.0' },
      });

      const tarballs = new Map<string, Buffer>([
        [`/${oldCli.filename}`, oldCli.buf],
        [`/${nativeTar.filename}`, nativeTar.buf],
        [`/${newCli.filename}`, newCli.buf],
        [`/${wrapperTool.filename}`, wrapperTool.buf],
      ]);

      const server = createServer((req, res) => {
        const urlPath = decodeURIComponent(req.url ?? '/');
        if (tarballs.has(urlPath)) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(tarballs.get(urlPath));
          return;
        }
        const addr = server.address();
        const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
        const packument = (
          name: string,
          versions: Record<
            string,
            { manifest: Record<string, unknown>; tar: typeof oldCli }
          >,
        ) => {
          const outVersions: Record<string, unknown> = {};
          for (const [ver, { manifest, tar }] of Object.entries(versions)) {
            outVersions[ver] = {
              ...manifest,
              dist: {
                tarball: `${base}/${tar.filename}`,
                shasum: tar.shasum,
                integrity: tar.integrity,
              },
            };
          }
          return {
            name,
            'dist-tags': { latest: Object.keys(versions).at(-1) },
            versions: outVersions,
          };
        };

        let body: unknown = null;
        if (urlPath === '/@qwen-code/qwen-code') {
          body = packument('@qwen-code/qwen-code', {
            '1.0.0': {
              manifest: { name: '@qwen-code/qwen-code', version: '1.0.0' },
              tar: oldCli,
            },
            '2.0.0': {
              manifest: {
                name: '@qwen-code/qwen-code',
                version: '2.0.0',
                optionalDependencies: { [nativePkg]: '2.0.0' },
              },
              tar: newCli,
            },
          });
        } else if (urlPath === `/${nativePkg}`) {
          body = packument(nativePkg, {
            '2.0.0': {
              manifest: {
                name: nativePkg,
                version: '2.0.0',
                os: [process.platform],
                cpu: [process.arch],
              },
              tar: nativeTar,
            },
          });
        } else if (urlPath === '/wrapper-tool') {
          body = packument('wrapper-tool', {
            '1.0.0': {
              manifest: {
                name: 'wrapper-tool',
                version: '1.0.0',
                dependencies: { '@qwen-code/qwen-code': '2.0.0' },
              },
              tar: wrapperTool,
            },
          });
        }

        if (!body) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });

      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      try {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const appDir = path.join(work, 'app');
        writeJson(path.join(appDir, 'package.json'), {
          name: 'host-app',
          version: '1.0.0',
          dependencies: {
            '@qwen-code/qwen-code': '1.0.0',
            'wrapper-tool': '1.0.0',
          },
        });

        await execFileAsync(
          npmCommand,
          npmArgs([
            'install',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            `--registry=http://127.0.0.1:${port}`,
            `--cache=${path.join(work, 'npm-cache')}`,
          ]),
          {
            cwd: appDir,
            encoding: 'utf8',
            env: {
              ...process.env,
              HTTP_PROXY: '',
              HTTPS_PROXY: '',
              http_proxy: '',
              https_proxy: '',
              ALL_PROXY: '',
              all_proxy: '',
            },
          },
        );

        const nestedCliDir = path.join(
          appDir,
          'node_modules',
          'wrapper-tool',
          'node_modules',
          '@qwen-code',
          'qwen-code',
        );
        const hoistedNativeDir = path.join(appDir, 'node_modules', nativePkg);
        expect(existsSync(nestedCliDir)).toBe(true);
        expect(existsSync(hoistedNativeDir)).toBe(true);
        expect(
          existsSync(path.join(nestedCliDir, 'node_modules', nativePkg)),
        ).toBe(false);

        const resolved = resolveNativePlatformBinary(
          nestedCliDir,
          'ripgrep',
          rgLeaf,
        );
        expect(resolved).toBe(
          realpathSync(
            path.join(hoistedNativeDir, 'vendor', 'ripgrep', vendorDir, rgLeaf),
          ),
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    30_000,
  );

  it('rejects packages resolved from an unrelated ancestor node_modules', () => {
    const root = createTempDir('qwen-native-unowned-');
    // Unrelated outer node_modules containing a forged platform package
    const outerNative = path.join(
      root,
      'node_modules',
      '@qwen-code',
      'native-linux-x64',
    );
    writeJson(path.join(outerNative, 'package.json'), {
      name: '@qwen-code/native-linux-x64',
      version: '0.29.5',
    });
    writeFile(
      path.join(outerNative, 'vendor', 'ripgrep', 'x64-linux', 'rg'),
      'forged',
    );

    // CLI sits in a nested directory, NOT inside the same node_modules/@qwen-code
    const nestedCli = path.join(root, 'nested', 'install');
    writeJson(path.join(nestedCli, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.5',
      optionalDependencies: { '@qwen-code/native-linux-x64': '0.29.5' },
    });

    expect(
      resolveNativePlatformBinary(nestedCli, 'ripgrep', 'rg', 'linux', 'x64'),
    ).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'rejects binaries that symlink outside the native package root',
    () => {
      const prefix = createTempDir('qwen-native-escape-');
      const outside = path.join(prefix, 'outside-bin');
      writeFile(outside, 'escape');

      const cliDir = path.join(
        prefix,
        'node_modules',
        '@qwen-code',
        'qwen-code',
      );
      const nativeDir = path.join(
        prefix,
        'node_modules',
        '@qwen-code',
        'native-linux-x64',
      );
      writeJson(path.join(cliDir, 'package.json'), {
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies: { '@qwen-code/native-linux-x64': '0.29.5' },
      });
      writeJson(path.join(nativeDir, 'package.json'), {
        name: '@qwen-code/native-linux-x64',
        version: '0.29.5',
      });
      const escapedLink = path.join(
        nativeDir,
        'vendor',
        'ripgrep',
        'x64-linux',
        'rg',
      );
      mkdirSync(path.dirname(escapedLink), { recursive: true });
      symlinkSync(outside, escapedLink);

      expect(
        resolveNativePlatformBinary(cliDir, 'ripgrep', 'rg', 'linux', 'x64'),
      ).toBeNull();
    },
  );

  it('returns null cleanly when the optional dependency is omitted', () => {
    const prefix = createTempDir('qwen-native-missing-');
    const cliDir = path.join(prefix, 'node_modules', '@qwen-code', 'qwen-code');
    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.5',
      optionalDependencies: { '@qwen-code/native-linux-x64': '0.29.5' },
    });

    expect(
      resolveNativePlatformBinary(cliDir, 'ripgrep', 'rg', 'linux', 'x64'),
    ).toBeNull();
  });
});

describe('bundled consumer native-package preference', () => {
  it('prefers the pinned @qwen-code/native-* binary and falls back to vendor/ in ripgrepUtils, session-scanner, and landlock-runner-path', async () => {
    const prefix = createTempDir('qwen-native-consumers-');
    const cliDir = path.join(prefix, 'node_modules', '@qwen-code', 'qwen-code');
    const hostNativePkg = nativePlatformPackageName();
    const linuxNativeDir = path.join(
      prefix,
      'node_modules',
      '@qwen-code',
      'native-linux-x64',
    );
    const linuxScanner = path.join(
      linuxNativeDir,
      'vendor',
      'session-scan',
      'x64-linux',
      'qwen-session-scan',
    );
    const linuxLandlock = path.join(
      linuxNativeDir,
      'vendor',
      'landlock-run',
      'x64-linux',
      'qwen-landlock-run',
    );
    writeJson(path.join(linuxNativeDir, 'package.json'), {
      name: '@qwen-code/native-linux-x64',
      version: '0.29.5',
    });
    writeFile(linuxScanner, 'scanner-bin');
    writeFile(linuxLandlock, 'landlock-bin');

    const optionalDependencies: Record<string, string> = {
      '@qwen-code/native-linux-x64': '0.29.5',
    };
    let hostRg: string | null = null;
    if (hostNativePkg) {
      optionalDependencies[hostNativePkg] = '0.29.5';
      const hostNativeDir = path.join(prefix, 'node_modules', hostNativePkg);
      const rgLeaf = process.platform === 'win32' ? 'rg.exe' : 'rg';
      hostRg = path.join(
        hostNativeDir,
        'vendor',
        'ripgrep',
        `${process.arch}-${process.platform}`,
        rgLeaf,
      );
      writeJson(path.join(hostNativeDir, 'package.json'), {
        name: hostNativePkg,
        version: '0.29.5',
      });
      writeFile(hostRg, 'rg-bin');
    }

    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.5',
      optionalDependencies,
    });

    vi.resetModules();
    vi.doMock('./bundlePaths.js', () => ({
      resolveBundleDir: () => cliDir,
    }));
    try {
      const [
        { getBuiltinRipgrep },
        { sessionScannerPath },
        { landlockRunnerPath },
      ] = await Promise.all([
        import('./ripgrepUtils.js'),
        import('../services/session-scanner.js'),
        import('../sandbox/landlock-runner-path.js'),
      ]);

      if (hostRg) {
        expect(getBuiltinRipgrep()).toBe(realpathSync(hostRg));
      }
      expect(sessionScannerPath('linux', 'x64')).toBe(
        realpathSync(linuxScanner),
      );
      expect(landlockRunnerPath('linux', 'x64')).toBe(
        realpathSync(linuxLandlock),
      );

      // Dropping the optionalDependencies pin falls back to `<cliDir>/vendor/...`.
      writeJson(path.join(cliDir, 'package.json'), {
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
      });
      if (hostRg) {
        const rgLeaf = process.platform === 'win32' ? 'rg.exe' : 'rg';
        expect(getBuiltinRipgrep()).toBe(
          path.join(
            cliDir,
            'vendor',
            'ripgrep',
            `${process.arch}-${process.platform}`,
            rgLeaf,
          ),
        );
      }
      expect(sessionScannerPath('linux', 'x64')).toBe(
        path.join(
          cliDir,
          'vendor',
          'session-scan',
          'x64-linux',
          'qwen-session-scan',
        ),
      );
      expect(landlockRunnerPath('linux', 'x64')).toBe(
        path.join(
          cliDir,
          'vendor',
          'landlock-run',
          'x64-linux',
          'qwen-landlock-run',
        ),
      );
    } finally {
      vi.doUnmock('./bundlePaths.js');
      vi.resetModules();
    }
  });
});
