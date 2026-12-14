/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const sdkRoot = path.resolve(import.meta.dirname, '..', '..');
const protocolSrcRoot = path.resolve(sdkRoot, '..', 'sdk-protocol', 'src');
const protocolDistEventsDts = path.resolve(
  sdkRoot,
  '..',
  'sdk-protocol',
  'dist',
  'sdk-protocol',
  'src',
  'events.d.ts',
);

function collectProtocolSdkSpecifiers(dir: string): string[] {
  const found = new Set<string>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const spec of collectProtocolSdkSpecifiers(full)) {
        found.add(spec);
      }
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      const contents = fs.readFileSync(full, 'utf8');
      for (const { fileName } of ts.preProcessFile(contents, true, true)
        .importedFiles) {
        if (
          fileName === '@qwen-code/sdk' ||
          fileName.startsWith('@qwen-code/sdk/')
        ) {
          found.add(fileName);
        }
      }
    }
  }
  return [...found].sort();
}

describe('sdk-typescript composite reference build paths', () => {
  it('resolves every sdk-protocol back-reference to src/ so incremental tsc --build never hits TS5055', () => {
    const specifiers = collectProtocolSdkSpecifiers(protocolSrcRoot);
    expect(specifiers).toContain('@qwen-code/sdk/daemon/types');

    const refConfigPath = path.join(sdkRoot, 'tsconfig.reference.json');
    const raw = ts.readConfigFile(refConfigPath, ts.sys.readFile);
    expect(raw.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(
      raw.config,
      ts.sys,
      sdkRoot,
      undefined,
      refConfigPath,
    );
    expect(parsed.errors).toEqual([]);

    const srcPrefix = path.resolve(sdkRoot, 'src') + path.sep;
    for (const specifier of specifiers) {
      const resolved = ts.resolveModuleName(
        specifier,
        protocolDistEventsDts,
        parsed.options,
        ts.sys,
      );
      const file = resolved.resolvedModule?.resolvedFileName
        ? path.resolve(resolved.resolvedModule.resolvedFileName)
        : undefined;
      expect(file).toBeDefined();
      expect(file!.startsWith(srcPrefix)).toBe(true);
    }

    const mappedKeys = Object.keys(parsed.options.paths ?? {});
    expect(
      mappedKeys.some((key) => key.startsWith('@qwen-code/qwen-code-core')),
    ).toBe(false);
  });
});
