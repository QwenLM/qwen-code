/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { checkReleaseTarballExecBits } from '../check-release-tarball-exec-bits.mjs';
import {
  applyRequiredTools,
  applySignedMacosHelpers,
  listMacosNativeHelperPaths,
  loadReleaseRequiredTools,
  parseRequiredToolsJson,
  verifyStandaloneDarwinArchives,
  writeHelperChecksums,
} from '../macos-native-helpers.mjs';
import { NATIVE_PLATFORM_SPECS } from '../release-packages.mjs';

const macosHelperScript = fileURLToPath(
  new URL('../macos-native-helpers.mjs', import.meta.url),
);
const execBitsScript = fileURLToPath(
  new URL('../check-release-tarball-exec-bits.mjs', import.meta.url),
);

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

const DARWIN_HELPERS = [
  'ripgrep/arm64-darwin/rg',
  'ripgrep/x64-darwin/rg',
  'session-scan/arm64-darwin/qwen-session-scan',
  'session-scan/x64-darwin/qwen-session-scan',
];

const OLD_DARWIN_HELPERS = [
  'ripgrep/arm64-darwin/rg',
  'ripgrep/x64-darwin/rg',
  'session-scan/arm64-darwin/qwen-session-scan',
];

// A release checkout from before Intel Mac / Windows shipped session-scan:
// its own matrix declares ripgrep only on those two targets.
const OLD_RELEASE_MATRIX_SOURCE = `export const NATIVE_PLATFORM_SPECS = [
  { id: 'linux-x64', packageName: '@qwen-code/native-linux-x64', os: 'linux', cpu: 'x64', vendorDir: 'x64-linux', requiredTools: ['ripgrep', 'session-scan', 'landlock-run'] },
  { id: 'linux-arm64', packageName: '@qwen-code/native-linux-arm64', os: 'linux', cpu: 'arm64', vendorDir: 'arm64-linux', requiredTools: ['ripgrep', 'session-scan', 'landlock-run'] },
  { id: 'darwin-arm64', packageName: '@qwen-code/native-darwin-arm64', os: 'darwin', cpu: 'arm64', vendorDir: 'arm64-darwin', requiredTools: ['ripgrep', 'session-scan'] },
  { id: 'darwin-x64', packageName: '@qwen-code/native-darwin-x64', os: 'darwin', cpu: 'x64', vendorDir: 'x64-darwin', requiredTools: ['ripgrep'] },
  { id: 'win32-x64', packageName: '@qwen-code/native-win32-x64', os: 'win32', cpu: 'x64', vendorDir: 'x64-win32', requiredTools: ['ripgrep'] },
];
`;

function seedOldReleaseRoot() {
  const root = makeTempDir('old-release-root-');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(
    join(root, 'scripts', 'release-packages.mjs'),
    OLD_RELEASE_MATRIX_SOURCE,
  );
  return root;
}

function seedHelpers(dir, helpers, prefix) {
  for (const rel of helpers) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, `${prefix}:${rel}\n`);
  }
}

function seedSignedDir(tag = 'signed') {
  const signedDir = makeTempDir('macos-signed-');
  for (const rel of DARWIN_HELPERS) {
    const full = join(signedDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, `${tag}:${rel}\n`);
  }
  writeHelperChecksums(signedDir);
  return signedDir;
}

