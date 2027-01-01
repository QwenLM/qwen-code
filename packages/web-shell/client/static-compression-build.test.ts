/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { build, type ConfigEnv, type Plugin, type UserConfig } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compressStaticAssets,
  isCompressibleAssetPath,
  MIN_COMPRESS_BYTES,
  staticCompression,
} from '../static-compression-build';
import viteConfig from '../vite.config';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), 'web-shell-compress-')),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('isCompressibleAssetPath', () => {
  it.each([
    'assets/index-abc12345.js',
    'assets/worker.mjs',
    'assets/index-abc12345.css',
    'index.html',
    'assets/icon.svg',
    'assets/data.json',
    'manifest.webmanifest',
    'assets/onig.wasm',
    'ASSETS/UPPER.JS',
  ])('accepts compressible asset %s', (filePath) => {
    expect(isCompressibleAssetPath(filePath)).toBe(true);
  });

  it.each([
    'assets/icon-192.png',
    'assets/photo.jpg',
    'assets/photo.webp',
    'assets/font.woff2',
    'assets/index-abc12345.js.br',
    'assets/index-abc12345.js.gz',
    'assets/map.js.map',
  ])('skips pre-compressed or non-target asset %s', (filePath) => {
    expect(isCompressibleAssetPath(filePath)).toBe(false);
  });
});

describe('compressStaticAssets', () => {
  it('writes lossless .br and .gz companions for compressible assets >= 1024 bytes', async () => {
    const dir = await createTempDir();
    const assetsDir = join(dir, 'assets');
    await mkdir(assetsDir, { recursive: true });

    const jsBody = Buffer.from(
      `export const payload = ${JSON.stringify('repeat-me-'.repeat(400))};\n`,
    );
    const cssBody = Buffer.from(
      `.web-shell-rule { color: var(--foreground); }\n`.repeat(80),
    );
    const htmlBody = Buffer.from(
      `<!doctype html><html><body>${'<p>hello</p>'.repeat(120)}</body></html>`,
    );
    const wasmBody = Buffer.concat([
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      Buffer.alloc(4096, 0x41),
    ]);
    const tinyBody = Buffer.from('export const tiny = 1;\n');
    const pngBody = Buffer.alloc(4096, 0x89);

    await writeFile(join(assetsDir, 'index-abc12345.js'), jsBody);
    await writeFile(join(assetsDir, 'index-abc12345.css'), cssBody);
    await writeFile(join(dir, 'index.html'), htmlBody);
    await writeFile(join(assetsDir, 'engine.wasm'), wasmBody);
    await writeFile(join(assetsDir, 'tiny.js'), tinyBody);
    await writeFile(join(assetsDir, 'icon-192.png'), pngBody);

    const stats = await compressStaticAssets(dir);

    expect(stats.scanned).toBe(5);
    expect(stats.skippedSmall).toBe(1);
    expect(stats.brotliWritten).toBe(4);
    expect(stats.gzipWritten).toBe(4);

    for (const [relPath, expected] of [
      ['assets/index-abc12345.js', jsBody],
      ['assets/index-abc12345.css', cssBody],
      ['index.html', htmlBody],
      ['assets/engine.wasm', wasmBody],
    ] as const) {
      const fullPath = join(dir, relPath);
      const br = await readFile(`${fullPath}.br`);
      const gz = await readFile(`${fullPath}.gz`);
      expect(br.byteLength).toBeLessThan(expected.byteLength);
      expect(gz.byteLength).toBeLessThan(expected.byteLength);
      expect(brotliDecompressSync(br)).toEqual(expected);
      expect(gunzipSync(gz)).toEqual(expected);
    }

    expect(existsSync(join(assetsDir, 'tiny.js.br'))).toBe(false);
    expect(existsSync(join(assetsDir, 'tiny.js.gz'))).toBe(false);
    expect(existsSync(join(assetsDir, 'icon-192.png.br'))).toBe(false);
    expect(existsSync(join(assetsDir, 'icon-192.png.gz'))).toBe(false);
  });

  it('skips companion files when compressed output is not strictly smaller', async () => {
    const dir = await createTempDir();
    // High-entropy random bytes expand under both brotli and gzip framing.
    const incompressible = randomBytes(MIN_COMPRESS_BYTES * 2);
    const target = join(dir, 'entropy.wasm');
    await writeFile(target, incompressible);

    const stats = await compressStaticAssets(dir);

    expect(stats.scanned).toBe(1);
    expect(stats.brotliWritten).toBe(0);
    expect(stats.gzipWritten).toBe(0);
    expect(existsSync(`${target}.br`)).toBe(false);
    expect(existsSync(`${target}.gz`)).toBe(false);
  });

  it('does not follow symlinks or double-compress existing .br/.gz files', async () => {
    const dir = await createTempDir();
    const outsideDir = await createTempDir();
    const outsideFile = join(outsideDir, 'secret.js');
    await writeFile(outsideFile, 'const x = 1;\n'.repeat(200));
    await symlink(outsideFile, join(dir, 'linked.js'));

    const existing = join(dir, 'bundle.js');
    await writeFile(existing, 'export const a = 1;\n'.repeat(200));
    await writeFile(`${existing}.br`, Buffer.from('stale-or-existing'));

    await compressStaticAssets(dir);

    expect(existsSync(join(dir, 'linked.js.br'))).toBe(false);
    expect(existsSync(join(dir, 'linked.js.gz'))).toBe(false);
    expect(existsSync(`${existing}.br.br`)).toBe(false);
    expect(existsSync(`${existing}.br.gz`)).toBe(false);
    expect(existsSync(`${existing}.gz.br`)).toBe(false);
    expect(existsSync(`${existing}.gz.gz`)).toBe(false);
  });

  it('returns empty stats when the output directory does not exist', async () => {
    const dir = await createTempDir();
    const stats = await compressStaticAssets(join(dir, 'missing'));
    expect(stats).toEqual({
      scanned: 0,
      brotliWritten: 0,
      gzipWritten: 0,
      skippedSmall: 0,
    });
  });
});

