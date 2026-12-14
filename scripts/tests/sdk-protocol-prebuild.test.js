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
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function readJson(relPath) {
  return JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8'));
}

function stripJsonComments(raw) {
  return raw.replace(/^\s*\/\/.*$/gm, '');
}

describe('sdk-typescript prebuild and cached declaration reference build', () => {
  it('runs sdk-protocol build only when its emitted declaration is missing', () => {
    const sdkPkg = readJson('packages/sdk-typescript/package.json');
    const prebuild = sdkPkg.scripts?.prebuild;
    expect(typeof prebuild).toBe('string');
    expect(prebuild).toContain(
      '../sdk-protocol/dist/sdk-protocol/src/index.d.ts',
    );

    const root = mkdtempSync(join(tmpdir(), 'sdk-prebuild-guard-'));
    try {
      const sdkDir = join(root, 'sdk-typescript');
      const protoDir = join(root, 'sdk-protocol');
      const declPath = join(
        protoDir,
        'dist',
        'sdk-protocol',
        'src',
        'index.d.ts',
      );
      const markerPath = join(protoDir, 'built.marker');
      mkdirSync(sdkDir, { recursive: true });
      mkdirSync(protoDir, { recursive: true });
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

      // Arm 1: dist declaration already exists -> prebuild is a no-op (no
      // duplicate concurrent compile during `pnpm -r run build`).
      mkdirSync(join(protoDir, 'dist', 'sdk-protocol', 'src'), {
        recursive: true,
      });
      writeFileSync(declPath, 'export {};\n');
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
      const fallbackRun = spawnSync(prebuild, {
        cwd: sdkDir,
        encoding: 'utf8',
        shell: true,
      });
      expect(fallbackRun.status, fallbackRun.stderr).toBe(0);
      expect(existsSync(markerPath)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps tsconfig.build.json immune to TS5055 over cached dist and drops types-sync from emitted outputs', () => {
    const raw = readFileSync(
      join(REPO_ROOT, 'packages/sdk-typescript/tsconfig.build.json'),
      'utf8',
    );
    const config = JSON.parse(stripJsonComments(raw));
    expect(
      config.compilerOptions?.paths?.['@qwen-code/sdk/daemon/types'],
    ).toEqual(['./src/daemon/types.ts']);
    expect(config.exclude).toContain('src/daemon/types-sync.ts');
  });
});
