/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DIST_REQUIRED_PATHS } from '../create-standalone-package.js';

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  // The spawned packager gates main() on path.resolve(process.argv[1]) ===
  // __filename, so a symlinked tmpdir spelling would make it a silent no-op.
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMinimalPackageFixture() {
  const fixtureRoot = makeTempDir('qwen-standalone-dist-fixture-');
  for (const file of [
    'package.json',
    'README.md',
    'LICENSE',
    'scripts/create-standalone-package.js',
    'scripts/managed-local-package.js',
    'scripts/runner-assets.mjs',
    'scripts/release-packages.mjs',
    'scripts/workspaces.js',
  ]) {
    cpSync(file, path.join(fixtureRoot, file));
  }

  const distPath = path.join(fixtureRoot, 'dist');
  for (const relPath of [
    'mem0/main.js',
    'mem0/write-confirmation.js',
    'worker-gateway/cli.js',
    'ephemeral-runner/fleet.mjs',
    'ephemeral-runner/manager.mjs',
    'generated-ui/main.js',
    'generated-ui/app.html',
    'generated-ui/skills/generated-ui/SKILL.md',
    'generated-ui/THIRD_PARTY_NOTICES.txt',
    'cli.js',
    'cli-entry.js',
    'codeModeHost.js',
    'mod-worker.js',
    'execution-worker.js',
    'managed-workspace-github-identity.mjs',
    'sandboxBwrapRelay.js',
    'sandboxLandlockRelay.js',
    'sandboxFileWorker.js',
    'chunks/index.js',
  ]) {
    const fullPath = path.join(distPath, relPath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, 'export {};\n');
  }
  mkdirSync(path.join(distPath, 'vendor'), { recursive: true });
  mkdirSync(path.join(distPath, 'bundled/qc-helper/docs'), { recursive: true });
  writeFileSync(
    path.join(distPath, 'package.json'),
    JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.0.0' }),
  );
  return fixtureRoot;
}

function createFakeLinuxNodeArchive(rootDir) {
  const archiveStage = path.join(rootDir, 'node-stage');
  const nodeDir = path.join(archiveStage, 'node-v22.0.0-linux-x64');
  const binDir = path.join(nodeDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const nodeBin = path.join(binDir, 'node');
  writeFileSync(nodeBin, '#!/bin/sh\nexit 0\n');
  chmodSync(nodeBin, 0o755);
  const archivePath = path.join(rootDir, 'node-v22.0.0-linux-x64.tar.gz');
  execFileSync(
    'tar',
    ['-czf', archivePath, '-C', archiveStage, 'node-v22.0.0-linux-x64'],
    { stdio: 'pipe' },
  );
  return archivePath;
}

describe('standalone packaging dist entries', () => {
  // Enumerates the outputs declared as `outfile: 'dist/<name>'` or
  // `outdir: 'dist/<name>'`. Builds that emit through an `entryPoints` map into
  // a bare `outdir: 'dist'` are not covered here; the packager's own fail-closed
  // dist scan still aborts the archive build on any entry missing from its sets.
  it('accounts for every esbuild output declared at a dist/<name> path', () => {
    const esbuildScript = readFileSync('esbuild.config.js', 'utf8');
    const packageScript = readFileSync(
      'scripts/create-standalone-package.js',
      'utf8',
    );
    const distOutputs = [
      ...new Set(
        [
          ...esbuildScript.matchAll(/(?:outfile|outdir):\s*'dist\/([^'/]+)'/g),
        ].map((match) => match[1]),
      ),
    ];
    expect(distOutputs).toContain('clone.mjs');

    const allowedBlock =
      /DIST_ALLOWED_ENTRIES = new Set\(\[([\s\S]*?)\]\)/.exec(packageScript);
    const npmOnlyBlock =
      /DIST_NPM_PACKAGE_ONLY_ENTRIES = new Set\(\[([\s\S]*?)\]\)/.exec(
        packageScript,
      );
    const sandboxOnlyBlock =
      /DIST_SANDBOX_IMAGE_ONLY_ENTRIES = new Set\(\[([\s\S]*?)\]\)/.exec(
        packageScript,
      );
    expect(allowedBlock).not.toBeNull();
    expect(npmOnlyBlock).not.toBeNull();
    expect(sandboxOnlyBlock).not.toBeNull();

    for (const entry of distOutputs) {
      const known =
        allowedBlock[1].includes(`'${entry}'`) ||
        npmOnlyBlock[1].includes(`'${entry}'`) ||
        sandboxOnlyBlock[1].includes(`'${entry}'`);
      expect(known, `esbuild dist output '${entry}' unknown to packager`).toBe(
        true,
      );
    }

    expect(sandboxOnlyBlock[1]).toContain("'clone.mjs'");
    expect(allowedBlock[1]).not.toContain("'clone.mjs'");
  });

  // validateNodeRuntime exempts only `win-x64` from its executable-bit check,
  // and the fake Linux runtime above cannot carry one on a Windows host.
  it.skipIf(process.platform === 'win32')(
    'skips sandbox-image-only clone.mjs when packaging a standalone archive',
    () => {
      const fixtureRoot = createMinimalPackageFixture();
      const tmpDir = makeTempDir('qwen-standalone-clone-skip-');
      writeFileSync(path.join(fixtureRoot, 'dist/clone.mjs'), 'export {};\n');

      const outDir = path.join(tmpDir, 'out');
      execFileSync(
        process.execPath,
        [
          path.join(fixtureRoot, 'scripts/create-standalone-package.js'),
          '--target',
          'linux-x64',
          '--node-archive',
          createFakeLinuxNodeArchive(tmpDir),
          '--out-dir',
          outDir,
          '--skip-checksums',
          '--version',
          '0.0.0-test',
        ],
        { stdio: 'pipe' },
      );

      const archiveEntries = execFileSync(
        'tar',
        ['-tzf', path.join(outDir, 'qwen-code-linux-x64.tar.gz')],
        { encoding: 'utf8' },
      )
        .split(/\r?\n/)
        .map((line) => line.replace(/\\/g, '/'))
        .filter(Boolean);

      // Derived from the packager's own required list rather than a sample, so
      // an over-broad DIST_SANDBOX_IMAGE_ONLY_ENTRIES entry that drops a
      // required asset out of lib/ turns this red. Directories match by prefix.
      for (const requiredPath of DIST_REQUIRED_PATHS) {
        const libPath = `qwen-code/lib/${requiredPath}`;
        expect(
          archiveEntries.some(
            (entry) => entry === libPath || entry.startsWith(`${libPath}/`),
          ),
          `required archive entry '${requiredPath}'`,
        ).toBe(true);
      }
      expect(archiveEntries).not.toContain('qwen-code/lib/clone.mjs');
    },
  );
});
