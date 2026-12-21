/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  REQUIRED_SDK_NATIVE_BINARIES,
  detectRequiredSdkNativeBinaries,
  packSdk,
  validateSdkTarball,
} from '../../.github/scripts/sdk-release-package.mjs';
import { bundleCliFromNpm } from '../../packages/sdk-typescript/scripts/bundle-cli-from-npm.js';
import {
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
  nativeToolShipsAtVersion,
} from '../release-packages.mjs';

const dirs = [];
afterEach(() =>
  dirs
    .splice(0)
    .forEach((dir) => rmSync(dir, { recursive: true, force: true })),
);

const LATE_TARGETS = ['x64-darwin', 'x64-win32'];
const LATE_PATHS = REQUIRED_SDK_NATIVE_BINARIES.filter(
  (entry) =>
    entry.tool === 'session-scan' &&
    LATE_TARGETS.includes(entry.path.split('/')[4]),
).map((entry) => entry.path);

// release-sdk.yml defaults to npm_latest, which bundles an already published
// CLI. Seed that layout: ripgrep everywhere it is required, session-scan only
// on the four targets that shipped it before S3.
function seedPublishedCli(cliVersion, { withLateSessionScan }) {
  const work = mkdtempSync(join(tmpdir(), 'sdk-pre-s3-'));
  dirs.push(work);
  const cliDir = join(work, 'package');
  const sdkRoot = join(work, 'sdk');
  mkdirSync(join(sdkRoot, 'dist'), { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(join(cliDir, 'cli.js'), 'console.log("cli");\n');
  writeFileSync(
    join(cliDir, 'package.json'),
    JSON.stringify({
      name: '@qwen-code/qwen-code',
      version: cliVersion,
      optionalDependencies: Object.fromEntries(
        NATIVE_PLATFORM_SPECS.map((spec) => [spec.packageName, cliVersion]),
      ),
    }),
  );
  for (const spec of NATIVE_PLATFORM_SPECS) {
    const nativePkgDir = join(work, 'native', spec.id, 'package');
    mkdirSync(nativePkgDir, { recursive: true });
    writeFileSync(
      join(nativePkgDir, 'package.json'),
      JSON.stringify({ name: spec.packageName, version: cliVersion }),
    );
    for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
      if (!spec.requiredTools.includes(tool)) continue;
      if (
        tool === 'session-scan' &&
        LATE_TARGETS.includes(spec.vendorDir) &&
        !withLateSessionScan
      ) {
        continue;
      }
      const binPath = join(
        nativePkgDir,
        'vendor',
        tool,
        spec.vendorDir,
        binaryName(spec.os),
      );
      mkdirSync(dirname(binPath), { recursive: true });
      writeFileSync(binPath, `${spec.id}:${tool}`);
      chmodSync(binPath, spec.os === 'win32' ? 0o644 : 0o755);
    }
  }
  return { cliDir, sdkRoot };
}

function withoutCliPackagePath(body) {
  const prev = process.env.CLI_PACKAGE_PATH;
  delete process.env.CLI_PACKAGE_PATH;
  try {
    body();
  } finally {
    if (prev === undefined) delete process.env.CLI_PACKAGE_PATH;
    else process.env.CLI_PACKAGE_PATH = prev;
  }
}

it.skipIf(process.platform === 'win32')(
  'bundles and validates pre-S3 published CLI packages that lack the Intel Mac / Windows session-scan',
  () => {
    expect(LATE_PATHS).toHaveLength(2);
    withoutCliPackagePath(() => {
      const pre = seedPublishedCli('0.30.6', { withLateSessionScan: false });
      bundleCliFromNpm({ cliDistDir: pre.cliDir, sdkRoot: pre.sdkRoot });
      for (const path of LATE_PATHS) {
        expect(existsSync(join(pre.sdkRoot, path)), path).toBe(false);
      }
      expect(
        existsSync(
          join(
            pre.sdkRoot,
            'dist/cli/vendor/session-scan/arm64-darwin/qwen-session-scan',
          ),
        ),
      ).toBe(true);
      const detected = detectRequiredSdkNativeBinaries(
        join(pre.sdkRoot, 'dist/cli'),
        '0.30.6',
        pre.cliDir,
      ).map((entry) => entry.path);
      for (const path of LATE_PATHS) {
        expect(detected, path).not.toContain(path);
      }
      expect(detected).toContain(
        'dist/cli/vendor/session-scan/arm64-darwin/qwen-session-scan',
      );

      // Version-only validation (no sidecar, no CLI_PACKAGE_PATH, no source
      // vendor tree) of the tarball actually bundled above must accept it.
      writeFileSync(
        join(pre.sdkRoot, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/sdk',
          version: '1.2.3',
          files: ['dist'],
          exports: { '.': './dist/index.mjs' },
        }),
      );
      writeFileSync(join(pre.sdkRoot, 'dist', 'index.mjs'), 'export {};\n');
      writeFileSync(
        join(pre.sdkRoot, 'dist', 'BUNDLED_CLI_VERSION'),
        '0.30.6\n',
      );
      const out = join(pre.sdkRoot, 'handoff');
      packSdk(pre.sdkRoot, out, '1.2.3', '0.30.6');
      // packSdk writes a required-native-binaries.json sidecar beside the
      // tarball, which validateSdkTarball prefers over version inference.
      // Validate a copy in a sidecar-free directory to exercise that fallback.
      const sidecarFree = join(pre.sdkRoot, 'no-sidecar');
      mkdirSync(sidecarFree, { recursive: true });
      copyFileSync(join(out, 'sdk.tgz'), join(sidecarFree, 'sdk.tgz'));
      expect(
        validateSdkTarball(join(sidecarFree, 'sdk.tgz'), '1.2.3', '0.30.6')
          .name,
      ).toBe('@qwen-code/sdk');

      // Later stable releases cut before this change landed ship ripgrep only
      // on the same two targets and must stay bundleable too.
      for (const releasedVersion of ['0.30.8', '0.30.9']) {
        const released = seedPublishedCli(releasedVersion, {
          withLateSessionScan: false,
        });
        bundleCliFromNpm({
          cliDistDir: released.cliDir,
          sdkRoot: released.sdkRoot,
        });
        for (const path of LATE_PATHS) {
          expect(existsSync(join(released.sdkRoot, path)), path).toBe(false);
        }
      }

      // Negative control: from the first release that can carry the change the
      // same omission must fail closed, both when bundling and when validating
      // the historical shape.
      const post = seedPublishedCli('0.30.10', { withLateSessionScan: false });
      expect(() =>
        bundleCliFromNpm({ cliDistDir: post.cliDir, sdkRoot: post.sdkRoot }),
      ).toThrow(/Missing required native binary.*session-scan\/x64-darwin/);
      writeFileSync(
        join(pre.sdkRoot, 'dist', 'BUNDLED_CLI_VERSION'),
        '0.30.10\n',
      );
      expect(() =>
        packSdk(
          pre.sdkRoot,
          join(pre.sdkRoot, 'handoff-03010'),
          '1.2.3',
          '0.30.10',
        ),
      ).toThrow(
        /SDK tarball is missing dist\/cli\/vendor\/session-scan\/x64-darwin/,
      );

      const complete = seedPublishedCli('0.30.10', {
        withLateSessionScan: true,
      });
      bundleCliFromNpm({
        cliDistDir: complete.cliDir,
        sdkRoot: complete.sdkRoot,
      });
      for (const path of LATE_PATHS) {
        expect(existsSync(join(complete.sdkRoot, path)), path).toBe(true);
      }
    });
  },
);

