/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  REQUIRED_SDK_NATIVE_BINARIES,
  detectRequiredSdkNativeBinaries,
  packSdk,
  validateSdkTarball,
} from '../../.github/scripts/sdk-release-package.mjs';
import { bundleCli } from '../../packages/sdk-typescript/scripts/bundle-cli.js';
import { bundleCliFromNpm } from '../../packages/sdk-typescript/scripts/bundle-cli-from-npm.js';
import {
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from '../release-packages.mjs';

const dirs = [];
afterEach(() =>
  dirs
    .splice(0)
    .forEach((dir) => rmSync(dir, { recursive: true, force: true })),
);
function fixture({
  cliVersion = '0.29.5',
  tools = ['ripgrep', 'session-scan', 'landlock-run'],
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sdk-release-'));
  dirs.push(root);
  mkdirSync(join(root, 'dist/cli/vendor'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: '@qwen-code/sdk',
      version: '1.2.3',
      files: ['dist'],
      exports: { '.': './dist/index.mjs' },
      scripts: { prepack: 'exit 91', prepublishOnly: 'exit 92' },
    }),
  );
  writeFileSync(join(root, 'dist/index.mjs'), 'export const sdk = true;');
  writeFileSync(join(root, 'dist/cli/cli.js'), 'selected CLI bytes');
  writeFileSync(join(root, 'dist/cli/vendor/tool'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(root, 'dist/cli/vendor/tool'), 0o755);
  const allowedTools = new Set(tools);
  for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
    if (!allowedTools.has(entry.tool)) continue;
    const target = join(root, entry.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '#!/bin/sh\nexit 0\n');
    chmodSync(target, entry.unix ? 0o755 : 0o644);
  }
  writeFileSync(join(root, 'dist/BUNDLED_CLI_VERSION'), `${cliVersion}\n`);
  return { root, out: join(root, 'handoff') };
}

it('keeps REQUIRED_SDK_NATIVE_BINARIES aligned with scripts/release-packages.mjs', () => {
  const expected = [];
  for (const spec of NATIVE_PLATFORM_SPECS) {
    for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
      if (!spec.requiredTools.includes(tool)) continue;
      expected.push({
        packageName: spec.packageName,
        tool,
        path: `dist/cli/vendor/${tool}/${spec.vendorDir}/${binaryName(spec.os)}`,
        unix: spec.os !== 'win32',
      });
    }
  }
  expect(REQUIRED_SDK_NATIVE_BINARIES).toEqual(expected);
});
it.skipIf(process.platform === 'win32')(
  'packs existing bytes without hooks, preserving CLI metadata and executable modes',
  () => {
    const { root, out } = fixture({
      cliVersion: '0.26.3',
      tools: ['ripgrep', 'landlock-run'],
    });
    packSdk(root, out, '1.2.3', '0.26.3');
    const tarball = join(out, 'sdk.tgz');
    expect(validateSdkTarball(tarball, '1.2.3', '0.26.3').name).toBe(
      '@qwen-code/sdk',
    );
    expect(
      execFileSync('tar', ['-xOf', tarball, 'package/dist/cli/cli.js'], {
        encoding: 'utf8',
      }),
    ).toBe('selected CLI bytes');
    expect(
      execFileSync('tar', ['-tvzf', tarball], { encoding: 'utf8' }),
    ).toMatch(/-rwxr-xr-x.*package\/dist\/cli\/vendor\/tool/);
    expect(() => validateSdkTarball(tarball, '1.2.4', '0.26.3')).toThrow(
      /name\/version/,
    );
    expect(() => validateSdkTarball(tarball, '1.2.3', '0.26.4')).toThrow(
      /CLI version/,
    );
  },
);
it.skipIf(process.platform === 'win32')(
  'validates historical refs per platform file list and enforces v0.24.7+ landlock in version-only fallback',
  () => {
    // v0.29.3 shipped 5 ripgrep + 2 landlock-run binaries and no session-scan.
    const legacy = fixture({
      cliVersion: '0.29.3',
      tools: ['ripgrep', 'landlock-run'],
    });
    packSdk(legacy.root, legacy.out, '1.2.3', '0.29.3');
    expect(
      validateSdkTarball(join(legacy.out, 'sdk.tgz'), '1.2.3', '0.29.3').name,
    ).toBe('@qwen-code/sdk');

    // Partial-platform ref (e.g. e2e52dc95037 with x64-linux session-scan only):
    // packSdk records the exact file list from packages/core/vendor and passes
    // without demanding arm64-linux/arm64-darwin session-scan, while still
    // failing if x64-linux session-scan is missing.
    const partialRepo = mkdtempSync(join(tmpdir(), 'sdk-partial-ref-'));
    dirs.push(partialRepo);
    const partialSdk = join(partialRepo, 'packages', 'sdk-typescript');
    mkdirSync(join(partialSdk, 'dist', 'cli', 'vendor'), { recursive: true });
    writeFileSync(
      join(partialSdk, 'package.json'),
      JSON.stringify({
        name: '@qwen-code/sdk',
        version: '1.2.3',
        files: ['dist'],
        exports: { '.': './dist/index.mjs' },
      }),
    );
    writeFileSync(join(partialSdk, 'dist', 'index.mjs'), 'export {};\n');
    writeFileSync(join(partialSdk, 'dist', 'cli', 'cli.js'), 'cli\n');
    writeFileSync(
      join(partialSdk, 'dist', 'BUNDLED_CLI_VERSION'),
      '0.29.4-nightly.20261203.e2e52dc9\n',
    );
    const partialEntries = REQUIRED_SDK_NATIVE_BINARIES.filter(
      (entry) =>
        entry.tool !== 'session-scan' ||
        entry.path.includes('x64-linux/qwen-session-scan'),
    );
    for (const entry of partialEntries) {
      const rel = entry.path.replace(/^dist\/cli\/vendor\//, '');
      for (const target of [
        join(partialRepo, 'packages', 'core', 'vendor', rel),
        join(partialSdk, entry.path),
      ]) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, '#!/bin/sh\n');
        chmodSync(target, entry.unix ? 0o755 : 0o644);
      }
    }
    const partialOut = join(partialRepo, 'handoff');
    packSdk(
      partialSdk,
      partialOut,
      '1.2.3',
      '0.29.4-nightly.20261203.e2e52dc9',
    );
    const recorded = JSON.parse(
      readFileSync(join(partialOut, 'required-native-binaries.json'), 'utf8'),
    );
    expect(recorded.map((entry) => entry.path)).toEqual(
      partialEntries.map((entry) => entry.path),
    );
    expect(
      validateSdkTarball(
        join(partialOut, 'sdk.tgz'),
        '1.2.3',
        '0.29.4-nightly.20261203.e2e52dc9',
      ).name,
    ).toBe('@qwen-code/sdk');

    // Dropping the single x64-linux session-scan present in that ref must fail.
    rmSync(
      join(
        partialSdk,
        'dist/cli/vendor/session-scan/x64-linux/qwen-session-scan',
      ),
    );
    expect(() =>
      packSdk(
        partialSdk,
        join(partialRepo, 'handoff-missing'),
        '1.2.3',
        '0.29.4-nightly.20261203.e2e52dc9',
      ),
    ).toThrow(
      /missing dist\/cli\/vendor\/session-scan\/x64-linux\/qwen-session-scan/,
    );

    // Direct validateSdkTarball without sidecar: v0.24.6 passes without
    // landlock-run, while v0.24.7 and v0.26.3 fail when landlock-run/ is absent.
    const v0246 = fixture({ cliVersion: '0.24.6', tools: ['ripgrep'] });
    packSdk(v0246.root, v0246.out, '1.2.3', '0.24.6');
    rmSync(join(v0246.out, 'required-native-binaries.json'));
    expect(
      validateSdkTarball(join(v0246.out, 'sdk.tgz'), '1.2.3', '0.24.6').name,
    ).toBe('@qwen-code/sdk');

    for (const ver of ['0.24.7', '0.26.3']) {
      const noLandlock = fixture({ cliVersion: ver, tools: ['ripgrep'] });
      const rawOut = join(noLandlock.root, 'raw-pack');
      mkdirSync(rawOut, { recursive: true });
      const [{ filename }] = JSON.parse(
        execFileSync(
          'npm',
          ['pack', '--ignore-scripts', '--json', '--pack-destination', rawOut],
          { cwd: noLandlock.root, encoding: 'utf8' },
        ),
      );
      expect(() =>
        validateSdkTarball(join(rawOut, filename), '1.2.3', ver),
      ).toThrow(
        /missing dist\/cli\/vendor\/landlock-run\/x64-linux\/qwen-landlock-run/,
      );
    }

    // Version-only 0.29.5 validation (no sidecar, no CLI_PACKAGE_PATH, no
    // core/vendor) must pass without the additive riscv64 helper so pre-riscv64
    // historical refs remain validatable (pins CORE_SPLIT_NATIVE_PACKAGES guard).
    const preRiscv0295 = fixture({ cliVersion: '0.29.5' });
    rmSync(
      join(
        preRiscv0295.root,
        'dist/cli/vendor/session-scan/riscv64-linux/qwen-session-scan',
      ),
    );
    packSdk(preRiscv0295.root, preRiscv0295.out, '1.2.3', '0.29.5');
    rmSync(join(preRiscv0295.out, 'required-native-binaries.json'));
    expect(
      validateSdkTarball(join(preRiscv0295.out, 'sdk.tgz'), '1.2.3', '0.29.5')
        .name,
    ).toBe('@qwen-code/sdk');

    // Split/current CLI (0.29.5) without session-scan must fail.
    const splitMissingSessionScan = fixture({
      cliVersion: '0.29.5',
      tools: ['ripgrep', 'landlock-run'],
    });
    expect(() =>
      packSdk(
        splitMissingSessionScan.root,
        splitMissingSessionScan.out,
        '1.2.3',
        '0.29.5',
      ),
    ).toThrow(
      /missing dist\/cli\/vendor\/session-scan\/x64-linux\/qwen-session-scan/,
    );
  },
);
it.skipIf(process.platform === 'win32')(
  'rejects an incomplete SDK instead of handing it to the publisher',
  () => {
    const { root, out } = fixture();
    rmSync(join(root, 'dist/index.mjs'));
    expect(() => packSdk(root, out, '1.2.3', '0.29.5')).toThrow(/missing/);
  },
);

