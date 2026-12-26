/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBuildArgs, resolveTarget } from '../build-qwen-aot.ts';
import {
  collectAssets,
  collectNatives,
  digestNatives,
  findPackage,
  isHarnessSource,
  patchOnce,
} from '../lib/qwen-aot-compile.ts';

const harness = path.resolve(__dirname, '../../packages/harness');

describe('build-qwen-aot', () => {
  it('requires a semantic version and an output path', () => {
    expect(
      parseBuildArgs(['--version', '1.0.0-beta.1', '--outfile', '/tmp/qwen']),
    ).toEqual({ version: '1.0.0-beta.1', outfile: path.resolve('/tmp/qwen') });
    expect(() => parseBuildArgs(['--version', '1.0.0'])).toThrow('Usage');
    expect(() =>
      parseBuildArgs(['--version', 'v1.0.0', '--outfile', 'qwen']),
    ).toThrow('Not a semantic version');
  });

  it.skipIf(process.platform === 'win32')(
    'runs when it is started through a symlink',
    () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-aot-test-'));
      try {
        const link = path.join(dir, 'repo');
        symlinkSync(path.resolve(__dirname, '../..'), link);
        const result = spawnSync(
          process.execPath,
          ['--import', 'tsx', path.join(link, 'scripts/build-qwen-aot.ts')],
          { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8' },
        );
        expect(result.stderr).toContain('Usage: build-qwen-aot.ts');
        expect(result.status).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['darwin', 'arm64', false],
    ['linux', 'x64', true],
    ['linux', 'arm64', true],
  ])('builds on %s-%s', (platform, arch, isGlibc) => {
    expect(resolveTarget(platform, arch, isGlibc)).toBe(`${platform}-${arch}`);
  });

  it.each([
    ['darwin', 'x64', false],
    ['win32', 'x64', false],
    ['linux', 'x64', false],
  ])('refuses %s-%s with glibc %s', (platform, arch, isGlibc) => {
    expect(() => resolveTarget(platform, arch, isGlibc)).toThrow(/support/);
  });
});

describe('qwen-aot-compile', () => {
  it('keys the assets by the paths the kernel looks up', () => {
    const assets = collectAssets();
    for (const source of assets.values()) expect(existsSync(source)).toBe(true);
    const read = (file: string) =>
      readFileSync(path.join(harness, 'core/src', file), 'utf8');
    const [, skills] = /BUILTIN_REPO_PREFIX = '([^']+)'/.exec(
      read('skills/skillManager.ts'),
    )!;
    const [, pdfium] = /'(packages\/[^']+\.wasm)'/.exec(
      read('utils/pdfProcess.ts'),
    )!;
    expect([...assets.keys()]).toEqual(
      expect.arrayContaining([`${skills}/skill-creator/SKILL.md`, pdfium]),
    );
  });

  it.runIf(
    ['darwin-arm64', 'linux-arm64', 'linux-x64'].includes(
      `${process.platform}-${process.arch}`,
    ),
  )('collects the native files under the paths they are loaded from', () => {
    const target = `${process.platform}-${process.arch}`;
    const natives = collectNatives(target);
    for (const { source } of natives.values()) {
      expect(existsSync(source)).toBe(true);
    }
    // The kernel looks for ripgrep by architecture first.
    const rg = `vendor/ripgrep/${process.arch}-${process.platform}/rg`;
    expect(natives.get(rg)?.mode).toBe(0o755);
    for (const name of [
      '@lydell/node-pty',
      `@lydell/node-pty-${target}`,
      `@img/sharp-${target}`,
      `@img/sharp-libvips-${target}`,
      '@silvia-odwyer/photon-node',
      ...(process.platform === 'darwin'
        ? ['@crosscopy/clipboard', `@crosscopy/clipboard-${target}`]
        : []),
    ]) {
      expect(natives.has(`node_modules/${name}/package.json`), name).toBe(true);
    }
  });

  it('fails when a package is not installed', () => {
    expect(() => findPackage('@qwen-code/no-such-package', harness)).toThrow(
      'is not installed',
    );
  });

  it('fails when the text to replace is missing or not unique', () => {
    expect(patchOnce('a b c', 'b', '$&')).toBe('a $& c');
    expect(() => patchOnce('a c', 'b', 'x')).toThrow('exactly one');
    expect(() => patchOnce('b b', 'b', 'x')).toThrow('exactly one');
  });

  it('gives native files with other contents another digest', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-aot-test-'));
    try {
      const source = path.join(dir, 'rg');
      const digest = (contents: string) => {
        writeFileSync(source, contents);
        return digestNatives(new Map([['rg', { source, mode: 0o755 }]]));
      };
      const first = digest('a');
      expect(digest('b')).not.toBe(first);
      expect(digest('a')).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tells harness sources from what may be bundled', () => {
    expect(isHarnessSource(path.join(harness, 'core/src/index.ts'))).toBe(true);
    expect(isHarnessSource(path.join(harness, 'core/index.ts'))).toBe(true);
    expect(isHarnessSource(path.join(harness, 'cli/dist/index.js'))).toBe(
      false,
    );
    expect(
      isHarnessSource(path.join(harness, 'cli/node_modules/zod/index.js')),
    ).toBe(false);
    expect(isHarnessSource(path.join(harness, '../qwen/src/main.ts'))).toBe(
      false,
    );
  });
});
