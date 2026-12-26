/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseBuildArgs, resolveTarget } from '../build-qwen-aot.ts';
import {
  collectAssets,
  collectNatives,
  createPlugin,
  digestFiles,
  findPackage,
  isHarnessSource,
  LEGACY_CORE_PATCHES,
  patchOnce,
} from '../lib/qwen-aot-compile.ts';
import { packageOf, thirdPartyNotices } from '../lib/qwen-aot-notices.ts';

const harness = path.resolve(__dirname, '../../packages/harness');

describe('build-qwen-aot', () => {
  it('requires a semantic version and an output path', () => {
    expect(
      parseBuildArgs(['--version', '1.0.0-beta.1', '--outfile', '/tmp/qwen']),
    ).toEqual({ version: '1.0.0-beta.1', outfile: path.resolve('/tmp/qwen') });
    expect(
      parseBuildArgs([
        ...['--version', '1.0.0-beta.1', '--outfile', 'qwen'],
        ...['--notices', 'notices.txt'],
      ]).notices,
    ).toBe(path.resolve('notices.txt'));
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

describe('qwen-aot-notices', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-aot-notices-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const install = (name: string, license?: string | null, files = {}) => {
    const target = path.join(dir, 'node_modules', name);
    mkdirSync(target, { recursive: true });
    const manifest = JSON.stringify({ name, version: '1.0.0', license });
    const all = { 'package.json': manifest, 'index.js': '', ...files };
    for (const [file, contents] of Object.entries(all)) {
      writeFileSync(path.join(target, file), contents);
    }
    return path.join(target, 'index.js');
  };

  it('finds the package a file belongs to', () => {
    expect(packageOf('/a/node_modules/b/lib/c.js')).toBe('/a/node_modules/b');
    expect(packageOf('/a/node_modules/b/node_modules/@c/d/e.js')).toBe(
      '/a/node_modules/b/node_modules/@c/d',
    );
    expect(packageOf('/a/src/b.js')).toBeUndefined();
  });

  it('collects the license of each package once, and of what is no package', () => {
    const files = [
      install('b', 'MIT', { LICENSE: 'license of b', 'NOTICE.txt': 'notice' }),
      install('a', 'ISC', { 'license.md': 'license of a' }),
      install('saxes', 'ISC'),
    ];
    const text = thirdPartyNotices([...files, ...files, '/x/y.js'], '1.5.0');
    const title = /^={80}\n(Bun|ripgrep|PDFium|Ink|Web Shell|\S+@1\.0\.0)\b/gm;
    expect([...text.matchAll(title)].map((match) => match[1])).toEqual([
      ...['Bun', 'ripgrep', 'PDFium', 'Ink'],
      ...['a@1.0.0', 'b@1.0.0', 'saxes@1.0.0', 'Web Shell'],
    ]);
    expect(text).toContain('license of b\n\nnotice');
    expect(text).toContain('Copyright (c) Contributors');
    expect(text).toContain('Copyright (c) Isaac Z. Schlueter');
  });

  it('fails for a package without a license file that is not known', () => {
    expect(() => thirdPartyNotices([install('c', 'MIT')], '1.5.0')).toThrow(
      'c@1.0.0 (MIT) has no license file',
    );
    for (const license of [undefined, null]) {
      expect(() => thirdPartyNotices([install('c', license)], '1.5.0')).toThrow(
        'c@1.0.0 (no license declared) has no license file',
      );
    }
    // Known, but under another license.
    expect(() => thirdPartyNotices([install('saxes', 'MIT')], '1.5.0')).toThrow(
      'saxes@1.0.0 (MIT) has no license file',
    );
  });

  it('adds the LGPL to libvips, which only names it', () => {
    const file = install('@img/sharp-libvips-linux-x64', 'LGPL-3.0-or-later', {
      'README.md': 'linked libraries',
    });
    const text = thirdPartyNotices([file], '1.5.0');
    expect(text).toContain('linked libraries');
    expect(text).toMatch(/GNU LESSER GENERAL PUBLIC LICENSE\n +Version 3/);
    expect(text).toMatch(/ GNU GENERAL PUBLIC LICENSE\n +Version 3/);
  });

  it('knows the clipboard package of every platform', () => {
    const file = install('@crosscopy/clipboard-darwin-arm64', 'MIT');
    expect(thirdPartyNotices([file], '1.5.0')).toContain('(c) CrossCopy');
  });

  it('records what the compiler loads from node_modules', () => {
    type OnLoad = Parameters<
      Parameters<ReturnType<typeof createPlugin>['setup']>[0]['onLoad']
    >;
    const hooks: OnLoad[] = [];
    const loaded = new Set<string>();
    createPlugin(new Map(), loaded).setup({
      onResolve: () => {},
      onLoad: (...hook) => void hooks.push(hook),
    });
    const load = (file: string, namespace?: string) => {
      for (const [options, callback] of hooks) {
        if (options.namespace !== namespace || !options.filter.test(file)) {
          continue;
        }
        const result = callback({ path: file });
        if (result) return result;
      }
      return undefined;
    };
    const wasm = install('w', 'MIT');
    expect(load('/a/node_modules/b/c.js')).toBeUndefined();
    expect(load(wasm, 'wasm-binary')).toBeDefined();
    expect([...loaded]).toEqual(['/a/node_modules/b/c.js', wasm]);
  });

  it('has the license of the pinned Bun', () => {
    const script = readFileSync(
      path.join(__dirname, '../build-qwen-aot.ts'),
      'utf8',
    );
    const [, version] = /BUN_VERSION = '([^']+)'/.exec(script)!;
    expect(thirdPartyNotices([], version!)).toContain('JavaScriptCore');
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
    // The daemon loads this file; the version of the kernel has it elsewhere.
    const pty = `node_modules/@lydell/node-pty-${target}`;
    expect(natives.has(`${pty}/prebuilds/${target}/pty.node`)).toBe(true);
    for (const name of [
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
