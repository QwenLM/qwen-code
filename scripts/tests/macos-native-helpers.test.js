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
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { checkReleaseTarballExecBits } from '../check-release-tarball-exec-bits.mjs';
import {
  applySignedMacosHelpers,
  verifyStandaloneDarwinArchives,
  writeHelperChecksums,
} from '../macos-native-helpers.mjs';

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

    for (const jobId of [
      'build_release',
      'publish',
      'notify_failure',
      'reconcile_failure',
    ]) {
      expect(releaseYaml.jobs[jobId].needs).toContain('macos_native_helpers');
    }

    // Neither build_release nor publish needs Apple signing secrets; both
    // verify exact SHA-256 identity against the macos-15 signed artifact.
    const gatedSteps = releaseYaml.jobs.publish.steps.filter((step) =>
      ['build-package', 'publish-packages', 'verify-archives'].some((cmd) =>
        String(step.run ?? '').endsWith(cmd),
      ),
    );
    expect(gatedSteps.map((s) => s.name)).toEqual([
      'Build Bundle and Prepare Package',
      'Publish npm packages',
      'Verify Standalone Archives',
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
  });
});
