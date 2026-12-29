/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCoreSccs,
  MAX_ALLOWED_CORE_SCC_SIZE,
} from '../check-core-scc.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'check-core-scc.mjs');

describe('scripts/check-core-scc.mjs', () => {
  let tempDir;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  function createCoreRepo(files) {
    tempDir = mkdtempSync(join(tmpdir(), 'check-core-scc-'));
    writeFileSync(
      join(tempDir, 'package.json'),
      JSON.stringify({ name: 'test-root', workspaces: ['packages/*'] }),
    );
    mkdirSync(join(tempDir, 'packages', 'core', 'src'), { recursive: true });
    writeFileSync(
      join(tempDir, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code-core' }),
    );
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(tempDir, 'packages', 'core', 'src', relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }
    return tempDir;
  }

  it('passes when all runtime SCCs are within the allowed ceiling', () => {
    const root = createCoreRepo({
      'a.ts': "import { b } from './b.js'; export const a = b + 1;\n",
      'b.ts': "import { a } from './a.js'; export const b = a + 1;\n",
      'leaf.ts': 'export const leaf = 1;\n',
    });

    const result = checkCoreSccs(root, { maxSize: 2 });
    expect(result.ok).toBe(true);
    expect(result.largestSize).toBe(2);
    expect(result.offending).toEqual([]);
  });

  it('fails when a runtime SCC exceeds the allowed ceiling', () => {
    const root = createCoreRepo({
      'a.ts': "import { b } from './b.js'; export const a = b;\n",
      'b.ts': "import { c } from './c.js'; export const b = c;\n",
      'c.ts': "import { a } from './a.js'; export const c = a;\n",
    });

    const result = checkCoreSccs(root, { maxSize: 2 });
    expect(result.ok).toBe(false);
    expect(result.largestSize).toBe(3);
    expect(result.offending).toEqual([
      [
        'packages/core/src/a.ts',
        'packages/core/src/b.ts',
        'packages/core/src/c.ts',
      ],
    ]);
  });

  it('ignores type-only imports when computing runtime SCCs', () => {
    const root = createCoreRepo({
      'a.ts':
        "import { b } from './b.js'; export type A = number; export const a = b;\n",
      'b.ts': "import { c } from './c.js'; export const b = c;\n",
      'c.ts': "import type { A } from './a.js'; export const c: A = 1;\n",
    });

    const result = checkCoreSccs(root, { maxSize: 1 });
    expect(result.ok).toBe(true);
    expect(result.largestSize).toBe(0);
    expect(result.components).toEqual([]);
  });

  it('fails closed when no packages/core production files are found', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'check-core-scc-empty-'));
    expect(() => checkCoreSccs(tempDir)).toThrow(
      /No packages\/core production files found/,
    );

    let err;
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, '--root', tempDir], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err.status).not.toBe(0);
  });

  it('exits non-zero via CLI when a cycle exceeds --max-size', () => {
    const root = createCoreRepo({
      'a.ts': "import { b } from './b.js'; export const a = b;\n",
      'b.ts': "import { c } from './c.js'; export const b = c;\n",
      'c.ts': "import { a } from './a.js'; export const c = a;\n",
    });

    let err;
    try {
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, '--root', root, '--max-size', '2'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err.status).toBe(1);
    expect(err.stderr).toContain('exceeded ceiling (3 > 2)');
    expect(err.stderr).toContain('packages/core/src/a.ts');
  });

  it('applies the larger limit only to the Config cycle', () => {
    const files = {};
    for (const [name, size] of [
      ['config', 37],
      ['other', MAX_ALLOWED_CORE_SCC_SIZE + 1],
    ]) {
      const paths = [name, ...Array.from({ length: size - 1 }, (_, i) => i)];
      for (const [i, path] of paths.entries()) {
        const next = paths[(i + 1) % size];
        files[`${name}/${path}.ts`] = `import './${next}.js';\n`;
      }
    }
    const root = createCoreRepo(files);
    const { offending } = checkCoreSccs(root);
    expect(offending).toHaveLength(1);
    expect(offending[0]).toContain('packages/core/src/other/other.ts');
    expect(checkCoreSccs(root, { maxSize: 11 }).offending).toHaveLength(2);

    const configDir = join(root, 'packages/core/src/config');
    writeFileSync(join(configDir, 'config.ts'), "import './extra.js';");
    writeFileSync(join(configDir, 'extra.ts'), "import './0.js';");
    expect(checkCoreSccs(root).offending).toHaveLength(2);
  });

  it('passes against the live repository packages/core graph', () => {
    expect(checkCoreSccs(REPO_ROOT).offending).toEqual([]);
  });
});