it.skipIf(process.platform === 'win32')(
  'rejects an SDK tarball missing vendored native tools or with non-executable Unix binaries',
  () => {
    const missing = fixture({ cliVersion: '0.29.5' });
    rmSync(
      join(
        missing.root,
        'dist/cli/vendor/session-scan/x64-linux/qwen-session-scan',
      ),
    );
    expect(() => packSdk(missing.root, missing.out, '1.2.3', '0.29.5')).toThrow(
      /missing dist\/cli\/vendor\/session-scan\/x64-linux\/qwen-session-scan/,
    );

    const noExec = fixture({ cliVersion: '0.29.5' });
    chmodSync(join(noExec.root, 'dist/cli/vendor/ripgrep/x64-linux/rg'), 0o644);
    expect(() => packSdk(noExec.root, noExec.out, '1.2.3', '0.29.5')).toThrow(
      /lacks exec bits.*dist\/cli\/vendor\/ripgrep\/x64-linux\/rg/,
    );
  },
);

it.skipIf(process.platform === 'win32')(
  'bundles split native platform packages in bundle-cli-from-npm.js inside an isolated fixture and fails closed when missing',
  () => {
    const work = mkdtempSync(join(tmpdir(), 'sdk-bundle-npm-'));
    dirs.push(work);
    const cliDir = join(work, 'package');
    const sdkRoot = join(work, 'sdk');
    const sdkCliDir = join(sdkRoot, 'dist', 'cli');
    mkdirSync(join(sdkRoot, 'dist'), { recursive: true });
    mkdirSync(join(cliDir, 'vendor', 'tree-sitter'), { recursive: true });
    writeFileSync(join(cliDir, 'cli.js'), 'console.log("cli");\n');
    writeFileSync(
      join(cliDir, 'vendor', 'tree-sitter', 'tree-sitter-bash.wasm'),
      'wasm',
    );
    const optionalDependencies = Object.fromEntries(
      NATIVE_PLATFORM_SPECS.map((spec) => [spec.packageName, '0.29.5']),
    );
    writeFileSync(
      join(cliDir, 'package.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies,
      }),
    );

    // Missing extracted native packages must fail closed without touching the repo tree.
    expect(() => bundleCliFromNpm({ cliDistDir: cliDir, sdkRoot })).toThrow(
      /Missing extracted native platform package/,
    );

    // Populate extracted native/<id>/package mirrors (exact release-sdk.yml layout).
    for (const spec of NATIVE_PLATFORM_SPECS) {
      const nativePkgDir = join(work, 'native', spec.id, 'package');
      mkdirSync(nativePkgDir, { recursive: true });
      writeFileSync(
        join(nativePkgDir, 'package.json'),
        JSON.stringify({ name: spec.packageName, version: '0.29.5' }),
      );
      for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
        if (!spec.requiredTools.includes(tool)) continue;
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

    bundleCliFromNpm({ cliDistDir: cliDir, sdkRoot });
    for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
      const rel = entry.path.replace(/^dist\/cli\//, '');
      expect(existsSync(join(sdkCliDir, rel)), entry.path).toBe(true);
    }
    expect(
      existsSync(
        join(sdkCliDir, 'vendor', 'tree-sitter', 'tree-sitter-bash.wasm'),
      ),
    ).toBe(true);

    // An earlier 5-package split CLI (declaring only ripgrep-bearing core
    // platforms, before linux-riscv64 was added) must still bundle and pass
    // SDK validation cleanly, while a 6-package split CLI declaring
    // @qwen-code/native-linux-riscv64 must fail closed if its binary is absent.
    const legacySplitWork = mkdtempSync(join(tmpdir(), 'sdk-bundle-5pkg-'));
    dirs.push(legacySplitWork);
    const legacyCliDir = join(legacySplitWork, 'package');
    const legacySdkRoot = join(legacySplitWork, 'sdk');
    mkdirSync(join(legacySdkRoot, 'dist'), { recursive: true });
    mkdirSync(join(legacyCliDir, 'vendor', 'tree-sitter'), { recursive: true });
    writeFileSync(join(legacyCliDir, 'cli.js'), 'console.log("cli");\n');
    writeFileSync(
      join(legacyCliDir, 'vendor', 'tree-sitter', 'tree-sitter-bash.wasm'),
      'wasm',
    );
    const coreSpecs = NATIVE_PLATFORM_SPECS.filter((spec) =>
      spec.requiredTools.includes('ripgrep'),
    );
    writeFileSync(
      join(legacyCliDir, 'package.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies: Object.fromEntries(
          coreSpecs.map((spec) => [spec.packageName, '0.29.5']),
        ),
      }),
    );
    for (const spec of coreSpecs) {
      const nativePkgDir = join(legacySplitWork, 'native', spec.id, 'package');
      mkdirSync(nativePkgDir, { recursive: true });
      writeFileSync(
        join(nativePkgDir, 'package.json'),
        JSON.stringify({ name: spec.packageName, version: '0.29.5' }),
      );
      for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
        if (!spec.requiredTools.includes(tool)) continue;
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
    // Seed an undeclared on-disk mirror for linux-riscv64 so the absence
    // assertion below genuinely proves declaration-driven selection rather than
    // copying whatever mirror directories happen to sit on disk.
    const undeclaredRiscvMirror = join(
      legacySplitWork,
      'native',
      'linux-riscv64',
      'package',
    );
    const undeclaredRiscvBin = join(
      undeclaredRiscvMirror,
      'vendor',
      'session-scan',
      'riscv64-linux',
      'qwen-session-scan',
    );
    mkdirSync(dirname(undeclaredRiscvBin), { recursive: true });
    writeFileSync(
      join(undeclaredRiscvMirror, 'package.json'),
      JSON.stringify({
        name: '@qwen-code/native-linux-riscv64',
        version: '0.29.5',
      }),
    );
    writeFileSync(undeclaredRiscvBin, 'undeclared-riscv64-binary');
    chmodSync(undeclaredRiscvBin, 0o755);

    bundleCliFromNpm({ cliDistDir: legacyCliDir, sdkRoot: legacySdkRoot });
    expect(
      existsSync(
        join(
          legacySdkRoot,
          'dist',
          'cli',
          'vendor',
          'session-scan',
          'x64-linux',
          'qwen-session-scan',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(
          legacySdkRoot,
          'dist',
          'cli',
          'vendor',
          'session-scan',
          'riscv64-linux',
          'qwen-session-scan',
        ),
      ),
    ).toBe(false);

    // Legacy pre-split CLI tarball (no @qwen-code/native-* optionalDependencies,
    // vendor/ripgrep holding only the 5 core platforms without riscv64) must
    // bundle cleanly and still fail closed if any core ripgrep binary is missing.
    const preSplitWork = mkdtempSync(join(tmpdir(), 'sdk-bundle-presplit-'));
    dirs.push(preSplitWork);
    const preSplitCliDir = join(preSplitWork, 'package');
    const preSplitSdkRoot = join(preSplitWork, 'sdk');
    mkdirSync(join(preSplitSdkRoot, 'dist'), { recursive: true });
    mkdirSync(join(preSplitCliDir, 'vendor', 'tree-sitter'), {
      recursive: true,
    });
    writeFileSync(join(preSplitCliDir, 'cli.js'), 'console.log("cli");\n');
    writeFileSync(
      join(preSplitCliDir, 'package.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.29.4',
      }),
    );
    for (const [vendorDir, rgLeaf] of [
      ['x64-linux', 'rg'],
      ['arm64-linux', 'rg'],
      ['arm64-darwin', 'rg'],
      ['x64-darwin', 'rg'],
      ['x64-win32', 'rg.exe'],
    ]) {
      const rgPath = join(
        preSplitCliDir,
        'vendor',
        'ripgrep',
        vendorDir,
        rgLeaf,
      );
      mkdirSync(dirname(rgPath), { recursive: true });
      writeFileSync(rgPath, `rg:${vendorDir}`);
      chmodSync(rgPath, rgLeaf.endsWith('.exe') ? 0o644 : 0o755);
    }
    expect(() =>
      bundleCliFromNpm({
        cliDistDir: preSplitCliDir,
        sdkRoot: preSplitSdkRoot,
      }),
    ).not.toThrow();
    expect(
      existsSync(
        join(
          preSplitSdkRoot,
          'dist',
          'cli',
          'vendor',
          'ripgrep',
          'x64-linux',
          'rg',
        ),
      ),
    ).toBe(true);

    rmSync(join(preSplitCliDir, 'vendor', 'ripgrep', 'x64-linux', 'rg'));
    expect(() =>
      bundleCliFromNpm({
        cliDistDir: preSplitCliDir,
        sdkRoot: preSplitSdkRoot,
      }),
    ).toThrow(
      /Missing bundled ripgrep binary for linux-x64: vendor\/ripgrep\/x64-linux\/rg/,
    );

    // An explicit but malformed/empty additive optionalDependency must fail
    // closed instead of being silently treated as an older 5-package CLI.
    const malformedSdkRoot = join(legacySplitWork, 'sdk-malformed');
    mkdirSync(join(malformedSdkRoot, 'dist'), { recursive: true });
    const malformedManifest = JSON.parse(
      readFileSync(join(legacyCliDir, 'package.json'), 'utf8'),
    );
    writeFileSync(
      join(legacyCliDir, 'package.json'),
      JSON.stringify({
        ...malformedManifest,
        optionalDependencies: {
          ...malformedManifest.optionalDependencies,
          '@qwen-code/native-linux-riscv64': '',
        },
      }),
    );
    expect(() =>
      bundleCliFromNpm({ cliDistDir: legacyCliDir, sdkRoot: malformedSdkRoot }),
    ).toThrow(/omits optionalDependency @qwen-code\/native-linux-riscv64/);
    writeFileSync(
      join(legacyCliDir, 'package.json'),
      JSON.stringify(malformedManifest),
    );
    writeFileSync(
      join(legacySdkRoot, 'package.json'),
      JSON.stringify({
        name: '@qwen-code/sdk',
        version: '1.2.3',
        files: ['dist'],
        exports: { '.': './dist/index.mjs' },
      }),
    );
    writeFileSync(join(legacySdkRoot, 'dist', 'index.mjs'), 'export {};\n');
    writeFileSync(
      join(legacySdkRoot, 'dist', 'BUNDLED_CLI_VERSION'),
      '0.29.5\n',
    );
    const prevCliPath = process.env.CLI_PACKAGE_PATH;
    try {
      process.env.CLI_PACKAGE_PATH = legacyCliDir;
      const legacyOut = join(legacySplitWork, 'handoff');
      packSdk(legacySdkRoot, legacyOut, '1.2.3', '0.29.5');
      expect(
        validateSdkTarball(join(legacyOut, 'sdk.tgz'), '1.2.3', '0.29.5').name,
      ).toBe('@qwen-code/sdk');

      // Now validate the 6-package SDK with CLI_PACKAGE_PATH pointing to the
      // 6-package CLI manifest: riscv64-linux/qwen-session-scan must be
      // enforced and failing to ship it must throw.
      writeFileSync(
        join(sdkRoot, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/sdk',
          version: '1.2.3',
          files: ['dist'],
          exports: { '.': './dist/index.mjs' },
        }),
      );
      writeFileSync(join(sdkRoot, 'dist', 'index.mjs'), 'export {};\n');
      writeFileSync(join(sdkRoot, 'dist', 'BUNDLED_CLI_VERSION'), '0.29.5\n');
      process.env.CLI_PACKAGE_PATH = cliDir;
      const fullOut = join(work, 'handoff-full');
      packSdk(sdkRoot, fullOut, '1.2.3', '0.29.5');
      expect(
        validateSdkTarball(join(fullOut, 'sdk.tgz'), '1.2.3', '0.29.5').name,
      ).toBe('@qwen-code/sdk');

      rmSync(
        join(
          sdkCliDir,
          'vendor',
          'session-scan',
          'riscv64-linux',
          'qwen-session-scan',
        ),
      );
      expect(() =>
        packSdk(
          sdkRoot,
          join(work, 'handoff-missing-riscv64'),
          '1.2.3',
          '0.29.5',
        ),
      ).toThrow(
        /missing dist\/cli\/vendor\/session-scan\/riscv64-linux\/qwen-session-scan/,
      );
    } finally {
      if (prevCliPath === undefined) {
        delete process.env.CLI_PACKAGE_PATH;
      } else {
        process.env.CLI_PACKAGE_PATH = prevCliPath;
      }
    }

    // Forward compatibility for release-sdk.yml npm_latest: when an older SDK
    // commit bundles a newer CLI that adds an unknown platform package (e.g.
    // @qwen-code/native-linux-loong64) already pre-merged into cli/vendor/ by
    // the workflow, bundleCliFromNpm must preserve the new binary and its 0755
    // mode while still enforcing every platform known to this commit.
    const forwardWork = mkdtempSync(join(tmpdir(), 'sdk-bundle-forward-'));
    dirs.push(forwardWork);
    const forwardCliDir = join(forwardWork, 'package');
    const forwardSdkRoot = join(forwardWork, 'sdk');
    mkdirSync(join(forwardSdkRoot, 'dist'), { recursive: true });
    mkdirSync(join(forwardCliDir, 'vendor', 'tree-sitter'), {
      recursive: true,
    });
    writeFileSync(join(forwardCliDir, 'cli.js'), 'console.log("cli");\n');
    writeFileSync(
      join(forwardCliDir, 'vendor', 'tree-sitter', 'tree-sitter-bash.wasm'),
      'wasm',
    );
    writeFileSync(
      join(forwardCliDir, 'package.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.30.0',
        optionalDependencies: {
          ...Object.fromEntries(
            NATIVE_PLATFORM_SPECS.map((spec) => [spec.packageName, '0.30.0']),
          ),
          '@qwen-code/native-linux-loong64': '0.30.0',
        },
      }),
    );
    for (const spec of NATIVE_PLATFORM_SPECS) {
      for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
        if (!spec.requiredTools.includes(tool)) continue;
        const binPath = join(
          forwardCliDir,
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
    const loongSrc = join(
      forwardCliDir,
      'vendor',
      'session-scan',
      'loong64-linux',
      'qwen-session-scan',
    );
    mkdirSync(dirname(loongSrc), { recursive: true });
    writeFileSync(loongSrc, 'loong64-session-scan-binary');
    chmodSync(loongSrc, 0o755);

    bundleCliFromNpm({ cliDistDir: forwardCliDir, sdkRoot: forwardSdkRoot });
    const loongDest = join(
      forwardSdkRoot,
      'dist',
      'cli',
      'vendor',
      'session-scan',
      'loong64-linux',
      'qwen-session-scan',
    );
    expect(readFileSync(loongDest, 'utf8')).toBe('loong64-session-scan-binary');
    expect(statSync(loongDest).mode & 0o777).toBe(0o755);
    for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
      const rel = entry.path.replace(/^dist\/cli\//, '');
      expect(existsSync(join(forwardSdkRoot, 'dist', 'cli', rel)), rel).toBe(
        true,
      );
    }

    // Packing and validating the resulting SDK tarball with CLI_PACKAGE_PATH
    // pointing to the newer 7-package CLI must also succeed and keep the
    // pre-merged loong64 binary with exec bits intact inside sdk.tgz.
    writeFileSync(
      join(forwardSdkRoot, 'package.json'),
      JSON.stringify({
        name: '@qwen-code/sdk',
        version: '1.2.3',
        files: ['dist'],
        exports: { '.': './dist/index.mjs' },
      }),
    );
    writeFileSync(join(forwardSdkRoot, 'dist', 'index.mjs'), 'export {};\n');
    writeFileSync(
      join(forwardSdkRoot, 'dist', 'BUNDLED_CLI_VERSION'),
      '0.30.0\n',
    );
    const prevForwardCliPath = process.env.CLI_PACKAGE_PATH;
    try {
      process.env.CLI_PACKAGE_PATH = forwardCliDir;
      const forwardOut = join(forwardWork, 'handoff');
      packSdk(forwardSdkRoot, forwardOut, '1.2.3', '0.30.0');
      expect(
        validateSdkTarball(join(forwardOut, 'sdk.tgz'), '1.2.3', '0.30.0').name,
      ).toBe('@qwen-code/sdk');
      const tarListing = execFileSync(
        'tar',
        ['-tvzf', join(forwardOut, 'sdk.tgz')],
        { encoding: 'utf8' },
      );
      expect(tarListing).toMatch(
        /^-rwxr-xr-x .*package\/dist\/cli\/vendor\/session-scan\/loong64-linux\/qwen-session-scan$/m,
      );
    } finally {
      if (prevForwardCliPath === undefined) {
        delete process.env.CLI_PACKAGE_PATH;
      } else {
        process.env.CLI_PACKAGE_PATH = prevForwardCliPath;
      }
    }

    // Known platforms declared in the newer CLI must still fail closed if missing.
    rmSync(
      join(
        forwardCliDir,
        'vendor',
        'session-scan',
        'riscv64-linux',
        'qwen-session-scan',
      ),
    );
    expect(() =>
      bundleCliFromNpm({ cliDistDir: forwardCliDir, sdkRoot: forwardSdkRoot }),
    ).toThrow(
      /Missing extracted native platform package @qwen-code\/native-linux-riscv64/,
    );
  },
);

