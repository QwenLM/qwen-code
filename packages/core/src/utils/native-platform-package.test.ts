/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

    // Semver range instead of exact pin
    writeJson(path.join(cliDir, 'package.json'), {
      name: '@qwen-code/qwen-code',
      version: '0.29.4',
      optionalDependencies: { '@qwen-code/native-linux-x64': '^0.29.4' },
    });
    expect(resolveNativePlatformPackageRoot(cliDir, 'linux', 'x64')).toBeNull();
  });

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
