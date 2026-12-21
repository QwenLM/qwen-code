/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { Plugin } from 'vite';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

// Keep in sync with NEGOTIABLE_STATIC_EXTENSIONS, ENCODING_FILE_SUFFIX,
// MANAGED_INDEX_COMPRESS_MIN_BYTES and MANAGED_INDEX_BROTLI_QUALITY in
// packages/cli/src/serve/web-shell-static.ts
// (parity guarded by scripts/tests/web-shell-compression-contract.test.js).
export const COMPRESSIBLE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.html',
  '.svg',
  '.json',
  '.webmanifest',
  '.wasm',
]);

export const COMPANION_SUFFIXES = {
  br: '.br',
  gzip: '.gz',
} as const;

export const MIN_COMPRESS_BYTES = 1024;
export const DEFAULT_BROTLI_QUALITY = 6;

export interface StaticCompressionOptions {
  /** Skip files smaller than this many bytes. Defaults to 1024. */
  minBytes?: number;
  /** Brotli quality level (0-11). Defaults to 6. */
  brotliQuality?: number;
  /** Gzip compression level (0-9). Defaults to Z_BEST_COMPRESSION (9). */
  gzipLevel?: number;
  /** Max files compressed concurrently. */
  concurrency?: number;
}

export interface StaticCompressionResult {
  scanned: number;
  brotliWritten: number;
  gzipWritten: number;
  skippedSmall: number;
}

export function isCompressibleAssetPath(filePath: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

async function collectCompressibleFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && isCompressibleAssetPath(fullPath)) {
        files.push(fullPath);
      }
    }
  };
  await walk(rootDir);
  return files;
}

async function compressSingleFile(
  filePath: string,
  options: Required<
    Pick<StaticCompressionOptions, 'minBytes' | 'brotliQuality' | 'gzipLevel'>
  >,
): Promise<{ br: boolean; gz: boolean; small: boolean }> {
  const raw = await readFile(filePath);
  if (raw.byteLength < options.minBytes) {
    return { br: false, gz: false, small: true };
  }
  const ext = extname(filePath).toLowerCase();
  const brotliMode =
    ext === '.wasm'
      ? zlibConstants.BROTLI_MODE_GENERIC
      : zlibConstants.BROTLI_MODE_TEXT;
  const [brBuf, gzBuf] = await Promise.all([
    brotliCompressAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: brotliMode,
        [zlibConstants.BROTLI_PARAM_QUALITY]: options.brotliQuality,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    }),
    gzipAsync(raw, { level: options.gzipLevel }),
  ]);

  const writes: Array<Promise<void>> = [];
  let br = false;
  let gz = false;
  if (brBuf.byteLength < raw.byteLength) {
    br = true;
    writes.push(writeFile(`${filePath}${COMPANION_SUFFIXES.br}`, brBuf));
  }
  if (gzBuf.byteLength < raw.byteLength) {
    gz = true;
    writes.push(writeFile(`${filePath}${COMPANION_SUFFIXES.gzip}`, gzBuf));
  }
  if (writes.length > 0) {
    await Promise.all(writes);
  }
  return { br, gz, small: false };
}

export async function compressStaticAssets(
  outDir: string,
  options: StaticCompressionOptions = {},
): Promise<StaticCompressionResult> {
  const minBytes = options.minBytes ?? MIN_COMPRESS_BYTES;
  const brotliQuality = options.brotliQuality ?? DEFAULT_BROTLI_QUALITY;
  const gzipLevel = options.gzipLevel ?? zlibConstants.Z_BEST_COMPRESSION;
  const defaultConcurrency = Math.min(8, Math.max(2, availableParallelism()));
  const concurrency = Math.max(1, options.concurrency ?? defaultConcurrency);

  const files = await collectCompressibleFiles(outDir);
  const result: StaticCompressionResult = {
    scanned: files.length,
    brotliWritten: 0,
    gzipWritten: 0,
    skippedSmall: 0,
  };
  if (files.length === 0) return result;

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < files.length) {
      const filePath = files[cursor++];
      if (!filePath) break;
      const outcome = await compressSingleFile(filePath, {
        minBytes,
        brotliQuality,
        gzipLevel,
      });
      if (outcome.small) result.skippedSmall += 1;
      if (outcome.br) result.brotliWritten += 1;
      if (outcome.gz) result.gzipWritten += 1;
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, files.length) }, () => worker()),
  );
  return result;
}

export function staticCompression(
  options: StaticCompressionOptions = {},
): Plugin {
  let outDir = '';
  let enabled = false;
  return {
    name: 'web-shell-static-compression',
    apply: 'build',
    configResolved(config) {
      enabled = config.command === 'build' && config.build.write !== false;
      outDir = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      if (!enabled || !outDir) return;
      await compressStaticAssets(outDir, options);
    },
  };
}
