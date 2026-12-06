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
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  REQUIRED_SDK_NATIVE_BINARIES,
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
    const publish = workflow.jobs['release-sdk'].steps.find(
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
        DRY_RUN: dryRun,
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
      expect(args).toContain('--provenance');
      expect(args.includes('--dry-run')).toBe(dryRun === 'true');
    }
    if (dryRun === 'true')
      expect(calls.some((args) => args[0] === 'view')).toBe(false);
    expect(readFileSync(tarball)).toEqual(bytes);
  },
);