describe('macos-native-helpers', () => {
  it('writes SHA256SUMS, applies verified signed helpers with 0755, and rejects tampering', () => {
    const signedDir = seedSignedDir();
    const vendorDir = makeTempDir('macos-vendor-');
    for (const rel of DARWIN_HELPERS) {
      const full = join(vendorDir, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, `unsigned:${rel}\n`);
    }

    const applied = applySignedMacosHelpers({ signedDir, vendorDir });
    expect(applied).toEqual(DARWIN_HELPERS);
    for (const rel of DARWIN_HELPERS) {
      const dest = join(vendorDir, rel);
      expect(readFileSync(dest, 'utf8')).toBe(`signed:${rel}\n`);
      if (process.platform !== 'win32') {
        expect(statSync(dest).mode & 0o111).toBe(0o111);
      }
    }

    writeFileSync(join(signedDir, DARWIN_HELPERS[0]), 'tampered\n');
    expect(() => applySignedMacosHelpers({ signedDir, vendorDir })).toThrow(
      /sha256 mismatch/,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'verifies signed helpers inside standalone darwin archives and rejects unsigned or missing-arch archives',
    () => {
      const signedDir = seedSignedDir();
      const root = makeTempDir('standalone-sums-');
      const stageDir = join(root, 'stage');
      const outDir = join(root, 'out');
      mkdirSync(outDir, { recursive: true });

      const packArchive = (archiveName, entries) => {
        const base = archiveName.replace(/\.tar\.gz$/, '');
        const pkgRoot = join(stageDir, base);
        rmSync(pkgRoot, { recursive: true, force: true });
        for (const [rel, content] of entries) {
          const full = join(pkgRoot, rel);
          mkdirSync(join(full, '..'), { recursive: true });
          writeFileSync(full, content);
          chmodSync(full, 0o755);
        }
        const res = spawnSync(
          'tar',
          ['-czf', join(outDir, archiveName), '-C', stageDir, base],
          { encoding: 'utf8' },
        );
        expect(res.status, res.stderr).toBe(0);
      };

      packArchive('qwen-code-0.29.9-darwin-arm64.tar.gz', [
        [
          'lib/vendor/ripgrep/arm64-darwin/rg',
          'signed:ripgrep/arm64-darwin/rg\n',
        ],
        [
          'lib/vendor/session-scan/arm64-darwin/qwen-session-scan',
          'signed:session-scan/arm64-darwin/qwen-session-scan\n',
        ],
      ]);

      // Missing darwin-x64 archive must fail rather than silently skipping x64.
      expect(() =>
        verifyStandaloneDarwinArchives({ standaloneDir: outDir, signedDir }),
      ).toThrow(/missing standalone archive for darwin-x64/);

      packArchive('qwen-code-0.29.9-darwin-x64.tar.gz', [
        ['lib/vendor/ripgrep/x64-darwin/rg', 'signed:ripgrep/x64-darwin/rg\n'],
        [
          'lib/vendor/session-scan/x64-darwin/qwen-session-scan',
          'signed:session-scan/x64-darwin/qwen-session-scan\n',
        ],
      ]);
      expect(
        verifyStandaloneDarwinArchives({ standaloneDir: outDir, signedDir }),
      ).toHaveLength(4);

      // Swapping in unsigned bytes must fail.
      packArchive('qwen-code-0.29.9-darwin-x64.tar.gz', [
        ['lib/vendor/ripgrep/x64-darwin/rg', 'unsigned\n'],
      ]);
      expect(() =>
        verifyStandaloneDarwinArchives({ standaloneDir: outDir, signedDir }),
      ).toThrow(/sha256 mismatch/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'enforces signed macOS checksums in checkReleaseTarballExecBits when enabled',
    () => {
      const signedDir = seedSignedDir();
      const root = makeTempDir('tarball-sums-');
      const distDir = join(root, 'dist');
      const nativeDir = join(root, 'dist-native');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(
        join(distDir, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '1.0.0',
          optionalDependencies: {
            '@qwen-code/native-linux-x64': '1.0.0',
            '@qwen-code/native-linux-arm64': '1.0.0',
            '@qwen-code/native-darwin-arm64': '1.0.0',
            '@qwen-code/native-darwin-x64': '1.0.0',
            '@qwen-code/native-win32-x64': '1.0.0',
          },
        }),
      );

      const writeNativePkg = (id, name, os, cpu, files) => {
        const dir = join(nativeDir, id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'package.json'),
          JSON.stringify({ name, version: '1.0.0', os: [os], cpu: [cpu] }),
        );
        for (const [rel, content, mode] of files) {
          const full = join(dir, rel);
          mkdirSync(join(full, '..'), { recursive: true });
          writeFileSync(full, content);
          if (mode !== undefined) chmodSync(full, mode);
        }
      };

      writeNativePkg(
        'linux-x64',
        '@qwen-code/native-linux-x64',
        'linux',
        'x64',
        [
          ['vendor/ripgrep/x64-linux/rg', '#!/bin/sh\n', 0o755],
          [
            'vendor/session-scan/x64-linux/qwen-session-scan',
            '#!/bin/sh\n',
            0o755,
          ],
          [
            'vendor/landlock-run/x64-linux/qwen-landlock-run',
            '#!/bin/sh\n',
            0o755,
          ],
        ],
      );
      writeNativePkg(
        'linux-arm64',
        '@qwen-code/native-linux-arm64',
        'linux',
        'arm64',
        [
          ['vendor/ripgrep/arm64-linux/rg', '#!/bin/sh\n', 0o755],
          [
            'vendor/session-scan/arm64-linux/qwen-session-scan',
            '#!/bin/sh\n',
            0o755,
          ],
          [
            'vendor/landlock-run/arm64-linux/qwen-landlock-run',
            '#!/bin/sh\n',
            0o755,
          ],
        ],
      );
      writeNativePkg(
        'win32-x64',
        '@qwen-code/native-win32-x64',
        'win32',
        'x64',
        [
          ['vendor/ripgrep/x64-win32/rg.exe', 'MZ', 0o644],
          ['vendor/session-scan/x64-win32/qwen-session-scan.exe', 'MZ', 0o644],
        ],
      );
      writeNativePkg(
        'darwin-arm64',
        '@qwen-code/native-darwin-arm64',
        'darwin',
        'arm64',
        [
          [
            'vendor/ripgrep/arm64-darwin/rg',
            'signed:ripgrep/arm64-darwin/rg\n',
            0o755,
          ],
          [
            'vendor/session-scan/arm64-darwin/qwen-session-scan',
            'signed:session-scan/arm64-darwin/qwen-session-scan\n',
            0o755,
          ],
        ],
      );
      writeNativePkg(
        'darwin-x64',
        '@qwen-code/native-darwin-x64',
        'darwin',
        'x64',
        [
          [
            'vendor/ripgrep/x64-darwin/rg',
            'signed:ripgrep/x64-darwin/rg\n',
            0o755,
          ],
          [
            'vendor/session-scan/x64-darwin/qwen-session-scan',
            'signed:session-scan/x64-darwin/qwen-session-scan\n',
            0o755,
          ],
        ],
      );

      expect(() =>
        checkReleaseTarballExecBits(distDir, {
          requireMacosSigning: true,
          macosHelpersDir: signedDir,
        }),
      ).not.toThrow();

      // Missing helpers dir fails closed when signing is required.
      expect(() =>
        checkReleaseTarballExecBits(distDir, {
          requireMacosSigning: true,
          macosHelpersDir: '',
        }),
      ).toThrow(/QWEN_MACOS_HELPERS_DIR is required/);

      // Unsigned helper bytes fail when signing is required, pass when disabled.
      const scanPath = join(
        nativeDir,
        'darwin-arm64',
        'vendor/session-scan/arm64-darwin/qwen-session-scan',
      );
      writeFileSync(scanPath, 'unsigned\n');
      chmodSync(scanPath, 0o755);
      expect(() =>
        checkReleaseTarballExecBits(distDir, {
          requireMacosSigning: true,
          macosHelpersDir: signedDir,
        }),
      ).toThrow(/sha256 mismatch/);
      expect(() =>
        checkReleaseTarballExecBits(distDir, { requireMacosSigning: false }),
      ).not.toThrow();
    },
  );

  it('signs an older release checkout against its own tool declaration', async () => {
    const oldRoot = seedOldReleaseRoot();
    const oldVendor = makeTempDir('old-vendor-');
    const signedDir = makeTempDir('old-signed-');
    seedHelpers(oldVendor, OLD_DARWIN_HELPERS, 'unsigned');
    seedHelpers(signedDir, OLD_DARWIN_HELPERS, 'signed');

    // Without the release root a newer script still demands the new helper.
    expect(() => listMacosNativeHelperPaths(oldVendor)).toThrow(
      /session-scan\/x64-darwin\/qwen-session-scan/,
    );

    const listed = spawnSync(
      process.execPath,
      [
        macosHelperScript,
        'list',
        '--vendor-dir',
        oldVendor,
        '--release-root',
        oldRoot,
      ],
      { encoding: 'utf8' },
    );
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout.trim().split('\n')).toEqual(OLD_DARWIN_HELPERS);

    const listedViaEnv = spawnSync(
      process.execPath,
      [macosHelperScript, 'list', '--vendor-dir', oldVendor],
      { encoding: 'utf8', env: { ...process.env, QWEN_RELEASE_ROOT: oldRoot } },
    );
    expect(listedViaEnv.status, listedViaEnv.stderr).toBe(0);
    expect(listedViaEnv.stdout.trim().split('\n')).toEqual(OLD_DARWIN_HELPERS);

    const sums = spawnSync(
      process.execPath,
      [
        macosHelperScript,
        'write-sums',
        '--signed-dir',
        signedDir,
        '--release-root',
        oldRoot,
      ],
      { encoding: 'utf8' },
    );
    expect(sums.status, sums.stderr).toBe(0);
    const sumsBody = readFileSync(join(signedDir, 'SHA256SUMS'), 'utf8');
    expect(sumsBody).toContain('session-scan/arm64-darwin/qwen-session-scan');
    expect(sumsBody).not.toContain('x64-darwin/qwen-session-scan');

    const applied = spawnSync(
      process.execPath,
      [
        macosHelperScript,
        'apply',
        '--signed-dir',
        signedDir,
        '--vendor-dir',
        oldVendor,
        '--release-root',
        oldRoot,
      ],
      { encoding: 'utf8' },
    );
    expect(applied.status, applied.stderr).toBe(0);
    expect(readFileSync(join(oldVendor, OLD_DARWIN_HELPERS[2]), 'utf8')).toBe(
      `signed:${OLD_DARWIN_HELPERS[2]}\n`,
    );

    // Roots without a readable matrix keep this checkout's strict table.
    const emptyRoot = makeTempDir('empty-root-');
    expect(
      applyRequiredTools(await loadReleaseRequiredTools(emptyRoot)),
    ).toEqual(NATIVE_PLATFORM_SPECS);
    const brokenRoot = makeTempDir('broken-root-');
    mkdirSync(join(brokenRoot, 'scripts'), { recursive: true });
    writeFileSync(
      join(brokenRoot, 'scripts', 'release-packages.mjs'),
      "throw new Error('broken release matrix');\n",
    );
    expect(
      applyRequiredTools(await loadReleaseRequiredTools(brokenRoot)),
    ).toEqual(NATIVE_PLATFORM_SPECS);
    expect(Object.keys(await loadReleaseRequiredTools(oldRoot))).toHaveLength(
      5,
    );
  });

  it('distinguishes early releases without a matrix from a broken matrix', async () => {
    // v0.29.4-era scripts load but predate NATIVE_PLATFORM_SPECS; its vendor
    // only carries arm64 macOS session-scan.
    const earlyRoot = makeTempDir('early-root-');
    mkdirSync(join(earlyRoot, 'scripts'), { recursive: true });
    writeFileSync(
      join(earlyRoot, 'scripts', 'release-packages.mjs'),
      'export const INDEPENDENT_PACKAGES = [];\n',
    );
    const oldVendor = makeTempDir('early-vendor-');
    seedHelpers(oldVendor, OLD_DARWIN_HELPERS, 'unsigned');

    expect((await loadReleaseRequiredTools(earlyRoot))['darwin-x64']).toEqual([
      'ripgrep',
    ]);

    // The unprivileged extraction step emits the map; the signing step only
    // receives it as JSON data.
    const extracted = spawnSync(
      process.execPath,
      [macosHelperScript, 'required-tools', '--release-root', earlyRoot],
      { encoding: 'utf8' },
    );
    expect(extracted.status, extracted.stderr).toBe(0);
    const line = extracted.stdout.trim();
    expect(line).toMatch(/^required_tools=\{/);
    const payload = line.slice('required_tools='.length);

    const listed = spawnSync(
      process.execPath,
      [macosHelperScript, 'list', '--vendor-dir', oldVendor],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_RELEASE_REQUIRED_TOOLS: payload },
      },
    );
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout.trim().split('\n')).toEqual(OLD_DARWIN_HELPERS);

    // A broken matrix still falls back to the strict table and fails closed.
    const brokenRoot = makeTempDir('early-broken-root-');
    mkdirSync(join(brokenRoot, 'scripts'), { recursive: true });
    writeFileSync(
      join(brokenRoot, 'scripts', 'release-packages.mjs'),
      "throw new Error('broken release matrix');\n",
    );
    const strict = spawnSync(
      process.execPath,
      [macosHelperScript, 'required-tools', '--release-root', brokenRoot],
      { encoding: 'utf8' },
    );
    expect(strict.status, strict.stderr).toBe(0);
    const strictListed = spawnSync(
      process.execPath,
      [macosHelperScript, 'list', '--vendor-dir', oldVendor],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          QWEN_RELEASE_REQUIRED_TOOLS: strict.stdout
            .trim()
            .slice('required_tools='.length),
        },
      },
    );
    expect(strictListed.status).not.toBe(0);
    expect(strictListed.stderr).toContain(
      'session-scan/x64-darwin/qwen-session-scan',
    );

    // A present but malformed export is a broken matrix, not an early release.
    for (const malformed of ["'not-an-array'", 'null']) {
      const malformedRoot = makeTempDir('malformed-root-');
      mkdirSync(join(malformedRoot, 'scripts'), { recursive: true });
      writeFileSync(
        join(malformedRoot, 'scripts', 'release-packages.mjs'),
        `export const NATIVE_PLATFORM_SPECS = ${malformed};\n`,
      );
      expect(
        (await loadReleaseRequiredTools(malformedRoot))['darwin-x64'],
      ).toEqual(['ripgrep', 'session-scan']);
      const malformedListed = spawnSync(
        process.execPath,
        [
          macosHelperScript,
          'list',
          '--vendor-dir',
          oldVendor,
          '--release-root',
          malformedRoot,
        ],
        { encoding: 'utf8' },
      );
      expect(malformedListed.status, malformed).not.toBe(0);
      expect(malformedListed.stderr).toContain(
        'session-scan/x64-darwin/qwen-session-scan',
      );
    }

    // The extractor must not emit the contradictory declaration in the first
    // place: payload validation would reject it later, but the credential-free
    // job's output is what other steps consume.
    const emptyListRoot = makeTempDir('empty-list-root-');
    mkdirSync(join(emptyListRoot, 'scripts'), { recursive: true });
    writeFileSync(
      join(emptyListRoot, 'scripts', 'release-packages.mjs'),
      "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: [] }];\n",
    );
    expect(
      Object.hasOwn(
        await loadReleaseRequiredTools(emptyListRoot),
        'darwin-x64',
      ),
      'extractor must not emit an empty tool declaration',
    ).toBe(false);

    // A module exporting nothing, and an entry declaring no tools, are broken
    // data rather than an early release or a declaration of "no helpers".
    for (const unusable of [
      '',
      '// truncated matrix',
      "export const NATIVE_PLATFORM_SPECS = [{ id: 'darwin-x64', requiredTools: [] }];",
      'export const NATIVE_PLATFORM_SPECS = [null];',
    ]) {
      const unusableRoot = makeTempDir('unusable-root-');
      mkdirSync(join(unusableRoot, 'scripts'), { recursive: true });
      writeFileSync(
        join(unusableRoot, 'scripts', 'release-packages.mjs'),
        `${unusable}\n`,
      );
      const effective = applyRequiredTools(
        await loadReleaseRequiredTools(unusableRoot),
      ).find((spec) => spec.id === 'darwin-x64');
      expect(effective.requiredTools, unusable || '(empty module)').toEqual([
        'ripgrep',
        'session-scan',
      ]);
      const unusableListed = spawnSync(
        process.execPath,
        [
          macosHelperScript,
          'list',
          '--vendor-dir',
          oldVendor,
          '--release-root',
          unusableRoot,
        ],
        { encoding: 'utf8' },
      );
      expect(unusableListed.status, unusable || '(empty module)').not.toBe(0);
      expect(unusableListed.stderr).toContain(
        'session-scan/x64-darwin/qwen-session-scan',
      );
    }

    // Payload validation rejects unknown targets or tools.
    expect(() =>
      parseRequiredToolsJson(JSON.stringify({ 'unknown-target': ['ripgrep'] })),
    ).toThrow(/unknown target/);
    expect(() =>
      parseRequiredToolsJson(
        JSON.stringify({ 'darwin-x64': ['mystery-tool'] }),
      ),
    ).toThrow(/unknown tool/);
    expect(() => parseRequiredToolsJson('{')).toThrow(/not valid JSON/);
    expect(() =>
      parseRequiredToolsJson(JSON.stringify({ 'darwin-x64': [] })),
    ).toThrow(/must name at least one tool/);
    expect(applyRequiredTools({ 'darwin-x64': ['ripgrep'] })).toContainEqual(
      expect.objectContaining({
        id: 'darwin-x64',
        requiredTools: ['ripgrep'],
      }),
    );
  });

  it.skipIf(process.platform === 'win32')(
    'verifies older standalone archives against the selected release checkout',
    async () => {
      const oldRoot = seedOldReleaseRoot();
      const platformSpecs = applyRequiredTools(
        await loadReleaseRequiredTools(oldRoot),
      );
      const signedDir = makeTempDir('old-standalone-signed-');
      seedHelpers(signedDir, OLD_DARWIN_HELPERS, 'signed');
      writeHelperChecksums(signedDir, platformSpecs);

      const root = makeTempDir('old-standalone-');
      const stageDir = join(root, 'stage');
      const outDir = join(root, 'out');
      mkdirSync(outDir, { recursive: true });
      const packArchive = (archiveName, entries) => {
        const base = archiveName.replace(/\.tar\.gz$/, '');
        const pkgRoot = join(stageDir, base);
        for (const [rel, content] of entries) {
          const full = join(pkgRoot, rel);
          mkdirSync(join(full, '..'), { recursive: true });
          writeFileSync(full, content);
          chmodSync(full, 0o755);
        }
        const res = spawnSync(
          'tar',
          ['-czf', join(outDir, archiveName), '-C', stageDir, base],
          { encoding: 'utf8' },
        );
        expect(res.status, res.stderr).toBe(0);
      };
      packArchive('qwen-code-0.30.9-darwin-arm64.tar.gz', [
        [
          'lib/vendor/ripgrep/arm64-darwin/rg',
          'signed:ripgrep/arm64-darwin/rg\n',
        ],
        [
          'lib/vendor/session-scan/arm64-darwin/qwen-session-scan',
          'signed:session-scan/arm64-darwin/qwen-session-scan\n',
        ],
      ]);
      packArchive('qwen-code-0.30.9-darwin-x64.tar.gz', [
        ['lib/vendor/ripgrep/x64-darwin/rg', 'signed:ripgrep/x64-darwin/rg\n'],
      ]);

      expect(
        verifyStandaloneDarwinArchives({
          standaloneDir: outDir,
          signedDir,
          platformSpecs,
        }),
      ).toHaveLength(3);
      expect(() =>
        verifyStandaloneDarwinArchives({ standaloneDir: outDir, signedDir }),
      ).toThrow(
        /missing required helper lib\/vendor\/session-scan\/x64-darwin\/qwen-session-scan/,
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'checks older split native packages against the selected release checkout',
    async () => {
      const oldRoot = seedOldReleaseRoot();
      const platformSpecs = applyRequiredTools(
        await loadReleaseRequiredTools(oldRoot),
      );
      const root = makeTempDir('old-split-');
      const distDir = join(root, 'dist');
      const nativeDir = join(root, 'dist-native');
      mkdirSync(distDir, { recursive: true });
      const version = '1.0.0';
      const specs = [
        [
          'linux-x64',
          'linux',
          'x64',
          [
            ['vendor/ripgrep/x64-linux/rg', 0o755],
            ['vendor/session-scan/x64-linux/qwen-session-scan', 0o755],
            ['vendor/landlock-run/x64-linux/qwen-landlock-run', 0o755],
          ],
        ],
        [
          'linux-arm64',
          'linux',
          'arm64',
          [
            ['vendor/ripgrep/arm64-linux/rg', 0o755],
            ['vendor/session-scan/arm64-linux/qwen-session-scan', 0o755],
            ['vendor/landlock-run/arm64-linux/qwen-landlock-run', 0o755],
          ],
        ],
        [
          'darwin-arm64',
          'darwin',
          'arm64',
          [
            ['vendor/ripgrep/arm64-darwin/rg', 0o755],
            ['vendor/session-scan/arm64-darwin/qwen-session-scan', 0o755],
          ],
        ],
        [
          'darwin-x64',
          'darwin',
          'x64',
          [['vendor/ripgrep/x64-darwin/rg', 0o755]],
        ],
        [
          'win32-x64',
          'win32',
          'x64',
          [['vendor/ripgrep/x64-win32/rg.exe', 0o644]],
        ],
      ];
      writeFileSync(
        join(distDir, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version,
          optionalDependencies: Object.fromEntries(
            specs.map(([id]) => [`@qwen-code/native-${id}`, version]),
          ),
        }),
      );
      for (const [id, os, cpu, files] of specs) {
        const dir = join(nativeDir, id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'package.json'),
          JSON.stringify({
            name: `@qwen-code/native-${id}`,
            version,
            os: [os],
            cpu: [cpu],
          }),
        );
        for (const [rel, mode] of files) {
          const full = join(dir, rel);
          mkdirSync(join(full, '..'), { recursive: true });
          writeFileSync(full, '#!/bin/sh\n');
          chmodSync(full, mode);
        }
      }

      expect(() =>
        checkReleaseTarballExecBits(distDir, { platformSpecs }),
      ).not.toThrow();
      expect(() => checkReleaseTarballExecBits(distDir)).toThrow(
        /missing from the packed tarball/,
      );

      const viaFlag = spawnSync(
        process.execPath,
        [execBitsScript, distDir, '--release-root', oldRoot],
        { encoding: 'utf8' },
      );
      expect(viaFlag.status, viaFlag.stderr).toBe(0);
    },
  );

  it('wires macos_native_helpers into release.yml with explicit secrets and SHA-256 verification gates', () => {
    const releaseYaml = parseYaml(
      readFileSync('.github/workflows/release.yml', 'utf8'),
    );
    const signYaml = parseYaml(
      readFileSync('.github/workflows/macos-native-helpers-sign.yml', 'utf8'),
    );
    const signScript = readFileSync(
      '.github/scripts/sign-macos-native-helpers.sh',
      'utf8',
    );

    expect(releaseYaml.jobs.macos_native_helpers.uses).toBe(
      './.github/workflows/macos-native-helpers-sign.yml',
    );
    expect(releaseYaml.jobs.macos_native_helpers.if).toContain(
      "github.repository == 'QwenLM/qwen-code'",
    );
    expect(releaseYaml.jobs.macos_native_helpers.secrets).toEqual({
      MAC_CSC_LINK: '${{ secrets.MAC_CSC_LINK }}',
      MAC_CSC_KEY_PASSWORD: '${{ secrets.MAC_CSC_KEY_PASSWORD }}',
      APPLE_TEAM_ID: '${{ secrets.APPLE_TEAM_ID }}',
      APPLE_NOTARY_ISSUER_ID: '${{ secrets.APPLE_NOTARY_ISSUER_ID }}',
      APPLE_NOTARY_KEY_ID: '${{ secrets.APPLE_NOTARY_KEY_ID }}',
      APPLE_NOTARY_API_KEY_P8_BASE64:
        '${{ secrets.APPLE_NOTARY_API_KEY_P8_BASE64 }}',
    });

    for (const jobId of ['publish', 'notify_failure', 'reconcile_failure']) {
      expect(releaseYaml.jobs[jobId].needs).toContain('macos_native_helpers');
    }

    // publish does not need Apple signing secrets; it verifies exact SHA-256
    // identity against the macos-15 signed artifact.
    const gatedSteps = releaseYaml.jobs.publish.steps.filter((step) =>
      ['build-package', 'publish-packages', 'verify-archives'].some((cmd) =>
        String(step.run ?? '').endsWith(cmd),
      ),
    );
    expect(gatedSteps.map((s) => s.name)).toEqual([
      'Build Bundle and Prepare Package',
      'Verify Standalone Archives',
      'Publish npm packages',
    ]);
    for (const step of gatedSteps) {
      expect(step.env, step.name).toHaveProperty(
        'QWEN_MACOS_HELPERS_DIR',
        '${{ runner.temp }}/macos-native-helpers',
      );
      expect(step.env, step.name).not.toHaveProperty('APPLE_TEAM_ID');
    }

    expect(signYaml.jobs.sign['runs-on']).toBe('macos-15');
    expect(signScript).toContain('--options runtime --timestamp');
    expect(signScript).toContain('xcrun notarytool submit');
    expect(signScript).toContain('TeamIdentifier=${APPLE_TEAM_ID}');
    expect(signScript).toContain('write-sums');

    // Signing runs only workflow_sha-pinned code: the selected release commit's
    // declaration is extracted in a credential-free job and passed as JSON data.
    const requiredToolsJob = signYaml.jobs['required-tools'];
    expect(signYaml.jobs.sign.needs).toBe('required-tools');
    expect(requiredToolsJob.outputs.required_tools).toBe(
      '${{ steps.resolve.outputs.required_tools }}',
    );
    for (const step of requiredToolsJob.steps) {
      expect(JSON.stringify(step), step.name).not.toContain('secrets.');
    }
    const extractStep = requiredToolsJob.steps.find(
      (step) => step.id === 'resolve',
    );
    expect(extractStep.run).toContain(
      '.release-workflow/scripts/macos-native-helpers.mjs required-tools',
    );
    const signStep = signYaml.jobs.sign.steps.find((step) =>
      String(step.run ?? '').includes('sign-macos-native-helpers.sh'),
    );
    expect(signStep.env.QWEN_RELEASE_REQUIRED_TOOLS).toBe(
      '${{ needs.required-tools.outputs.required_tools }}',
    );
    expect(signStep.env).not.toHaveProperty('QWEN_RELEASE_ROOT');
    const signReleaseCheckout = signYaml.jobs.sign.steps.find(
      (step) => step.name === 'Checkout release vendor binaries',
    );
    expect(signReleaseCheckout.with['sparse-checkout']).toBe(
      '/packages/core/vendor',
    );
  });
});
