/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preparePackage } from '../prepare-package.js';

const tempDirs = [];

function writeFile(rootDir, relPath, content) {
  const full = path.join(rootDir, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function createPreparedFixture() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'qwen-host-runtime-ws-'));
  tempDirs.push(rootDir);
  writeFile(
    rootDir,
    'package.json',
    JSON.stringify({
      name: '@qwen-code/qwen-code',
      version: '0.30.8',
      engines: { node: '>=22' },
    }),
  );
  writeFile(rootDir, 'README.md', '# Qwen Code\n');
  writeFile(rootDir, 'LICENSE', 'Apache-2.0\n');
  writeFile(
    rootDir,
    'packages/core/package.json',
    JSON.stringify({ dependencies: { sharp: '^0.34.0' } }),
  );
  writeFile(
    rootDir,
    'node_modules/sharp/package.json',
    JSON.stringify({ name: 'sharp', version: '0.34.1' }),
  );
  writeFile(rootDir, 'packages/cli/src/i18n/locales/en.json', '{}');
  for (const file of [
    'dist/cli.js',
    'dist/execution-worker.js',
    'dist/managed-workspace-github-identity.mjs',
    'dist/mem0/main.js',
    'dist/mem0/write-confirmation.js',
    'dist/worker-gateway/cli.js',
    'dist/ephemeral-runner/fleet.mjs',
    'dist/ephemeral-runner/manager.mjs',
    'dist/sandboxBwrapRelay.js',
    'dist/sandboxLandlockRelay.js',
    'dist/sandboxFileWorker.js',
    'dist/generated-ui/main.js',
    'dist/generated-ui/app.html',
    'dist/generated-ui/skills/generated-ui/SKILL.md',
    'dist/generated-ui/THIRD_PARTY_NOTICES.txt',
  ]) {
    writeFile(rootDir, file, 'fixture\n');
  }
  mkdirSync(path.join(rootDir, 'dist/vendor'), { recursive: true });
  mkdirSync(path.join(rootDir, 'dist/bundled/qc-helper/docs'), {
    recursive: true,
  });
  for (const [rel, body] of [
    ['dist/web-shell/index.html', '<!doctype html>'],
    ['dist/web-shell/index.html.br', 'br-html'],
    ['dist/web-shell/index.html.gz', 'gz-html'],
    ['dist/web-shell/sw.js', 'self.onfetch = () => {};'],
    ['dist/web-shell/sw.js.br', 'br-sw'],
    ['dist/web-shell/sw.js.gz', 'gz-sw'],
    ['dist/web-shell/manifest.webmanifest', '{}'],
    ['dist/web-shell/assets/index-abc12345.js', 'export {};'],
    ['dist/web-shell/assets/index-abc12345.js.br', 'x'.repeat(20_000)],
    ['dist/web-shell/assets/index-abc12345.js.gz', 'gz-js'],
  ]) {
    writeFile(rootDir, rel, body);
  }
  return rootDir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('preparePackage Web Shell compression pruning for --host-runtime', () => {
  it('prunes .br companions while retaining .gz and originals for --host-runtime (npmDistribution: false)', () => {
    const rootDir = createPreparedFixture();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    preparePackage({
      rootDir,
      npmDistribution: false,
      requireNativeAudioCapture: false,
      // Base fixture (~20.3 KiB) + 20 KiB .br exceeds 30 KiB unless .br is pruned.
      maxPackageUnpackedBytes: 30_000,
    });

    for (const removed of [
      'dist/web-shell/index.html.br',
      'dist/web-shell/sw.js.br',
      'dist/web-shell/assets/index-abc12345.js.br',
    ]) {
      expect(existsSync(path.join(rootDir, removed))).toBe(false);
    }
    for (const kept of [
      'dist/web-shell/index.html',
      'dist/web-shell/index.html.gz',
      'dist/web-shell/sw.js',
      'dist/web-shell/sw.js.gz',
      'dist/web-shell/manifest.webmanifest',
      'dist/web-shell/assets/index-abc12345.js',
      'dist/web-shell/assets/index-abc12345.js.gz',
    ]) {
      expect(existsSync(path.join(rootDir, kept))).toBe(true);
    }
  });
});