it('keeps the inline session-scan version cutoff aligned with scripts/release-packages.mjs', () => {
  const work = mkdtempSync(join(tmpdir(), 'sdk-cutoff-parity-'));
  dirs.push(work);
  const sdkDir = join(work, 'packages', 'sdk-typescript');
  mkdirSync(sdkDir, { recursive: true });
  // Version-only inference covers ripgrep-bearing core platforms; additive
  // ones (linux-riscv64) need a declared manifest instead.
  const corePackages = new Set(
    REQUIRED_SDK_NATIVE_BINARIES.filter(
      (entry) => entry.tool === 'ripgrep',
    ).map((entry) => entry.packageName),
  );
  withoutCliPackagePath(() => {
    for (const cliVersion of [
      '0.29.5',
      '0.30.0',
      '0.30.6',
      '0.30.6-nightly.20261220.abc1234',
      '0.30.8',
      '0.30.9',
      '0.30.10',
      '0.31.0',
      '1.0.0',
    ]) {
      const detected = new Set(
        detectRequiredSdkNativeBinaries(sdkDir, cliVersion).map(
          (entry) => entry.path,
        ),
      );
      for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
        if (entry.tool !== 'session-scan') continue;
        if (!corePackages.has(entry.packageName)) continue;
        expect(detected.has(entry.path), `${cliVersion} ${entry.path}`).toBe(
          nativeToolShipsAtVersion(
            'session-scan',
            entry.path.split('/')[4],
            cliVersion,
          ),
        );
      }
    }
  });
});