it.skipIf(process.platform === 'win32')(
  'restores native vendor binaries in bundle-cli.js inside an isolated fixture when dist/ was stripped by prepare:package',
  () => {
    const work = mkdtempSync(join(tmpdir(), 'sdk-bundle-source-'));
    dirs.push(work);
    const fakeRepo = join(work, 'repo');
    const fakeSdk = join(fakeRepo, 'packages', 'sdk-typescript');
    const sdkCliDir = join(fakeSdk, 'dist', 'cli');

    // Stripped dist/ (only cli.js and vendor/tree-sitter/) + staged dist-native/<id>/vendor/
    mkdirSync(join(fakeRepo, 'dist', 'vendor', 'tree-sitter'), {
      recursive: true,
    });
    mkdirSync(join(fakeSdk, 'dist'), { recursive: true });
    writeFileSync(join(fakeRepo, 'dist', 'cli.js'), 'console.log("cli");\n');
    writeFileSync(
      join(fakeRepo, 'dist', 'vendor', 'tree-sitter', 'tree-sitter-bash.wasm'),
      'wasm',
    );
    for (const spec of NATIVE_PLATFORM_SPECS) {
      for (const { tool, binaryName } of NATIVE_VENDOR_TOOLS) {
        if (!spec.requiredTools.includes(tool)) continue;
        const binPath = join(
          fakeRepo,
          'dist-native',
          spec.id,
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

    bundleCli({ repoRoot: fakeRepo, sdkRoot: fakeSdk });
    for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
      const rel = entry.path.replace(/^dist\/cli\//, '');
      expect(existsSync(join(sdkCliDir, rel)), entry.path).toBe(true);
    }
    expect(
      existsSync(
        join(sdkCliDir, 'vendor', 'tree-sitter', 'tree-sitter-bash.wasm'),
      ),
    ).toBe(true);

    // S-1: dropping a required native binary from dist-native/ (with no
    // packages/core/vendor fallback) must fail closed.
    rmSync(
      join(
        fakeRepo,
        'dist-native',
        'darwin-arm64',
        'vendor',
        'session-scan',
        'arm64-darwin',
        'qwen-session-scan',
      ),
    );
    expect(() => bundleCli({ repoRoot: fakeRepo, sdkRoot: fakeSdk })).toThrow(
      /Missing required native binary for darwin-arm64: vendor\/session-scan\/arm64-darwin\/qwen-session-scan/,
    );

    // Source-repo detection must union packages/core/vendor with dist/package.json
    // so a stale 5-package dist/package.json cannot mask a committed riscv64 binary.
    const coreVendor = join(fakeRepo, 'packages', 'core', 'vendor');
    for (const entry of REQUIRED_SDK_NATIVE_BINARIES) {
      const rel = entry.path.replace(/^dist\/cli\/vendor\//, '');
      const dest = join(coreVendor, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, 'bin');
    }
    const coreOnlySpecs = NATIVE_PLATFORM_SPECS.filter((spec) =>
      spec.requiredTools.includes('ripgrep'),
    );
    writeFileSync(
      join(fakeRepo, 'dist', 'package.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies: Object.fromEntries(
          coreOnlySpecs.map((spec) => [spec.packageName, '0.29.5']),
        ),
      }),
    );
    const detectedFromSource = detectRequiredSdkNativeBinaries(
      fakeSdk,
      '0.29.5',
      '',
    );
    expect(detectedFromSource.map((e) => e.path)).toContain(
      'dist/cli/vendor/session-scan/riscv64-linux/qwen-session-scan',
    );
    expect(detectedFromSource).toHaveLength(
      REQUIRED_SDK_NATIVE_BINARIES.length,
    );

    // Reverse direction of the union: when dist/package.json declares all six
    // split packages (including linux-riscv64) but packages/core/vendor omits
    // session-scan/riscv64-linux/qwen-session-scan, the riscv64 binary must
    // still be required so splitBinaries contributes observably to the union.
    rmSync(
      join(coreVendor, 'session-scan', 'riscv64-linux', 'qwen-session-scan'),
    );
    writeFileSync(
      join(fakeRepo, 'dist', 'package.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies: Object.fromEntries(
          NATIVE_PLATFORM_SPECS.map((spec) => [spec.packageName, '0.29.5']),
        ),
      }),
    );
    const detectedFromDeclaredManifest = detectRequiredSdkNativeBinaries(
      fakeSdk,
      '0.29.5',
      '',
    );
    expect(detectedFromDeclaredManifest.map((e) => e.path)).toContain(
      'dist/cli/vendor/session-scan/riscv64-linux/qwen-session-scan',
    );
    expect(detectedFromDeclaredManifest).toHaveLength(
      REQUIRED_SDK_NATIVE_BINARIES.length,
    );

    // Unknown @qwen-code/native-* keys or corrupted CLI package.json must fail closed.
    writeFileSync(
      join(fakeRepo, 'dist', 'package.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies: {
          '@qwen-code/native-freebsd-x64': '0.29.5',
        },
      }),
    );
    expect(() =>
      detectRequiredSdkNativeBinaries(fakeSdk, '0.29.5', ''),
    ).toThrow(
      /Unexpected native optionalDependency.*@qwen-code\/native-freebsd-x64/,
    );

    writeFileSync(join(fakeRepo, 'dist', 'package.json'), '{corrupt-json');
    expect(() =>
      detectRequiredSdkNativeBinaries(fakeSdk, '0.29.5', ''),
    ).toThrow();

    // Non-object manifest (array) and non-object optionalDependencies (array)
    // must fail closed in collectSplitManifestBinaries instead of falling back
    // to legacy ripgrep-only detection.
    writeFileSync(join(fakeRepo, 'dist', 'package.json'), JSON.stringify([]));
    expect(() =>
      detectRequiredSdkNativeBinaries(fakeSdk, '0.29.5', ''),
    ).toThrow(/must be a JSON object/);

    writeFileSync(
      join(fakeRepo, 'dist', 'package.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.29.5',
        optionalDependencies: ['@qwen-code/native-linux-x64'],
      }),
    );
    expect(() =>
      detectRequiredSdkNativeBinaries(fakeSdk, '0.29.5', ''),
    ).toThrow(/optionalDependencies must be an object/);
  },
);

