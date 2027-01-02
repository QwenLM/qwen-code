/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { run, withinPathLimit, type Context } from './changes.js';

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
  writeFileSync(join(ctx.root, name), content);
}
async function changes() {
  const result = await run(ctx, { operation: 'changes' });
  if (result.operation !== 'changes') throw new Error();
  return result.data;
}
const patch = (snapshot: string) => run(ctx, { operation: 'patch', snapshot });
async function withGitShim(
  body: (realGit: string) => string,
  fn: () => Promise<void>,
) {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
  }).trim();
  const bin = mkdtempSync(join(tmpdir(), 'g6-shim-bin-'));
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
  dir = mkdtempSync(join(tmpdir(), 'g6-test-'));
  ctx = {
    root: dir,
    baseCommit: '',
    scopeVersion: 'a'.repeat(64),
    signal: new AbortController().signal,
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  for (const name of ['cancel', 'old name', 'gone', 'edited'])
    write(name, name + '\n');
  write('.gitignore', 'ignored\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  ctx.baseCommit = git('rev-parse', 'HEAD');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('applies the exact net tree to a clean base without touching the source index or HEAD', async () => {
  const clean = mkdtempSync(join(tmpdir(), 'g6-clean-'));
  git('worktree', 'add', '--quiet', '--detach', clean, ctx.baseCommit);
  try {
    write('cancel', 'committed');
    write('committed', 'kept');
    git('add', '.');
    git('commit', '-qm', 'second');
    write('cancel', 'cancel\n');
    git('mv', 'old name', 'new name');
    git('rm', 'gone');
    write('edited', 'staged');
    write('staged', 'new');
    git('add', 'edited', 'staged');
    write('edited', 'local');
    write('新 file', 'untracked');
    write('ignored', 'skip');
    const index = () => readFileSync(join(dir, '.git/index'));
    const before = index();
    const head = git('rev-parse', 'HEAD');
    const result = await changes();
    expect(result).toMatchObject({ v: 1, baseCommit: ctx.baseCommit, head });
    expect(result.files).toEqual(
      expect.arrayContaining([
        { path: 'committed', status: 'A' },
        { path: 'edited', status: 'M' },
        { path: 'staged', status: 'A' },
        { path: 'new name', oldPath: 'old name', status: 'R' },
        { path: 'gone', status: 'D' },
        { path: '新 file', status: 'A' },
      ]),
    );
    expect(result.files).toHaveLength(6);
    const output = await patch(result.snapshot);
    if (output.operation !== 'patch') throw new Error();
    expect(index()).toEqual(before);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    write('export.patch', output.data.patch);
    git('-C', clean, 'apply', '--check', join(dir, 'export.patch'));
    git('-C', clean, 'apply', join(dir, 'export.patch'));
    rmSync(join(dir, 'export.patch'));
    git('-C', clean, 'add', '-A');
    git('add', '-A');
    expect(git('-C', clean, 'write-tree')).toBe(git('write-tree'));
  } finally {
    rmSync(clean, { recursive: true, force: true });
  }
});

it('rejects stale file bytes, index-only changes and a new HEAD even for identical rows', async () => {
  write('new', 'one');
  const first = await changes();
  write('new', 'two');
  await expect(patch(first.snapshot)).rejects.toMatchObject({ status: 409 });
  const second = await changes();
  git('add', 'new');
  await expect(patch(second.snapshot)).rejects.toMatchObject({ status: 409 });
  const third = await changes();
  git('commit', '--allow-empty', '-qm', 'advance', '--only');
  await expect(patch(third.snapshot)).rejects.toMatchObject({ status: 409 });
});

it('excludes reserved components from both trees before rename detection and patch export', async () => {
  write('.qwen-managed-old', 'BASE_PRIVATE');
  write('.qwen-managed-storage.json', 'TRACKED_PRIVATE');
  git('add', '.');
  git('commit', '-qm', 'internal markers');
  ctx.baseCommit = git('rev-parse', 'HEAD');
  git('rm', '.qwen-managed-old');
  write('.qwen-managed-storage.json', 'CURRENT_PRIVATE');
  mkdirSync(join(dir, 'sub/.Qwen-child-workspaces'), { recursive: true });
  write('sub/.Qwen-child-workspaces/file', 'CHILD_PRIVATE');
  write('sub/.QWEN-MANAGED-storage.json', 'NESTED_PRIVATE');
  write('.qwen-child-workspaces.txt', 'public');
  const result = await changes();
  expect(result.files).toEqual([
    { path: '.qwen-child-workspaces.txt', status: 'A' },
  ]);
  const output = await patch(result.snapshot);
  if (output.operation !== 'patch') throw new Error();
  expect(output.data.patch).toContain('+public');
  expect(output.data.patch).not.toMatch(
    /_PRIVATE|\.qwen-managed-|\.qwen-child-workspaces\//i,
  );
});

