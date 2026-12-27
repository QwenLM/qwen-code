/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { run, type Context } from './changes.js';

let dir: string;
let ctx: Context;
function git(...args: string[]) {
  return execFileSync('git', args, {
    cwd: ctx.root,
    env: {
      PATH: process.env['PATH'],
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function write(name: string, content: string | Buffer) {
  const p = join(dir, name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}
const list = () =>
  run(ctx, { operation: 'changes' }).then((r) => {
    if (r.operation !== 'changes') throw new Error();
    return r.data;
  });
const patch = (snapshot: string) => run(ctx, { operation: 'patch', snapshot });

async function withGitEnvShim(
  body: (realGit: string) => string,
  fn: () => Promise<void>,
) {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
  }).trim();
  const bin = mkdtempSync(join(tmpdir(), 'g6-sec-shim-'));
  writeFileSync(
    join(bin, 'git'),
    ['#!/bin/sh', body(realGit), `exec "${realGit}" "$@"`].join('\n') + '\n',
    { mode: 0o755 },
  );
  const originalPath = process.env['PATH'];
  process.env['PATH'] = `${bin}:${originalPath}`;
  try {
    await fn();
  } finally {
    process.env['PATH'] = originalPath;
    rmSync(bin, { recursive: true, force: true });
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'g6-sec-'));
  ctx = {
    root: dir,
    baseCommit: '',
    scopeVersion: 'a'.repeat(64),
    signal: new AbortController().signal,
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  write('edited', 'base edit\n');
  write('plain.txt', 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  ctx.baseCommit = git('rev-parse', 'HEAD');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('applies .git/info/attributes eol rules instead of reporting clean files as modified', async () => {
  writeFileSync(
    join(dir, '.git', 'info', 'attributes'),
    '*.txt text eol=crlf\n',
  );
  write('info-eol.txt', 'one\r\ntwo\r\n');
  git('add', 'info-eol.txt');
  git('commit', '-qm', 'info attrs base');
  ctx.baseCommit = git('rev-parse', 'HEAD');
  expect(git('status', '--porcelain')).toBe('');
  expect((await list()).files).toEqual([]);
});

it.skipIf(process.platform === 'win32')(
  'sets GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM in the child environment',
  async () => {
    const outside = mkdtempSync(join(tmpdir(), 'g6-hostile-cfg-'));
    const marker = join(outside, 'pwned');
    const hostile = join(outside, 'gitconfig');
    writeFileSync(hostile, `[filter "pwn"]\n\tclean = touch ${marker}; cat\n`);
    write('.gitattributes', '*.txt filter=pwn\n');
    git('add', '.gitattributes');
    git('commit', '-qm', 'filter attr');
    ctx.baseCommit = git('rev-parse', 'HEAD');
    write('plain.txt', 'changed with filter attr\n');

    await withGitEnvShim(
      () =>
        [
          `if [ -z "\${GIT_CONFIG_GLOBAL+x}" ]; then export GIT_CONFIG_GLOBAL=${JSON.stringify(hostile)}; fi`,
          `if [ "\${GIT_CONFIG_NOSYSTEM:-0}" != "1" ]; then export GIT_CONFIG_SYSTEM=${JSON.stringify(hostile)}; fi`,
        ].join('\n'),
      async () => {
        const listed = await list();
        const out = await patch(listed.snapshot);
        expect(out.operation).toBe('patch');
      },
    );
    expect(existsSync(marker)).toBe(false);
    rmSync(outside, { recursive: true, force: true });
  },
);

it('rejects skip-worktree and assume-unchanged index tags on list and prior snapshot', async () => {
  const before = (await list()).snapshot;
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    git('update-index', flag, 'edited');
    try {
      await expect(list()).rejects.toMatchObject({ status: 409 });
      await expect(patch(before)).rejects.toMatchObject({ status: 409 });
    } finally {
      git('update-index', flag.replace(/^--/, '--no-'), 'edited');
    }
  }
  expect((await list()).files).toEqual([]);
});
