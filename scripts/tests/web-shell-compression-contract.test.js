/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const buildSource = readFileSync(
  path.join(repoRoot, 'packages/web-shell/static-compression-build.ts'),
  'utf8',
);
const serveSource = readFileSync(
  path.join(repoRoot, 'packages/serve/src/web-shell-static.ts'),
  'utf8',
);

function extensionSet(source, name) {
  const match = source.match(
    new RegExp(`${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`),
  );
  expect(match).not.toBeNull();
  return [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
}

function numberConstant(source, name) {
  const match = source.match(new RegExp(`${name} = (\\d+)`));
  expect(match).not.toBeNull();
  return Number(match[1]);
}

function suffixMap(source, name) {
  const match = source.match(
    new RegExp(`${name}(?:\\s*:[^=]+)? = \\{([\\s\\S]*?)\\}`),
  );
  expect(match).not.toBeNull();
  const withoutComments = match[1]
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const entries = [
    ...withoutComments.matchAll(
      /(?:^|,)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))\s*:\s*'([^']+)'/g,
    ),
  ].map(([, single, double, bare, value]) => [single ?? double ?? bare, value]);
  expect(entries.length).toBeGreaterThan(0);
  const declaredKeys = (
    withoutComments.match(/(?:^|,)\s*(?:'[^']+'|"[^"]+"|[A-Za-z_]\w*)\s*:/g) ??
    []
  ).length;
  expect(entries.length).toBe(declaredKeys);
  return Object.fromEntries(entries);
}

describe('Web Shell build/serve compression contract parity', () => {
  it('keeps compressible extensions identical in the build plugin and serve negotiation', () => {
    expect(extensionSet(buildSource, 'COMPRESSIBLE_EXTENSIONS')).toEqual(
      extensionSet(serveSource, 'NEGOTIABLE_STATIC_EXTENSIONS'),
    );
  });

  it('keeps companion file suffixes identical in the build plugin and serve negotiation', () => {
    expect(suffixMap(buildSource, 'COMPANION_SUFFIXES')).toEqual(
      suffixMap(serveSource, 'ENCODING_FILE_SUFFIX'),
    );
    expect(buildSource).toContain('${filePath}${COMPANION_SUFFIXES.br}');
    expect(buildSource).toContain('${filePath}${COMPANION_SUFFIXES.gzip}');
  });

  it('extracts suffix maps past comments containing URLs or comment markers', () => {
    const blockCommentUrl = `export const COMPANION_SUFFIXES = {
  /* see https://example.com/suffixes for naming */
  br: '.br',
  gzip: '.gz',
} as const;`;
    expect(suffixMap(blockCommentUrl, 'COMPANION_SUFFIXES')).toEqual({
      br: '.br',
      gzip: '.gz',
    });

    const lineCommentMarkers = `const ENCODING_FILE_SUFFIX: Record<string, string> = {
  // see https://example.com/suffixes /* note */
  br: '.br',
  gzip: '.gz',
};`;
    expect(suffixMap(lineCommentMarkers, 'ENCODING_FILE_SUFFIX')).toEqual({
      br: '.br',
      gzip: '.gz',
    });
  });

  it('keeps the minimum compression size and managed HTML Brotli quality in sync', () => {
    expect(
      numberConstant(serveSource, 'MANAGED_INDEX_COMPRESS_MIN_BYTES'),
    ).toBe(numberConstant(buildSource, 'MIN_COMPRESS_BYTES'));
    expect(numberConstant(serveSource, 'MANAGED_INDEX_BROTLI_QUALITY')).toBe(
      numberConstant(buildSource, 'DEFAULT_BROTLI_QUALITY'),
    );
  });
});
