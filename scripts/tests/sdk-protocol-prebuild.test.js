/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function readJson(relPath) {
  return JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8'));
}

function parseTsConfigJsonc(fileName, text) {
  const { config, error } = ts.parseConfigFileTextToJson(fileName, text);
  if (error) {
    throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  }
  return config;
}

function walkTsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

describe('sdk-typescript prebuild and cached declaration reference build', () => {
  it('runs sdk-protocol build only when its emitted declaration is missing or stale', () => {
    const sdkPkg = readJson('packages/sdk-typescript/package.json');
    const prebuild = sdkPkg.scripts?.prebuild;
    expect(typeof prebuild).toBe('string');

    const root = mkdtempSync(join(tmpdir(), 'sdk-prebuild-guard-'));
    try {
      const sdkDir = join(root, 'sdk-typescript');
      const protoDir = join(root, 'sdk-protocol');
      const srcDir = join(protoDir, 'src');
      const nestedSrcDir = join(srcDir, 'ui');
      const declPath = join(
        protoDir,
        'dist',
        'sdk-protocol',
        'src',
        'index.d.ts',
      );
      const markerPath = join(protoDir, 'built.marker');
      mkdirSync(sdkDir, { recursive: true });
      mkdirSync(nestedSrcDir, { recursive: true });
      writeFileSync(
        join(protoDir, 'package.json'),
        JSON.stringify({
          name: '@qwen-code/sdk-protocol',
          private: true,
          scripts: {
            build:
              "node -e \"const fs=require('node:fs');fs.writeFileSync('built.marker','1')\"",
          },
        }),
      );

      const srcIndex = join(srcDir, 'index.ts');
      const srcNested = join(nestedSrcDir, 'types.ts');
      writeFileSync(srcIndex, 'export const v = 1;\n');
      writeFileSync(srcNested, 'export type T = 1;\n');

      // Arm 1: dist declaration exists and is newer than every src/*.ts ->
      // prebuild is a no-op (no duplicate concurrent compile during pnpm -r).
      mkdirSync(join(protoDir, 'dist', 'sdk-protocol', 'src'), {
        recursive: true,
      });
      writeFileSync(declPath, 'export const v = 1;\n');
      const oldTime = new Date(Date.now() - 10_000);
      const freshTime = new Date(Date.now() - 2_000);
      utimesSync(srcIndex, oldTime, oldTime);
      utimesSync(srcNested, oldTime, oldTime);
      utimesSync(declPath, freshTime, freshTime);

      const skipRun = spawnSync(prebuild, {
        cwd: sdkDir,
        encoding: 'utf8',
        shell: true,
      });
      expect(skipRun.status, skipRun.stderr).toBe(0);
      expect(existsSync(markerPath)).toBe(false);

      // Arm 2: dist declaration missing (fresh checkout or post-clean) ->
      // prebuild falls back to building sdk-protocol.
      rmSync(join(protoDir, 'dist'), { recursive: true, force: true });
      const missingRun = spawnSync(prebuild, {
        cwd: sdkDir,
        encoding: 'utf8',
        shell: true,
      });
      expect(missingRun.status, missingRun.stderr).toBe(0);
      expect(existsSync(markerPath)).toBe(true);

      // Arm 3: dist declaration exists but a nested protocol source is newer ->
      // prebuild rebuilds sdk-protocol instead of inlining stale declarations.
      rmSync(markerPath, { force: true });
      mkdirSync(join(protoDir, 'dist', 'sdk-protocol', 'src'), {
        recursive: true,
      });
      writeFileSync(declPath, 'export const v = 1;\n');
      utimesSync(declPath, oldTime, oldTime);
      const newerTime = new Date(Date.now() + 2_000);
      writeFileSync(srcNested, 'export type T = 2;\n');
      utimesSync(srcNested, newerTime, newerTime);

      const staleRun = spawnSync(prebuild, {
        cwd: sdkDir,
        encoding: 'utf8',
        shell: true,
      });
      expect(staleRun.status, staleRun.stderr).toBe(0);
      expect(existsSync(markerPath)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('parses JSONC tsconfigs containing both block and trailing comments', () => {
    const sample = `{
      /* Emit */
      "compilerOptions": {
        "paths": {
          "@qwen-code/sdk/daemon/types": ["./src/daemon/types.ts"] // keep src<->dist 1:1
        }
      }
    }`;
    const parsed = parseTsConfigJsonc('tsconfig.sample.json', sample);
    expect(
      parsed.compilerOptions?.paths?.['@qwen-code/sdk/daemon/types'],
    ).toEqual(['./src/daemon/types.ts']);
  });

  it('covers every protocol SDK back-reference in tsconfig.build paths and keeps types-sync out of tsconfig.reference', () => {
    const sdkRoot = join(REPO_ROOT, 'packages/sdk-typescript');
    const buildConfigPath = join(sdkRoot, 'tsconfig.build.json');
    const buildConfig = parseTsConfigJsonc(
      buildConfigPath,
      readFileSync(buildConfigPath, 'utf8'),
    );
    const buildPaths = buildConfig.compilerOptions?.paths ?? {};

    // Structural check: every `@qwen-code/sdk/...` specifier imported anywhere
    // under packages/sdk-protocol/src must map back to a real SDK source file
    // in tsconfig.build.json so cached reference builds never resolve into dist/.
    const sdkSpecifierRe =
      /(?:from\s+|import\s*\(\s*)(['"])(@qwen-code\/sdk(?:\/[^'"]+)?)\1/g;
    const backRefs = new Set();
    for (const file of walkTsFiles(
      join(REPO_ROOT, 'packages/sdk-protocol/src'),
    )) {
      const content = readFileSync(file, 'utf8');
      for (const match of content.matchAll(sdkSpecifierRe)) {
        backRefs.add(match[2]);
      }
    }
    expect(backRefs.size).toBeGreaterThan(0);
    for (const specifier of backRefs) {
      const targets = buildPaths[specifier];
      expect(
        Array.isArray(targets) && targets.length > 0,
        `Missing tsconfig.build.json paths mapping for protocol back-reference "${specifier}"`,
      ).toBe(true);
      for (const target of targets) {
        expect(existsSync(resolve(sdkRoot, target))).toBe(true);
      }
    }

    // Compiler-parsed check: resolve tsconfig.reference.json through TypeScript
    // itself and confirm src/daemon/types-sync.ts is neither in the root file
    // list nor transitively imported by any SDK source file.
    const refConfigPath = join(sdkRoot, 'tsconfig.reference.json');
    const refRaw = ts.readConfigFile(refConfigPath, ts.sys.readFile);
    expect(refRaw.error).toBeUndefined();
    const parsedRef = ts.parseJsonConfigFileContent(
      refRaw.config,
      ts.sys,
      sdkRoot,
    );
    expect(parsedRef.errors).toEqual([]);
    const typesSyncPath = resolve(sdkRoot, 'src/daemon/types-sync.ts');
    expect(parsedRef.fileNames.map((f) => resolve(f))).not.toContain(
      typesSyncPath,
    );
    for (const srcFile of walkTsFiles(join(sdkRoot, 'src'))) {
      if (resolve(srcFile) === typesSyncPath) continue;
      expect(readFileSync(srcFile, 'utf8')).not.toMatch(
        /from\s+['"][^'"]*types-sync(?:\.js)?['"]/,
      );
    }
  });
});