it('binds snapshots to the exact nonblank scope version alone', async () => {
  write('.qwen-managed-storage.json', 'CURRENT_PRIVATE');
  write('normal', 'public');
  const first = await changes();
  expect(first.files).toEqual([{ path: 'normal', status: 'A' }]);
  const output = await patch(first.snapshot);
  if (output.operation !== 'patch') throw new Error();
  expect(output.data.patch).not.toMatch(
    /CURRENT_PRIVATE|\.qwen-managed-storage/,
  );
  ctx.scopeVersion = 'b'.repeat(64);
  expect((await changes()).snapshot).not.toBe(first.snapshot);
  await expect(patch(first.snapshot)).rejects.toMatchObject({ status: 409 });
  for (const scopeVersion of [
    ' ',
    'a'.repeat(63),
    'A'.repeat(64),
    'a'.repeat(65),
  ]) {
    ctx.scopeVersion = scopeVersion;
    await expect(changes()).rejects.toMatchObject({ status: 409 });
  }
});

it('rejects unsafe checkout config and active split indexes', async () => {
  git('config', 'filter.example.clean', 'unused');
  await expect(changes()).rejects.toMatchObject({ status: 409 });
  git('config', '--unset', 'filter.example.clean');
  git('update-index', '--split-index');
  await expect(changes()).rejects.toMatchObject({ status: 409 });
  git('update-index', '--no-split-index');
  expect((await changes()).files).toEqual([]);
});

it.skipIf(process.platform === 'win32')(
  'rejects an invalid rename source as well as an invalid destination',
  async () => {
    const invalid = 'bad\nname';
    git('mv', 'edited', invalid);
    await expect(changes()).rejects.toMatchObject({ status: 409 });
    git('commit', '-qm', 'invalid path');
    ctx.baseCommit = git('rev-parse', 'HEAD');
    git('mv', invalid, 'edited');
    await expect(changes()).rejects.toMatchObject({ status: 409 });
  },
);

