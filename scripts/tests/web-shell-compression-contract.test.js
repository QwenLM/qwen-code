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

function objectBody(source, name) {
  const header = source.match(new RegExp(`${name}(?:\\s*:[^=]+)? = \\{`));
  expect(header).not.toBeNull();
  let i = header.index + header[0].length;
  let depth = 1;
  let body = '';
  while (i < source.length && depth > 0) {
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      expect(end).not.toBe(-1);
      i = end + 2;
      body += ' ';
      continue;
    }
    if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i + 2);
      i = end === -1 ? source.length : end;
      body += ' ';
      continue;
    }
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
    body += ch;
    i += 1;
  }
  expect(depth).toBe(0);
  return body;
}

function suffixMap(source, name) {
  const withoutComments = objectBody(source, name);
  const entries = [
    ...withoutComments.matchAll(
      /(?:^|,)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))\s*:\s*'([^']+)'/g,
    ),
  ].map(([, single, double, bare, value]) => [single ?? double ?? bare, value]);
  expect(entries.length).toBeGreaterThan(0);
  const declaredKeys = (
    withoutComments.match(
      /(?:^|,)\s*(?:'[^']+'|"[^"]+"|[A-Za-z_]\w*|\[[^\]\n]+\])\s*:/g,
    ) ?? []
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

  it('extracts suffix maps past comments containing braces', () => {
    const blockCommentBraces = `export const COMPANION_SUFFIXES = {
  /* map { br, gzip } naming */
  br: '.br',
  gzip: '.gz',
} as const;`;
    expect(suffixMap(blockCommentBraces, 'COMPANION_SUFFIXES')).toEqual({
      br: '.br',
      gzip: '.gz',
    });

    const lineCommentBraces = `const ENCODING_FILE_SUFFIX: Record<string, string> = {
  // map { br, gzip }
  br: '.br',
  gzip: '.gz',
};`;
    expect(suffixMap(lineCommentBraces, 'ENCODING_FILE_SUFFIX')).toEqual({
      br: '.br',
      gzip: '.gz',
    });
  });

  it('rejects suffix entries that are not plain literal keys and values', () => {
    const computedKey = `export const COMPANION_SUFFIXES = {
  [ZSTD_KEY]: '.zst',
  br: '.br',
  gzip: '.gz',
} as const;`;
    expect(() => suffixMap(computedKey, 'COMPANION_SUFFIXES')).toThrow();

    const identifierValue = `export const COMPANION_SUFFIXES = {
  br: '.br',
  gzip: '.gz',
  zstd: ZSTD_SUFFIX,
} as const;`;
    expect(() => suffixMap(identifierValue, 'COMPANION_SUFFIXES')).toThrow();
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
