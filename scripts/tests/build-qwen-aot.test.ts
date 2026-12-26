/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBuildArgs, resolveTarget } from '../build-qwen-aot.ts';
import {
  collectAssets,
  digestFiles,
  isHarnessSource,
  LEGACY_CORE_PATCHES,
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

  it('fails when the text to replace is missing or not unique', () => {
    expect(patchOnce('a b c', 'b', '$&')).toBe('a $& c');
    expect(() => patchOnce('a c', 'b', 'x')).toThrow('exactly one');
    expect(() => patchOnce('b b', 'b', 'x')).toThrow('exactly one');
  });

  it('still finds what it replaces in packages/core', () => {
    for (const [file, ...edits] of LEGACY_CORE_PATCHES) {
      const source = readFileSync(file, 'utf8');
      for (const [from] of edits) patchOnce(source, from, '');
    }
  });

  it('gives files with other contents another digest', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-aot-test-'));
    try {
      const source = path.join(dir, 'rg');
      const digest = (contents: string) => {
        writeFileSync(source, contents);
        return digestFiles([['rg', source]]);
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