it.skipIf(process.platform === 'win32')(
  'supports file-to-directory and directory-to-file replacements',
  async () => {
    mkdirSync(join(dir, 'folder'));
    write('folder/.gitattributes', 'inner text\n');
    write('folder/inner', 'inner bytes\n');
    git('add', '.');
    git('commit', '-qm', 'base directory');
    ctx.baseCommit = git('rev-parse', 'HEAD');

    const clean = mkdtempSync(join(tmpdir(), 'g6-df-clean-'));
    git('worktree', 'add', '--quiet', '--detach', clean, ctx.baseCommit);
    try {
      rmSync(join(dir, 'edited'));
      mkdirSync(join(dir, 'edited'));
      write('edited/child', 'child bytes\n');
      rmSync(join(dir, 'folder'), { recursive: true });
      write('folder', 'folder replacement\n');
      const beforeIndex = readFileSync(join(dir, '.git/index'));
      const head = git('rev-parse', 'HEAD');

      const listed = await changes();
      const output = await patch(listed.snapshot);
      if (output.operation !== 'patch') throw new Error();
      const patchFile = join(clean, 'session.patch');
      writeFileSync(patchFile, output.data.patch);
      git('-C', clean, 'apply', '--check', patchFile);
      git('-C', clean, 'apply', patchFile);
      rmSync(patchFile);
      git('-C', clean, 'add', '-A');
      expect(git('-C', clean, 'ls-files').split('\n').sort()).toEqual(
        [
          '.gitignore',
          'cancel',
          'edited/child',
          'folder',
          'gone',
          'old name',
        ].sort(),
      );
      expect(readFileSync(join(clean, 'edited/child'), 'utf8')).toBe(
        'child bytes\n',
      );
      expect(readFileSync(join(clean, 'folder'), 'utf8')).toBe(
        'folder replacement\n',
      );
      expect(readFileSync(join(dir, '.git/index'))).toEqual(beforeIndex);
      expect(git('rev-parse', 'HEAD')).toBe(head);

      rmSync(join(dir, 'edited/child'));
      expect((await changes()).files).toContainEqual({
        path: 'edited',
        status: 'D',
      });
      mkdirSync(join(dir, 'edited', '.git'));
      await expect(changes()).rejects.toMatchObject({ status: 409 });
      rmSync(join(dir, 'edited', '.git'), { recursive: true });
      execFileSync('mkfifo', [join(dir, 'edited', 'pipe')]);
      await expect(changes()).rejects.toMatchObject({ status: 409 });
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  },
);

it('keeps clean eol and encoding attributes out of diffs and applies real edits cleanly', async () => {
  write(
    '.gitattributes',
    '*.txt text eol=crlf\n*.u16 working-tree-encoding=UTF-16LE\n',
  );
  write('clean.txt', 'a\r\nb\r\n');
  write('clean.u16', Buffer.from('hello', 'utf16le'));
  git('add', '.');
  git('commit', '-qm', 'attributes base');
  ctx.baseCommit = git('rev-parse', 'HEAD');
  expect(git('status', '--porcelain')).toBe('');
  expect((await changes()).files).toEqual([]);

  write('edited', 'real text edit\n');
  write('clean.txt', 'a\r\nchanged\r\n');
  write('clean.u16', Buffer.from('hello changed', 'utf16le'));
  const listed = await changes();
  expect(listed.files.map((file) => file.path).sort()).toEqual([
    'clean.txt',
    'clean.u16',
    'edited',
  ]);
  const output = await patch(listed.snapshot);
  if (output.operation !== 'patch') throw new Error();
  const clean = mkdtempSync(join(tmpdir(), 'g6-eol-clean-'));
  git('worktree', 'add', '--quiet', '--detach', clean, ctx.baseCommit);
  try {
    const patchFile = join(clean, 'session.patch');
    writeFileSync(patchFile, output.data.patch);
    git('-C', clean, 'apply', '--check', patchFile);
    git('-C', clean, 'apply', patchFile);
    rmSync(patchFile);
    expect(readFileSync(join(clean, 'clean.txt'))).toEqual(
      readFileSync(join(dir, 'clean.txt')),
    );
    expect(readFileSync(join(clean, 'clean.u16'))).toEqual(
      readFileSync(join(dir, 'clean.u16')),
    );
  } finally {
    rmSync(clean, { recursive: true, force: true });
  }
});

it('tolerates non-fatal git add line-ending warnings on exit 0', async () => {
  write('.gitattributes', '*.txt text eol=crlf\n');
  write('base.txt', 'one\ntwo\n');
  git('add', '.');
  git('commit', '-qm', 'lf base');
  ctx.baseCommit = git('rev-parse', 'HEAD');
  write('c.txt', 'x\ny\n');
  const listed = await changes();
  expect(listed.files.map((file) => file.path)).toEqual(['c.txt']);
  expect((await patch(listed.snapshot)).operation).toBe('patch');
});

it.skipIf(process.platform === 'win32')(
  'rejects nonignored FIFOs in ordinary directories on list and old snapshot export',
  async () => {
    mkdirSync(join(dir, 'new'));
    write('new/ok', 'ok\n');
    const before = (await changes()).snapshot;
    execFileSync('mkfifo', [join(dir, 'new/pipe')]);
    await expect(changes()).rejects.toMatchObject({ status: 409 });
    await expect(patch(before)).rejects.toMatchObject({ status: 409 });

    write('.gitignore', 'ignored\nnew/pipe\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'ignore fifo');
    const after = await changes();
    expect(after.files.map((file) => file.path)).not.toContain('new/pipe');
  },
);

it('binds intent-to-add state in the snapshot so staging invalidates old snapshots', async () => {
  write('extra', '');
  git('add', '-N', 'extra');
  const intent = await changes();
  expect(intent.files).toEqual([{ path: 'extra', status: 'A' }]);
  git('add', 'extra');
  const staged = await changes();
  expect(staged.snapshot).not.toBe(intent.snapshot);
  await expect(patch(intent.snapshot)).rejects.toMatchObject({ status: 409 });
  expect((await patch(staged.snapshot)).operation).toBe('patch');
});

it('keeps staged files that later match gitignore tracked relative to base', async () => {
  write('new.txt', 'v1\n');
  git('add', 'new.txt');
  write('.gitignore', 'ignored\nnew.txt\n');
  const first = await changes();
  expect(first.files).toContainEqual({ path: 'new.txt', status: 'A' });
  write('new.txt', 'v2\n');
  const second = await changes();
  expect(second.snapshot).not.toBe(first.snapshot);
  await expect(patch(first.snapshot)).rejects.toMatchObject({ status: 409 });
  expect((await patch(second.snapshot)).operation).toBe('patch');
});

it('exports untracked now-ignored former base files as deletions without local bytes', async () => {
  git('rm', '--cached', 'edited');
  write('.gitignore', 'ignored\nedited\n');
  git('commit', '-qm', 'untrack and ignore');
  write('edited', 'SECRET_LOCAL_BYTES\n');
  const listed = await changes();
  expect(listed.files).toContainEqual({ path: 'edited', status: 'D' });
  const output = await patch(listed.snapshot);
  if (output.operation !== 'patch') throw new Error();
  expect(output.data.patch).not.toContain('SECRET_LOCAL_BYTES');
  const clean = mkdtempSync(join(tmpdir(), 'g6-untrack-clean-'));
  git('worktree', 'add', '--quiet', '--detach', clean, ctx.baseCommit);
  const dirForPatch = mkdtempSync(join(tmpdir(), 'g6-p-file-'));
  try {
    const pf = join(dirForPatch, 'p.patch');
    writeFileSync(pf, output.data.patch);
    git('-C', clean, 'apply', pf);
    expect(existsSync(join(clean, 'edited'))).toBe(false);
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(dirForPatch, { recursive: true, force: true });
  }
});

it('pins a/ and b/ patch prefixes when diff.noprefix is configured', async () => {
  mkdirSync(join(dir, 'src'));
  write('src/demo.ts', 'export const x = 1;\n');
  const snapshot = (await changes()).snapshot;
  git('config', 'diff.noprefix', 'true');
  const output = await patch(snapshot);
  if (output.operation !== 'patch') throw new Error();
  expect(output.data.patch).toContain('+++ b/src/demo.ts');
  const clean = mkdtempSync(join(tmpdir(), 'g6-prefix-clean-'));
  git('worktree', 'add', '--quiet', '--detach', clean, ctx.baseCommit);
  const dirForPatch = mkdtempSync(join(tmpdir(), 'g6-prefix-p-'));
  try {
    const pf = join(dirForPatch, 'p.patch');
    writeFileSync(pf, output.data.patch);
    git('-C', clean, 'apply', pf);
    expect(readFileSync(join(clean, 'src/demo.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    expect(existsSync(join(clean, 'demo.ts'))).toBe(false);
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(dirForPatch, { recursive: true, force: true });
  }
});

it('ignores unborn nested git repositories inside reserved directories', async () => {
  write('edited', 'normal edit\n');
  git('init', '-q', '.qwen-child-workspaces/child');
  const listed = await changes();
  expect(listed.files).toContainEqual({ path: 'edited', status: 'M' });
  const output = await patch(listed.snapshot);
  if (output.operation !== 'patch') throw new Error();
  expect(output.data.patch).not.toContain('.qwen-child-workspaces');
});

it.skipIf(process.platform === 'win32')(
  'rejects deleted base symlinks and gitlinks from export',
  async () => {
    symlinkSync('edited', join(dir, 'base-link'));
    git('add', 'base-link');
    git('commit', '-qm', 'base symlink');
    ctx.baseCommit = git('rev-parse', 'HEAD');
    git('rm', '-q', 'base-link');
    await expect(changes()).rejects.toMatchObject({ status: 409 });

    git(
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${ctx.baseCommit},submod`,
    );
    git('commit', '-qm', 'base gitlink');
    ctx.baseCommit = git('rev-parse', 'HEAD');
    git('update-index', '--force-remove', 'submod');
    await expect(changes()).rejects.toMatchObject({ status: 409 });
  },
);

it('marks deep NUL and non-UTF8 clean blobs as binary and blocks export', async () => {
  write('deep-nul', 'a'.repeat(8400) + '\0B\n');
  write('non-utf8', Buffer.from([0xff, 0xfe, 0x41]));
  const listed = await changes();
  for (const name of ['deep-nul', 'non-utf8'])
    expect(listed.files).toContainEqual({ path: name, status: 'binary' });
  await expect(patch(listed.snapshot)).rejects.toMatchObject({ status: 409 });

  write('renamed-clean', 'plain text\n');
  const withText = await changes();
  expect(withText.files.find((f) => f.path === 'renamed-clean')?.status).toBe(
    'A',
  );
  expect(
    withText.files.some((f) => f.status === 'binary' && f.path === 'deep-nul'),
  ).toBe(true);
});

it.skipIf(process.platform === 'win32')(
  'does not let a symlink swap during hashing read outside file bytes',
  async () => {
    write('f.txt', 'legit base\n');
    git('add', 'f.txt');
    git('commit', '-qm', 'f base');
    ctx.baseCommit = git('rev-parse', 'HEAD');
    write('f.txt', 'legit modified\n');
    const outsideDir = mkdtempSync(join(tmpdir(), 'g6-secret-out-'));
    const secretFile = join(outsideDir, 'secret');
    writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE_WORKSPACE_12345\n');
    try {
      await withGitShim(
        (rg) =>
          [
            'for arg do',
            '  if [ "$arg" = hash-object ]; then',
            `    target=${JSON.stringify(join(dir, 'f.txt'))}`,
            '    mv "$target" "$target.bak"',
            `    ln -s ${JSON.stringify(secretFile)} "$target"`,
            `    "${rg}" "$@"`,
            '    rc=$?',
            '    mv -f "$target.bak" "$target"',
            '    exit $rc',
            '  fi',
            'done',
          ].join('\n'),
        async () => {
          const listed = await changes();
          const output = await patch(listed.snapshot);
          if (output.operation !== 'patch') throw new Error();
          expect(output.data.patch).not.toContain(
            'TOP_SECRET_OUTSIDE_WORKSPACE_12345',
          );
          expect(output.data.patch).toContain('+legit modified');
          expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe(
            'legit modified\n',
          );
        },
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  },
);

it('does not write or freshen source loose objects even when blobs already exist', async () => {
  write('already-staged.txt', 'pre-existing loose blob bytes\n');
  git('add', 'already-staged.txt');
  const blobId = git('rev-parse', ':already-staged.txt');
  const loosePath = join(
    dir,
    '.git/objects',
    blobId.slice(0, 2),
    blobId.slice(2),
  );
  const beforeStat = statSync(loosePath);
  const beforeIndex = readFileSync(join(dir, '.git/index'));
  const listed = await changes();
  await patch(listed.snapshot);
  const afterStat = statSync(loosePath);
  expect({
    ino: afterStat.ino,
    size: afterStat.size,
    mtimeMs: afterStat.mtimeMs,
    ctimeMs: afterStat.ctimeMs,
  }).toEqual({
    ino: beforeStat.ino,
    size: beforeStat.size,
    mtimeMs: beforeStat.mtimeMs,
    ctimeMs: beforeStat.ctimeMs,
  });
  expect(readFileSync(join(dir, '.git/index'))).toEqual(beforeIndex);
});

it.skipIf(process.platform === 'win32')(
  'never executes filter commands present during hash-object',
  async () => {
    write('.gitattributes', '*.txt filter=pwn\n');
    write('f.txt', 'clean filter target\n');
    git('add', '.');
    git('commit', '-qm', 'filter attr base');
    ctx.baseCommit = git('rev-parse', 'HEAD');
    write('f.txt', 'changed content\n');
    const cfg = join(dir, '.git/config');
    const cfgBak = cfg + '.g6bak';
    const marker = join(
      tmpdir(),
      `filter-pwn-marker-${process.pid}-${Date.now()}`,
    );
    try {
      await withGitShim(
        (rg) =>
          [
            'for arg do',
            '  if [ "$arg" = hash-object ]; then',
            `    cp ${JSON.stringify(cfg)} ${JSON.stringify(cfgBak)}`,
            `    "${rg}" --git-dir=${JSON.stringify(join(dir, '.git'))} config filter.pwn.clean "touch ${marker}; cat"`,
            `    "${rg}" "$@"`,
            '    rc=$?',
            `    mv -f ${JSON.stringify(cfgBak)} ${JSON.stringify(cfg)}`,
            '    exit $rc',
            '  fi',
            'done',
          ].join('\n'),
        async () => {
          const listed = await changes();
          const output = await patch(listed.snapshot);
          expect(output.operation).toBe('patch');
          expect(existsSync(marker)).toBe(false);
        },
      );
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(marker, { force: true });
      rmSync(cfgBak, { force: true });
    }
  },
);

it('rejects malformed patch requests with 400 while stale valid snapshots stay 409', async () => {
  for (const bad of [
    { operation: 'patch', snapshot: 'bad' },
    { operation: 'patch' },
    { operation: 'patch', snapshot: 'a'.repeat(64), extra: true },
  ])
    await expect(
      run(ctx, bad as unknown as Parameters<typeof run>[1]),
    ).rejects.toMatchObject({ status: 400 });
  write('nonempty-for-400.txt', 'x\n');
  const valid = (await changes()).snapshot;
  expect((await patch(valid)).operation).toBe('patch');
  await expect(patch('a'.repeat(64))).rejects.toMatchObject({ status: 409 });
});

it('supports filenames starting with a double quote in hash-object input', async () => {
  write('"lead.txt', 'quoted lead\n');
  write('mid"quote.txt', 'quoted middle\n');
  const listed = await changes();
  expect(listed.files.map((f) => f.path).sort()).toEqual([
    '"lead.txt',
    'mid"quote.txt',
  ]);
  const output = await patch(listed.snapshot);
  expect(output.operation).toBe('patch');
});

it.skipIf(process.platform !== 'darwin')(
  'respects precomposed ignore rules for decomposed disk filenames',
  async () => {
    git('config', 'core.precomposeunicode', 'true');
    write('track\u00e9.txt', 'clean tracked\n');
    write('.gitignore', 'ignored\ncaf\u00e9.txt\n');
    git('add', '.');
    git('commit', '-qm', 'unicode base');
    ctx.baseCommit = git('rev-parse', 'HEAD');

    write('cafe\u0301.txt', 'IGNORED_UNICODE_SECRET\n');
    write('edited', 'real edit\n');
    const listed = await changes();
    expect(listed.files.map((f) => f.path)).toEqual(['edited']);
    expect(JSON.stringify(listed)).not.toContain('caf');
    const output = await patch(listed.snapshot);
    if (output.operation !== 'patch') throw new Error();
    expect(output.data.patch).not.toContain('IGNORED_UNICODE_SECRET');
  },
);

it('follows core.filemode and owner execute rules for file modes', async () => {
  git('config', 'core.filemode', 'false');
  git('update-index', '--chmod=+x', 'edited');
  write('edited', 'edited changed\n');
  const stagedMode = await changes();
  expect(stagedMode.files).toContainEqual({ path: 'edited', status: 'M' });
  git('commit', '-qm', 'index mode change');
  const committedMode = await changes();
  expect(committedMode.files).toContainEqual({ path: 'edited', status: 'M' });
  const output = await patch(committedMode.snapshot);
  if (output.operation !== 'patch') throw new Error();
  expect(output.data.patch).toContain('new mode 100755');

  git('config', 'core.filemode', 'true');
  chmodSync(join(dir, 'cancel'), 0o654);
  const groupOnly = await changes();
  expect(groupOnly.files.map((f) => f.path)).not.toContain('cancel');
});

it('marks attribute binary and -diff files as binary across rename sides', async () => {
  write('.gitattributes', '*.dat -diff\n*.bin binary\n');
  write('a.dat', 'one\n');
  write('x.bin', 'hello\n');
  git('add', '.');
  git('commit', '-qm', 'attribute binary base');
  ctx.baseCommit = git('rev-parse', 'HEAD');

  write('a.dat', 'two\n');
  git('mv', 'x.bin', 'x.txt');
  const listed = await changes();
  expect(listed.files.find((f) => f.path === 'a.dat')?.status).toBe('binary');
  expect(
    listed.files.some(
      (f) =>
        (f.oldPath === 'x.bin' || f.path === 'x.txt') && f.status === 'binary',
    ),
  ).toBe(true);
  await expect(patch(listed.snapshot)).rejects.toMatchObject({ status: 409 });
});

it.skipIf(process.platform === 'win32')(
  'skips ignored paths before export path validation',
  async () => {
    write('.gitignore', 'ignored\n*.log\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'ignore logs');
    ctx.baseCommit = git('rev-parse', 'HEAD');
    write('edited', 'ok edit\n');
    const before = await changes();
    write('run-12:30.log', 'ignored colon content\n');
    write(':(icase)time.log', 'ignored pathspec-like name\n');
    const listed = await changes();
    expect(listed).toEqual(before);
    expect(listed.files).toEqual([{ path: 'edited', status: 'M' }]);
    const output = await patch(listed.snapshot);
    if (output.operation !== 'patch') throw new Error();
    expect(output.data.patch).not.toContain('run-12:30.log');
    expect(output.data.patch).not.toContain('ignored colon content');
  },
);

it.skipIf(process.platform === 'win32')(
  'honors decomposed ignore rules when Git keeps disk names verbatim',
  async () => {
    git('config', 'core.precomposeunicode', 'false');
    const folder = 'cafe\u0301';
    write('.gitignore', `${folder}/\n`);
    write('edited', 'real edit\n');
    const before = await changes();
    mkdirSync(join(dir, folder));
    write(`${folder}/new:tmp`, 'ignored bytes\n');
    expect(git('ls-files', '--others', '--exclude-standard')).toBe('');
    expect(await changes()).toEqual(before);
    const output = await patch(before.snapshot);
    if (output.operation !== 'patch') throw new Error();
    expect(output.data.patch).not.toContain('ignored bytes');
  },
);

it('rejects case-only path collisions in patch exports', async () => {
  git('mv', 'edited', 'tmp_case_name');
  git('mv', 'tmp_case_name', 'Edited');
  const listed = await changes();
  expect(
    listed.files.some(
      (f) => f.oldPath && f.oldPath.toLowerCase() === f.path.toLowerCase(),
    ),
  ).toBe(true);
  await expect(patch(listed.snapshot)).rejects.toMatchObject({ status: 409 });
});

it.each([
  ['ς', 'Σ'],
  ['ı', 'I'],
])('checks disk aliases when renaming %s to %s', async (from, to) => {
  write(from, 'letters\n');
  git('add', from);
  git('commit', '-qm', 'unicode name');
  ctx.baseCommit = git('rev-parse', 'HEAD');
  const sameFile = existsSync(join(dir, to));
  git('mv', from, 'temporary');
  git('mv', 'temporary', to);
  git('commit', '-qm', 'rename');
  const listed = await changes();
  expect(listed.files).toEqual([{ path: to, oldPath: from, status: 'R' }]);
  const result = patch(listed.snapshot);
  if (sameFile) await expect(result).rejects.toMatchObject({ status: 409 });
  else await expect(result).resolves.toMatchObject({ operation: 'patch' });
});

it('allows a distinct new file when the previous spelling is now ignored', async () => {
  write('ı', 'old\n');
  if (existsSync(join(dir, 'I'))) return;
  git('add', 'ı');
  git('commit', '-qm', 'tracked dotless i');
  ctx.baseCommit = git('rev-parse', 'HEAD');
  git('rm', '--cached', 'ı');
  write('.gitignore', 'ı\n');
  write('ı', 'ignored bytes\n');
  write('I', 'different file\n');
  const output = await patch((await changes()).snapshot);
  if (output.operation !== 'patch') throw new Error();
  expect(output.data.patch).toContain('+different file');
  expect(output.data.patch).not.toContain('ignored bytes');
});

it('accepts exactly 2 MiB of serialized UTF-8 and rejects one more byte without truncation', async () => {
  const size = 2 * 1024 * 1024;
  const sample = '中"';
  write('large', sample);
  const header = Buffer.byteLength(
    JSON.stringify(await patch((await changes()).snapshot)),
  );
  const content = sample + 'x'.repeat(size - header);
  write('large', content);
  const exact = await patch((await changes()).snapshot);
  expect(Buffer.byteLength(JSON.stringify(exact))).toBe(size);
  write('large', content + 'x');
  await expect(patch((await changes()).snapshot)).rejects.toMatchObject({
    status: 409,
    message: 'Session changes exceed 2 MiB',
  });
});

it.skipIf(process.platform === 'win32')(
  'ignores early stdin closure without masking a failed git exit',
  async () => {
    write('normal', 'public\n');
    await withGitShim(
      (rg) =>
        [
          'for arg do',
          '  if [ "$arg" = rev-parse ]; then',
          '    exec 0<&-',
          `    exec "${rg}" "$@" </dev/null`,
          '  fi',
          'done',
        ].join('\n'),
      async () => {
        expect((await changes()).files).toEqual([
          { path: 'normal', status: 'A' },
        ]);
      },
    );
    await withGitShim(
      () =>
        [
          'for arg do',
          '  if [ "$arg" = cat-file ]; then',
          '    exec 0<&-',
          '    exit 42',
          '  fi',
          'done',
        ].join('\n'),
      async () => {
        await expect(changes()).rejects.toMatchObject({ status: 409 });
      },
    );
  },
);

it('applies the 10,000 path cap independently to each side', () => {
  expect(withinPathLimit(5050, 5050)).toBe(true);
  expect(withinPathLimit(10000, 10000)).toBe(true);
  expect(withinPathLimit(10000, 10001)).toBe(false);
  expect(withinPathLimit(10001, 10000)).toBe(false);
});

it('rejects more than 10,000 current visible paths', async () => {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: ctx.root,
    env: {
      PATH: process.env['PATH'],
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    input: 'y',
    encoding: 'utf8',
  }).trim();
  const lines =
    Array.from(
      { length: 10001 },
      (_, i) => `100644 ${blob} 0\textra/u${i}`,
    ).join('\n') + '\n';
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: ctx.root,
    env: {
      PATH: process.env['PATH'],
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    input: lines,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  await expect(changes()).rejects.toMatchObject({ status: 409 });
});

it('rejects hard-linked files until their link count is one', async () => {
  const outsideDir = mkdtempSync(join(tmpdir(), 'g6-hard-'));
  const outside = join(outsideDir, 'outside');
  writeFileSync(outside, 'external bytes\n');
  linkSync(outside, join(dir, 'hard'));
  try {
    await expect(changes()).rejects.toMatchObject({ status: 409 });
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
  expect((await changes()).files).toEqual([{ path: 'hard', status: 'A' }]);
});

it
  .skipIf(process.platform === 'win32')
  .each(['workspace bytes', 'core.filemode'])(
  'rejects a patch on %s drift during export',
  async (change) => {
    git('config', 'core.filemode', 'true');
    write('edited', 'first-version\n');
    const snapshot = (await changes()).snapshot;
    await withGitShim(
      (rg) =>
        [
          'for arg do',
          '  if [ "$arg" = --name-status ]; then',
          change === 'core.filemode'
            ? `    "${rg}" -C ${JSON.stringify(dir)} config core.filemode false`
            : `    printf 'mutated-during-export\\n' > ${JSON.stringify(join(dir, 'edited'))}`,
          '    break',
          '  fi',
          'done',
        ].join('\n'),
      async () => {
        await expect(patch(snapshot)).rejects.toMatchObject({ status: 409 });
        if (change === 'core.filemode') {
          expect(git('config', '--bool', 'core.filemode')).toBe('false');
        } else {
          expect(readFileSync(join(dir, 'edited'), 'utf8')).toBe(
            'mutated-during-export\n',
          );
        }
      },
    );
  },
);

it.skipIf(process.platform === 'win32')(
  'fails closed rather than omitting an unsafe untracked path from export',
  async () => {
    for (const name of ['run-12:30.log', 'a\u2028b.txt', 'a\u2029b.txt']) {
      write(name, 'private');
      await expect(changes()).rejects.toMatchObject({ status: 409 });
      rmSync(join(dir, name));
    }
    expect((await changes()).files).toEqual([]);
  },
);

it('lists binary edits but refuses the whole patch', async () => {
  write('new', 'ok');
  write('edited', 'a\0b');
  const result = await changes();
  expect(result.files).toContainEqual({ path: 'edited', status: 'binary' });
  await expect(patch(result.snapshot)).rejects.toMatchObject({ status: 409 });
});

it('fails closed on bad requests, missing, expression, unrelated and unborn bases', async () => {
  await expect(
    run(ctx, { operation: 'changes', extra: true } as { operation: 'changes' }),
  ).rejects.toMatchObject({ status: 400 });
  for (const baseCommit of [
    '',
    'HEAD',
    '0'.repeat(40),
    git('commit-tree', 'HEAD^{tree}', '-m', 'other'),
  ])
    await expect(
      run({ ...ctx, baseCommit }, { operation: 'changes' }),
    ).rejects.toMatchObject({ status: 409 });
  git('switch', '-q', '--orphan', 'empty');
  await expect(changes()).rejects.toMatchObject({ status: 409 });
});

it('rejects conflicts even after merge metadata is removed', async () => {
  git('switch', '-qc', 'other');
  write('edited', 'other');
  git('commit', '-qam', 'other');
  git('switch', '-q', 'main');
  write('edited', 'main');
  git('commit', '-qam', 'main');
  expect(() => git('merge', 'other')).toThrow();
  git('merge', '--quit');
  expect(git('ls-files', '-u')).not.toBe('');
  await expect(changes()).rejects.toMatchObject({ status: 409 });
});

it('rejects missing index, oversized files and cancelled reads', async () => {
  await expect(
    run({ ...ctx, signal: AbortSignal.abort() }, { operation: 'changes' }),
  ).rejects.toMatchObject({ status: 409 });
  write('huge', 'x'.repeat(16 * 1024 * 1024));
  await expect(changes()).rejects.toMatchObject({ status: 409 });
  rmSync(join(dir, 'huge'));
  rmSync(join(dir, '.git/index'));
  await expect(changes()).rejects.toMatchObject({ status: 409 });
});

it.skipIf(process.platform === 'win32')(
  'does not follow links or export incomplete coverage',
  async () => {
    expect((await changes()).files).toEqual([]);
    symlinkSync('.git/config', join(dir, 'link'));
    await expect(changes()).rejects.toMatchObject({ status: 409 });
    rmSync(join(dir, 'link'));
    git('init', '-q', 'nested');
    await expect(changes()).rejects.toMatchObject({ status: 409 });
  },
);