it.skipIf(process.platform === 'win32').each([
  ['same', 'false', true, 0],
  ['different', 'false', false, 0],
  ['missing', 'false', true, 1],
  ['offline', 'false', false, 0],
  ['offline', 'true', true, 1],
])(
  'SDK publication retry: %s, dry-run=%s',
  (mode, dryRun, succeeds, publishCount) => {
    const { root } = fixture();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(root, 'sdk-release'));
    const tarball = join(root, 'sdk-release/sdk.tgz');
    const bytes = Buffer.from('immutable tested package bytes');
    writeFileSync(tarball, bytes);
    const log = join(root, 'calls');
    writeFileSync(log, '');
    writeFileSync(
      join(bin, 'npm'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.NPM_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'view') {
  if (process.env.NPM_CASE === 'same') console.log(JSON.stringify(process.env.LOCAL_INTEGRITY));
  else if (process.env.NPM_CASE === 'different') console.log(JSON.stringify('sha512-different'));
  else { console.error(process.env.NPM_CASE === 'missing' ? 'npm error code E404' : 'npm error code ENOTFOUND'); process.exit(1); }
} else if (args[0] !== 'publish') process.exit(92);
`,
    );
    chmodSync(join(bin, 'npm'), 0o755);
    const workflow = parse(
      readFileSync('.github/workflows/release-sdk.yml', 'utf8'),
    );
    const publish =
      dryRun === 'true'
        ? workflow.jobs.build.steps.find(
            (s) => s.name === 'Dry-run npm publish check',
          )
        : workflow.jobs.publish.steps.find(
            (s) => s.name === 'Publish @qwen-code/sdk',
          );
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', publish.run], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: root,
        RELEASE_VERSION: '1.2.3',
        NPM_TAG: 'latest',
        NPM_CASE: mode,
        LOCAL_INTEGRITY:
          'sha512-' + createHash('sha512').update(bytes).digest('base64'),
        NPM_LOG: log,
      },
    });
    expect(result.status === 0, result.stderr).toBe(succeeds);
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const publishes = calls.filter((args) => args[0] === 'publish');
    expect(publishes).toHaveLength(publishCount);
    for (const args of publishes) {
      expect(args[1]).toBe(tarball);
      expect(args).toContain('--ignore-scripts');
      if (dryRun === 'true') {
        expect(args).toContain('--dry-run');
        expect(args).not.toContain('--provenance');
      } else {
        expect(args).toContain('--provenance');
        expect(args).not.toContain('--dry-run');
      }
    }
    if (dryRun === 'true')
      expect(calls.some((args) => args[0] === 'view')).toBe(false);
    expect(readFileSync(tarball)).toEqual(bytes);
  },
);
