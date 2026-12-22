/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve('scripts/codemod/move-serve.mjs');
const OLD = 'packages/cli/src/serve';
const NEW = 'packages/serve/src';

describe.skipIf(process.platform === 'win32')('move-serve', () => {
  let repo;

  const write = (files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
  };
  const read = (path) => readFileSync(join(repo, path), 'utf8');
  const stage = () => execFileSync('git', ['add', '-A'], { cwd: repo });
  const run = () =>
    spawnSync(process.execPath, [script], { cwd: repo, encoding: 'utf8' });

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'move-serve-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    symlinkSync(resolve('node_modules'), join(repo, 'node_modules'));
    write({
      '.gitignore': 'node_modules\n',
      '.prettierrc.json': '{ "singleQuote": true }\n',
      'package.json': '{}\n',
      'packages/cli/package.json': '{}\n',
      'packages/serve/package.json': '{ "name": "@qwen-code/serve" }\n',
    });
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('stops before moving anything when a destination exists on disk', () => {
    write({
      [`${OLD}/first.ts`]: 'export const first = 1;\n',
      [`${OLD}/pending.ts`]: "export const from = 'cli';\n",
    });
    stage();
    write({ [`${NEW}/pending.ts`]: "export const from = 'untracked';\n" });

    const { status, stderr } = run();

    expect(status).toBe(1);
    expect(stderr).toContain(`${NEW}/pending.ts exists already`);
    expect(read(`${OLD}/pending.ts`)).toBe("export const from = 'cli';\n");
    expect(read(`${NEW}/pending.ts`)).toBe(
      "export const from = 'untracked';\n",
    );
    expect(existsSync(join(repo, OLD, 'first.ts'))).toBe(true);
    expect(existsSync(join(repo, NEW, 'first.ts'))).toBe(false);
  });

  it('follows the old names that a branch adds after merging the move', () => {
    const fixtures = 'test-utils/worktree-session-retention-fixtures';
    const test = (up) =>
      `import * as fixtures from '${up}/${fixtures}.js';\n` +
      "const source = readFileSync('src/serve/fast-path.ts', 'utf8');\n";
    write({
      [`${NEW}/fast-path.ts`]: 'export {};\n',
      [`${NEW}/support/${fixtures}.ts`]: 'export {};\n',
      [`${NEW}/support/commands/channel/proxy.ts`]: 'export {};\n',
      'packages/cli/src/commands/channel/proxy.ts':
        "export * from '@qwen-code/serve/support/commands/channel/proxy.js';\n",
      // Git moved this one in the merge; the branch had added both lines.
      [`${NEW}/routes/moved.test.ts`]: test('../..'),
      [`${OLD}/routes/added.test.ts`]: test('../..'),
      'packages/cli/src/commands/channel/added.test.ts':
        "import * as proxy from './proxy.js';\n" +
        "vi.mock(import('./proxy.js'), () => ({}));\n",
    });
    stage();

    const { status, stderr } = run();

    expect(status, stderr).toBe(0);
    const expected =
      `import * as fixtures from '../support/${fixtures}.js';\n` +
      "const source = readFileSync('src/fast-path.ts', 'utf8');\n";
    expect(read(`${NEW}/routes/moved.test.ts`)).toBe(expected);
    expect(read(`${NEW}/routes/added.test.ts`)).toBe(expected);
    expect(existsSync(join(repo, OLD, 'routes/added.test.ts'))).toBe(false);
    const cliTest = read('packages/cli/src/commands/channel/added.test.ts');
    expect(cliTest).toContain("import * as proxy from './proxy.js';");
    expect(cliTest).toContain(
      "import('@qwen-code/serve/support/commands/channel/proxy.js')",
    );
  });
});