describe('staticCompression Vite plugin', () => {
  it('compresses emitted Vite build output and skips write: false builds', async () => {
    const projectDir = await createTempDir();
    const entryPath = join(projectDir, 'entry.js');
    await writeFile(
      entryPath,
      `export const banner = ${JSON.stringify('qwen-web-shell-'.repeat(300))};\nconsole.log(banner);\n`,
    );
    await writeFile(
      join(projectDir, 'index.html'),
      `<!doctype html><html><head><title>Test</title></head><body><script type="module" src="/entry.js"></script>${'<!-- pad -->'.repeat(120)}</body></html>`,
    );

    const outDir = join(projectDir, 'dist');
    await build({
      configFile: false,
      root: projectDir,
      logLevel: 'silent',
      plugins: [staticCompression()],
      build: { outDir, emptyOutDir: true },
    });

    expect(existsSync(join(outDir, 'index.html.br'))).toBe(true);
    expect(existsSync(join(outDir, 'index.html.gz'))).toBe(true);
    const emittedAssets = await readdir(join(outDir, 'assets'));
    const entryJs = emittedAssets.find(
      (name) => name.startsWith('index-') && name.endsWith('.js'),
    );
    expect(entryJs).toBeDefined();
    expect(emittedAssets).toContain(`${entryJs}.br`);
    expect(emittedAssets).toContain(`${entryJs}.gz`);

    // Pre-seed dryOutDir with a compressible asset above MIN_COMPRESS_BYTES so
    // the test genuinely fails if the `config.build.write !== false` guard is
    // removed (an empty/missing dryOutDir would pass vacuously via ENOENT).
    const dryOutDir = join(projectDir, 'dry-dist');
    await mkdir(dryOutDir, { recursive: true });
    const seededDryAsset = join(dryOutDir, 'old-abc12345.js');
    await writeFile(seededDryAsset, 'export const stale = 1;\n'.repeat(100));
    await build({
      configFile: false,
      root: projectDir,
      logLevel: 'silent',
      plugins: [staticCompression()],
      build: { outDir: dryOutDir, write: false },
    });

    expect(existsSync(seededDryAsset)).toBe(true);
    expect(existsSync(`${seededDryAsset}.br`)).toBe(false);
    expect(existsSync(`${seededDryAsset}.gz`)).toBe(false);
  });

  it('is enabled in vite.config.ts for build commands unless QWEN_CI_TEST_TREE=1, and never for dev serve', () => {
    const factory = viteConfig as (env: ConfigEnv) => UserConfig;
    const flattenPlugins = (config: UserConfig): Plugin[] =>
      (config.plugins ?? [])
        .flat(Infinity)
        .filter((p): p is Plugin => Boolean(p && typeof p === 'object'));

    const previous = process.env['QWEN_CI_TEST_TREE'];
    try {
      delete process.env['QWEN_CI_TEST_TREE'];
      const buildPlugins = flattenPlugins(
        factory({
          command: 'build',
          mode: 'production',
          isSsrBuild: false,
          isPreview: false,
        }),
      );
      const servePlugins = flattenPlugins(
        factory({
          command: 'serve',
          mode: 'development',
          isSsrBuild: false,
          isPreview: false,
        }),
      );

      const buildPlugin = buildPlugins.find(
        (plugin) => plugin.name === 'web-shell-static-compression',
      );
      expect(buildPlugin).toBeDefined();
      expect(buildPlugin?.apply).toBe('build');
      expect(
        servePlugins.some(
          (plugin) => plugin.name === 'web-shell-static-compression',
        ),
      ).toBe(false);

      process.env['QWEN_CI_TEST_TREE'] = '1';
      const ciTestTreeBuildPlugins = flattenPlugins(
        factory({
          command: 'build',
          mode: 'production',
          isSsrBuild: false,
          isPreview: false,
        }),
      );
      expect(
        ciTestTreeBuildPlugins.some(
          (plugin) => plugin.name === 'web-shell-static-compression',
        ),
      ).toBe(false);

      process.env['QWEN_CI_TEST_TREE'] = '0';
      const nonMatchingEnvBuildPlugins = flattenPlugins(
        factory({
          command: 'build',
          mode: 'production',
          isSsrBuild: false,
          isPreview: false,
        }),
      );
      expect(
        nonMatchingEnvBuildPlugins.some(
          (plugin) => plugin.name === 'web-shell-static-compression',
        ),
      ).toBe(true);
    } finally {
      if (previous === undefined) {
        delete process.env['QWEN_CI_TEST_TREE'];
      } else {
        process.env['QWEN_CI_TEST_TREE'] = previous;
      }
    }
  });
});
