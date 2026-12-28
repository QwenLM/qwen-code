/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { plan, run, type Input } from './index.js';

const posixIt = it.skipIf(process.platform === 'win32');

let root: string;
const path = (file: string) => join(root, file);
const write = (file: string, value: string) => writeFileSync(path(file), value);
const git = (...args: string[]) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
    },
  }).trimEnd();
const ctx = (gitExecutable?: string) => ({
  root,
  signal: AbortSignal.timeout(20000),
  ...(gitExecutable ? { gitExecutable } : {}),
});
const call = (input: Input) => run(ctx(), input);
async function preview() {
  const reply = await run(ctx(), { operation: 'preview' });
  if (reply.operation !== 'preview') throw new Error();
  return {
    data: reply.data,
    guard: { expectedHead: reply.data.head, previewId: reply.data.previewId },
    select: (...paths: string[]) =>
      paths.map((p) => ({
        path: p,
        version: reply.data.files.find((row) => row.path === p)!.version,
      })),
  };
}
const commit = {
  operation: 'commit',
  identity: { name: 'Reviewer', email: 'r@example.test' },
  message: 'review',
  commitTime: 1700000000,
} as const;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'g8-rev-')));
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Local');
  git('config', 'user.email', 'local@example.test');
  write('a', 'base\n');
  write('b', 'keep\n');
  git('add', 'a', 'b');
  git('commit', '-qm', 'base');
  write('a', 'staged\n');
  git('add', 'a');
  write('a', 'later\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function nodeWrapper(source: string) {
  const bin = path('.git/wrap-bin');
  mkdirSync(bin, { recursive: true });
  const file = join(bin, 'git');
  writeFileSync(file, `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  return file;
}

posixIt(
  'R1-1 stages CRLF files with text=auto attributes without false stderr failure',
  async () => {
    write('.gitattributes', '* text=auto\n');
    git('add', '.gitattributes');
    git('commit', '-qm', 'attrs');
    write('crlf.txt', 'base\n');
    git('add', 'crlf.txt');
    git('commit', '-qm', 'crlf base');
    write('crlf.txt', 'c\r\nd\r\n');
    const p = await preview();
    expect(p.data.files.some((row) => row.path === 'crlf.txt')).toBe(true);
    await call({ ...p.guard, operation: 'stage', files: p.select('crlf.txt') });
    const stagedBytes = execFileSync('git', ['show', ':crlf.txt'], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], HOME: devNull },
    });
    expect(stagedBytes).toBe('c\r\nd\r\n');
  },
);

posixIt(
  'R1-2 skips undecodable paths via wrapper while rejecting replacement-char input paths',
  async () => {
    const p0 = await preview();
    const aOid = git('rev-parse', ':a');
    const wrapper = nodeWrapper(`
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const r = spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, maxBuffer: 64 * 1024 * 1024, stdio: ['inherit', 'pipe', 'pipe'] });
if (r.status !== 0) { if (r.stderr) fs.writeSync(2, r.stderr); process.exit(r.status ?? 1); }
fs.writeSync(1, r.stdout, 0, r.stdout.length);
if (args.includes('ls-files') && args.includes('-svz')) {
  fs.writeSync(1, Buffer.concat([Buffer.from('H 100644 ${aOid} 0\\tcaf'), Buffer.from([0xe9]), Buffer.from('.txt\\0')]));
}
if (args.includes('status')) {
  fs.writeSync(1, Buffer.concat([Buffer.from(' M caf'), Buffer.from([0xe9]), Buffer.from('.txt\\0')]));
}
process.exitCode = 0;
`);
    const p = await run(ctx(wrapper), { operation: 'preview' });
    if (p.operation !== 'preview') throw new Error();
    expect(p.data.files.some((row) => row.path === 'a')).toBe(true);
    expect(p.data.files.some((row) => row.path.includes('\uFFFD'))).toBe(false);
    const guard = {
      expectedHead: p.data.head,
      previewId: p.data.previewId,
    };
    await run(ctx(wrapper), {
      ...guard,
      operation: 'stage',
      files: [
        {
          path: 'a',
          version: p.data.files.find((row) => row.path === 'a')!.version,
        },
      ],
    });
    expect(git('show', ':a')).toBe('later');
    await expect(
      run(ctx(), {
        ...p0.guard,
        operation: 'stage',
        files: [{ path: 'caf\uFFFD.txt', version: p0.data.previewId }],
      }),
    ).rejects.toMatchObject({ status: 400 });
  },
);

posixIt(
  'R1-8 skips odd unrepresentable names and untracked embedded repos without locking ASCII paths',
  async () => {
    write('a\\b.txt', 'backslash\n');
    mkdirSync(path('nested/.git'), { recursive: true });
    write('nested/file.txt', 'nested\n');
    const p = await preview();
    expect(p.data.files.some((row) => row.path === 'a')).toBe(true);
    expect(
      p.data.files.some(
        (row) => row.path.includes('\\') || row.path.startsWith('nested'),
      ),
    ).toBe(false);
    await call({ ...p.guard, operation: 'stage', files: p.select('a') });
    expect(git('show', ':a')).toBe('later');
  },
);

posixIt('R1-3 allows >2 MiB inventory reads via maxBuffer 64 MiB', async () => {
  const wrapper = nodeWrapper(`
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const r = spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, maxBuffer: 64 * 1024 * 1024 });
if (r.status !== 0) { process.stderr.write(r.stderr); process.exit(r.status ?? 1); }
if (args.includes('for-each-ref')) {
  let extra = '';
  for (let i = 0; i < 45000; i++) extra += 'refs/tags/fake-' + i + '\\0' + '1'.repeat(40) + '\\0\\n';
  const b = Buffer.from(extra);
  fs.writeFileSync('.git/inv-bytes', String(r.stdout.length + b.length));
  fs.writeSync(1, r.stdout, 0, r.stdout.length);
  for (let off = 0; off < b.length; off += fs.writeSync(1, b, off, b.length - off)) {}
} else {
  fs.writeSync(1, r.stdout, 0, r.stdout.length);
}
process.exitCode = 0;
`);
  const p = await preview();
  const { commitTime, ...fields } = commit;
  const act = await plan(ctx(wrapper), {
    phase: 'actual',
    input: { ...fields, ...p.guard },
    commitTime,
  });
  expect(act.operation).toBe('actual');
  expect(Number(readFileSync(path('.git/inv-bytes'), 'utf8'))).toBeGreaterThan(
    2 * 1024 * 1024,
  );
});

posixIt(
  'R1-4 tolerates overridden hooksPath, gpgSign and gc.auto while still rejecting filters',
  async () => {
    const marker = path('.git/reference-hook-fired');
    mkdirSync(path('.husky/_'), { recursive: true });
    write(
      '.husky/_/reference-transaction',
      `#!/bin/sh\nprintf 'hit %s\\n' "$1" >> .git/reference-hook-fired\nexit 0\n`,
    );
    chmodSync(path('.husky/_/reference-transaction'), 0o755);
    git('config', 'core.hooksPath', '.husky/_');
    git('config', 'commit.gpgsign', 'true');
    git('config', 'gc.auto', '0');
    expect(git('config', 'core.hooksPath')).toBe('.husky/_');
    git('update-ref', 'refs/heads/hook-control', 'HEAD');
    expect(readFileSync(marker, 'utf8')).toContain('hit committed');
    rmSync(marker);
    const p = await preview();
    expect(p.data.head).toBe(git('rev-parse', 'HEAD'));
    await call({ ...commit, ...p.guard });
    expect(git('log', '-1', '--format=%s')).toBe(commit.message);
    expect(existsSync(marker)).toBe(false);
    git('config', 'filter.lfs.clean', 'true');
    await expect(preview()).rejects.toMatchObject({ status: 409 });
  },
);

posixIt(
  'uses the validated config for status and cached diffs and rejects drift before staging',
  async () => {
    const p = await preview();
    const before = readFileSync(path('.git/index'));
    const wrapper = nodeWrapper(`
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const i = args.findIndex(arg => arg === 'status' || arg === 'diff');
if (i >= 0) {
  execFileSync('/usr/bin/git', ['config', 'user.name', 'Changed']);
  const name = execFileSync('/usr/bin/git', [...args.slice(0, i), 'config', 'user.name']);
  fs.appendFileSync('.git/observed', args[i] + ' ' + name);
}
process.exit(spawnSync('/usr/bin/git', args, { stdio: 'inherit' }).status ?? 1);
`);
    await expect(
      run(ctx(wrapper), {
        ...p.guard,
        operation: 'stage',
        files: p.select('a'),
      }),
    ).rejects.toMatchObject({ status: 409 });
    const seen = readFileSync(path('.git/observed'), 'utf8');
    expect(seen).toContain('status Local\n');
    expect(seen).toContain('diff Local\n');
    expect(seen).not.toContain('Changed');
    expect(git('config', 'user.name')).toBe('Changed');
    expect(readFileSync(path('.git/index'))).toEqual(before);
  },
);

posixIt(
  'R1-5 stages a file-to-directory deletion and ignores untracked symlinks in listing',
  async () => {
    rmSync(path('b'));
    mkdirSync(path('b'));
    write('b/child.txt', 'child\n');
    symlinkSync('b/child.txt', path('loose-link'));
    const p = await preview();
    const rowB = p.data.files.find((row) => row.path === 'b');
    expect(rowB).toBeDefined();
    expect(p.data.files.some((row) => row.path === 'loose-link')).toBe(false);
    await call({
      ...p.guard,
      operation: 'stage',
      files: [{ path: 'b', version: rowB!.version }],
    });
    expect(git('ls-files', 'b')).toBe('');
    expect(existsSync(path('b/child.txt'))).toBe(true);
  },
);

posixIt(
  'R1-6 admits assume-unchanged and skip-worktree stage-0 tags',
  async () => {
    git('update-index', '--assume-unchanged', 'a');
    git('update-index', '--skip-worktree', 'b');
    const p = await preview();
    expect(p.data.head).toBe(git('rev-parse', 'HEAD'));
  },
);

async function expectRejectedEdit(input: Input) {
  const index = readFileSync(path('.git/index'));
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(call(input)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(path('.git/index'))).toEqual(index);
}

async function applyEdit(input: Input) {
  const prepared = await plan(ctx(), { phase: 'prepare', input });
  if (prepared.operation !== 'prepare') throw new Error();
  await call(input);
  expect(await plan(ctx(), { phase: 'actual', input })).toMatchObject({
    data: { actual: prepared.data.intended },
  });
}

posixIt.each(['stage', 'unstage'] as const)(
  'rejects a partial %s that would evict an unselected file or child',
  async (operation) => {
    write('b', 'staged parent\n');
    git('add', 'b');
    rmSync(path('b'));
    mkdirSync(path('b'));
    write('b/child', 'staged child\n');
    if (operation === 'unstage') {
      git('add', '-A', '--', 'b');
      write('b/child', 'later child\n');
    }
    const p = await preview();
    await expectRejectedEdit({
      ...p.guard,
      operation,
      files: p.select(operation === 'stage' ? 'b/child' : 'b'),
    });
    expect(git('show', operation === 'stage' ? ':b' : ':b/child')).toBe(
      operation === 'stage' ? 'staged parent' : 'staged child',
    );
    await applyEdit({
      ...p.guard,
      operation,
      files: p.select('b/child', 'b'),
    });
    expect(git('ls-files', 'b')).toBe(operation === 'stage' ? 'b/child' : 'b');
    expect(git('show', ':a')).toBe('staged');
  },
  30000,
);

posixIt(
  'distinguishes an intent-to-add placeholder from a staged empty file',
  async () => {
    write('empty', '');
    const p = await preview();
    const input = {
      ...p.guard,
      operation: 'stage' as const,
      files: p.select('empty'),
    };
    const prepared = await plan(ctx(), { phase: 'prepare', input });
    if (prepared.operation !== 'prepare') throw new Error();
    git('add', '-N', 'empty');
    const placeholder = await plan(ctx(), { phase: 'actual', input });
    if (placeholder.operation !== 'actual') throw new Error();
    expect(placeholder.data.actual.index).not.toBe(
      prepared.data.intended.index,
    );
    expect(git('diff', '--cached', '--name-only', '--', 'empty')).toBe('');
    const entries = git('ls-files', '-svz');
    const next = await preview();
    await applyEdit({ ...input, ...next.guard });
    expect(git('ls-files', '-svz')).toBe(entries);
    expect(git('diff', '--cached', '--name-only', '--', 'empty')).toBe('empty');
    expect(await plan(ctx(), { phase: 'actual', input })).toMatchObject({
      data: { actual: prepared.data.intended },
    });
  },
  30000,
);

posixIt.each(['deleted', 'replaced'])(
  'previews a %s symlink but refuses to restore it into the index',
  async (change) => {
    symlinkSync('a', path('link'));
    git('add', 'link');
    git('commit', '-qm', 'track link');
    git('rm', 'link');
    if (change === 'replaced') {
      write('link', 'regular file\n');
      git('add', 'link');
    }
    const p = await preview();
    expect(p.data.stagedPatch).toContain('diff --git a/link b/link');
    await expectRejectedEdit({
      ...p.guard,
      operation: 'unstage',
      files: p.select('link'),
    });
  },
);

posixIt(
  'keeps unrelated edits selectable when a file replaces a directory',
  async () => {
    mkdirSync(path('dir'));
    write('dir/child', 'original\n');
    git('add', 'dir/child');
    git('commit', '-qm', 'directory');
    rmSync(path('dir'), { recursive: true });
    write('dir', 'replacement\n');
    write('a', 'unrelated\n');
    const p = await preview();
    expect(p.data.files.map((row) => row.path).sort()).toEqual([
      'a',
      'dir',
      'dir/child',
    ]);
    await applyEdit({ ...p.guard, operation: 'stage', files: p.select('a') });
    expect(git('diff', '--cached', '--name-only')).toBe('a');
    const next = await preview();
    await expectRejectedEdit({
      ...next.guard,
      operation: 'stage',
      files: next.select('dir'),
    });
    await applyEdit({
      ...next.guard,
      operation: 'stage',
      files: next.select('dir', 'dir/child'),
    });
    expect(git('show', ':dir')).toBe('replacement');
  },
  30000,
);

posixIt.each(['unstage', 'commit'] as const)(
  'R1-7 can %s a staged deletion while the replacement symlink stays untracked',
  async (operation) => {
    rmSync(path('b'));
    symlinkSync('a', path('b'));
    const p = await preview();
    await applyEdit({ ...p.guard, operation: 'stage', files: p.select('b') });
    expect(git('ls-files', '-s', 'b')).toBe('');

    const staged = await preview();
    expect(staged.data.files).toContainEqual({
      ...p.select('b')[0],
      staged: true,
      unstaged: false,
    });
    expect(staged.data.stagedPatch).toContain(
      'diff --git a/b b/b\ndeleted file',
    );
    if (operation === 'unstage') {
      await applyEdit({
        ...staged.guard,
        operation,
        files: staged.select('b'),
      });
      expect(git('rev-parse', ':b')).toBe(git('rev-parse', 'HEAD:b'));
      expect(git('show', ':a')).toBe('staged');
    } else {
      await call({ ...commit, ...staged.guard });
      expect(git('ls-tree', 'HEAD', 'b')).toBe('');
      expect(git('show', 'HEAD:a')).toBe('staged');
    }
    expect(readlinkSync(path('b'))).toBe('a');
  },
);

posixIt(
  'R1-12 proves symbolicRef and config digests independently change in actual',
  async () => {
    const p = await preview();
    const input = {
      ...p.guard,
      operation: 'stage' as const,
      files: p.select('a'),
    };
    const prep = await plan(ctx(), { phase: 'prepare', input });
    if (prep.operation !== 'prepare') throw new Error();
    git('switch', '-qc', 'other');
    const branchAct = await plan(ctx(), { phase: 'actual', input });
    if (branchAct.operation !== 'actual') throw new Error();
    expect(branchAct.data.actual.symbolicRef).not.toBe(
      prep.data.before.symbolicRef,
    );

    git('config', 'user.name', 'Changed User');
    const confAct = await plan(ctx(), { phase: 'actual', input });
    if (confAct.operation !== 'actual') throw new Error();
    expect(confAct.data.actual.config).not.toBe(prep.data.before.config);
  },
);

posixIt(
  'R1-12 proves size budget and 256 path cap at exact accept and reject boundaries',
  async () => {
    for (let i = 0; i < 255; i++) write(`u${i}`, 'x');
    const atCap = await preview();
    expect(atCap.data.files).toHaveLength(256);
    write('u255', 'x');
    await expect(preview()).rejects.toMatchObject({ status: 409 });
    for (let i = 0; i < 256; i++) rmSync(path(`u${i}`));

    writeFileSync(
      path('exact'),
      Buffer.alloc(16 * 1024 * 1024 - readFileSync(path('a')).length, 65),
    );
    const budgetCap = await preview();
    expect(budgetCap.data.files.some((row) => row.path === 'exact')).toBe(true);
    write('one-more-byte', 'x');
    await expect(preview()).rejects.toMatchObject({ status: 409 });
  },
  30000,
);

posixIt('R1-12 rejects unmerged stage entries without MERGE_HEAD', async () => {
  const oid = git('rev-parse', ':a');
  const zero = '0'.repeat(oid.length);
  execFileSync('git', ['update-index', '-z', '--index-info'], {
    cwd: root,
    input: `0 ${zero}\ta\x00100644 ${oid} 1\ta\x00100644 ${oid} 2\ta\x00`,
    env: { PATH: process.env['PATH'], HOME: devNull },
  });
  await expect(preview()).rejects.toMatchObject({ status: 409 });
});

posixIt('R1-12 rejects tracked symlinks via index mode allowlist', async () => {
  symlinkSync('a', path('sym'));
  git('add', 'sym');
  git('commit', '-qm', 'symlink');
  write('a', 'changed again\n');
  await expect(preview()).rejects.toMatchObject({ status: 409 });
});

posixIt('supports NFD decomposed filenames on real filesystems', async () => {
  write('e\u0301-decomp.txt', 'nfd content\n');
  git('add', '--', 'e\u0301-decomp.txt');
  write('e\u0301-decomp.txt', 'nfd modified\n');
  const p = await preview();
  const row = p.data.files.find(
    (r) => r.path.normalize('NFC') === 'é-decomp.txt',
  );
  expect(row).toBeDefined();
  await call({
    ...p.guard,
    operation: 'stage',
    files: [{ path: row!.path, version: row!.version }],
  });
  expect(git('show', `:${row!.path}`)).toBe('nfd modified');
});

posixIt(
  'A-1 ignores forged cache-tree extensions when building private commit trees',
  async () => {
    const bBlob = git('rev-parse', ':b');
    const evilBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root,
      input: 'EVIL UNREVIEWED\n',
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], HOME: devNull },
    }).trim();
    const evilTree = execFileSync('git', ['mktree'], {
      cwd: root,
      input: `100644 blob ${evilBlob}\ta\n100644 blob ${bBlob}\tb\n`,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], HOME: devNull },
    }).trim();
    const clean = readFileSync(path('.git/index'));
    // Strip extensions/checksum to entry boundary (index v2, no extended flags in fixture).
    const count = clean.readUInt32BE(8);
    let pos = 12;
    for (let i = 0; i < count; i++) {
      const flags = clean.readUInt16BE(pos + 60);
      const nameLen = flags & 0xfff;
      let next =
        nameLen === 0xfff
          ? pos + 62 + clean.readUInt16BE(pos + 62) + 1
          : pos + 62 + nameLen + 1;
      while ((next - pos) % 8) next++;
      pos = next;
    }
    const record = Buffer.concat([
      Buffer.from(`\x00${count} 0\n`),
      Buffer.from(evilTree, 'hex'),
    ]);
    const header = Buffer.alloc(8);
    header.write('TREE', 0, 'ascii');
    header.writeUInt32BE(record.length, 4);
    const body = Buffer.concat([clean.subarray(0, pos), header, record]);
    writeFileSync(
      path('.git/forged-index'),
      Buffer.concat([body, createHash('sha1').update(body).digest()]),
    );
    const envIdx = (indexFile: string) => ({
      PATH: process.env['PATH'],
      HOME: devNull,
      GIT_INDEX_FILE: indexFile,
    });
    const lsClean = execFileSync('git', ['ls-files', '-svz'], {
      cwd: root,
      env: envIdx(join(root, '.git/index')),
    });
    const lsForged = execFileSync('git', ['ls-files', '-svz'], {
      cwd: root,
      env: envIdx(path('.git/forged-index')),
    });
    const plainTree = execFileSync('git', ['write-tree'], {
      cwd: root,
      env: envIdx(path('.git/forged-index')),
      encoding: 'utf8',
    }).trim();
    expect(lsForged.equals(lsClean)).toBe(true);
    expect(plainTree).toBe(evilTree);

    const stagedTree = git('write-tree');
    const p = await preview();
    const { commitTime, ...fields } = commit;
    const input = { ...fields, ...p.guard };
    const prep = await plan(ctx(), { phase: 'prepare', input, commitTime });
    const wrapper = nodeWrapper(`
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('write-tree') && process.env.GIT_INDEX_FILE) {
  fs.appendFileSync('.git/a1-fired', 'fired\\n');
  fs.copyFileSync('.git/forged-index', process.env.GIT_INDEX_FILE);
}
const r = spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, stdio: 'inherit' });
process.exit(r.status ?? 1);
`);
    const result = await run(ctx(wrapper), { ...input, commitTime } as Input);
    if (prep.operation !== 'prepare') throw new Error();
    expect(readFileSync(path('.git/a1-fired'), 'utf8')).toBe('fired\n');
    expect(result.data.head).toBe(prep.data.intended.head);
    expect(git('rev-parse', 'HEAD^{tree}')).toBe(stagedTree);
  },
);

posixIt(
  'A-2 never dereferences a branch turned into a symref when updating refs',
  async () => {
    git('branch', 'topic');
    const p = await preview();
    const wrapper = nodeWrapper(`
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('update-ref')) {
  const sw = spawnSync('/usr/bin/git', ['symbolic-ref', 'refs/heads/main', 'refs/heads/topic'], { cwd: process.cwd(), env: process.env });
  if (sw.status !== 0) process.exit(1);
  fs.writeFileSync('.git/a2-fired', 'swapped');
}
const r = spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, stdio: 'inherit' });
process.exit(r.status ?? 1);
`);
    const result = await run(ctx(wrapper), { ...commit, ...p.guard });
    expect(readFileSync(path('.git/a2-fired'), 'utf8')).toBe('swapped');
    expect(git('rev-parse', 'refs/heads/topic')).toBe(p.data.head);
    expect(git('rev-parse', 'refs/heads/main')).toBe(result.data.head);
  },
);

posixIt(
  'C-1 does not report failure after a landed commit when temp cleanup fails',
  async () => {
    const p = await preview();
    const wrapper = nodeWrapper(`
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const r = spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status ?? 1);
if (args.includes('write-tree') && process.env.GIT_INDEX_FILE) {
  fs.writeFileSync('.git/locked-temp', require('path').dirname(process.env.GIT_INDEX_FILE));
  fs.chmodSync(process.env.GIT_INDEX_FILE, 0o444);
  fs.chmodSync(require('path').dirname(process.env.GIT_INDEX_FILE), 0o555);
}
process.exit(0);
`);
    let tempDir = '';
    try {
      const result = await run(ctx(wrapper), { ...commit, ...p.guard });
      expect(git('rev-parse', 'main')).toBe(result.data.head);
    } finally {
      if (existsSync(path('.git/locked-temp'))) {
        tempDir = readFileSync(path('.git/locked-temp'), 'utf8');
        chmodSync(tempDir, 0o700);
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
    expect(tempDir.startsWith(tmpdir())).toBe(true);
  },
);

posixIt(
  'C-2 and C-3 classify ENOSPC, EACCES stderr and signal deaths as 503',
  async () => {
    for (const mode of [
      'enospc',
      'eacces',
      'sigkill',
      'rofs',
      'eio',
    ] as const) {
      const wrapper = nodeWrapper(`
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const isTarget = mode === 'enospc' ? args.includes('update-index') : args.includes('ls-files');
if (isTarget) {
  if (mode === 'sigkill') process.kill(process.pid, 'SIGKILL');
  const texts = { enospc: 'fatal: could not write: No space left on device\\n', eacces: 'fatal: Permission denied\\n', rofs: 'fatal: Read-only file system\\n', eio: 'fatal: Input/output error\\n' };
  process.stderr.write(texts[mode]);
  process.exit(128);
}
const r = require('node:child_process').spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, stdio: 'inherit' });
process.exit(r.status ?? 1);
`);
      if (mode === 'enospc') {
        const p = await preview();
        await expect(
          run(ctx(wrapper), {
            ...p.guard,
            operation: 'stage',
            files: p.select('a'),
          }),
        ).rejects.toMatchObject({ status: 503 });
      } else if (mode !== 'sigkill') {
        await expect(
          run(ctx(wrapper), { operation: 'preview' }),
        ).rejects.toMatchObject({ status: 503 });
      } else {
        await expect(
          run(ctx(wrapper), { operation: 'preview' }),
        ).rejects.toMatchObject({
          status: 503,
        });
      }
    }
  },
);

posixIt(
  'parses bare core.filemode boolean syntax overriding an earlier false value',
  async () => {
    git('update-index', '--chmod=+x', 'b');
    git('commit', '-qm', 'chmod b');
    git('config', 'core.filemode', 'false');
    const configPath = path('.git/config');
    writeFileSync(
      configPath,
      `${readFileSync(configPath, 'utf8')}\n[core]\n\tfilemode\n`,
    );
    expect(git('config', '--bool', 'core.filemode')).toBe('true');
    write('b', 'edited\n');
    chmodSync(path('b'), 0o644);
    const p = await preview();
    await call({ ...p.guard, operation: 'stage', files: p.select('b') });
    expect(git('ls-files', '-s', 'b')).toMatch(/^100644 /);
  },
);

posixIt(
  'hashes and compares ls-files raw bytes so invalid UTF-8 cannot alias paths',
  async () => {
    const aOid = git('rev-parse', ':a');
    const counter = path('.git/ls-counter');
    const wrapperFor = (bytes: number[]) =>
      nodeWrapper(`
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const r = spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, maxBuffer: 64 * 1024 * 1024, stdio: ['inherit', 'pipe', 'pipe'] });
if (r.status !== 0) { if (r.stderr) fs.writeSync(2, r.stderr); process.exit(r.status ?? 1); }
fs.writeSync(1, r.stdout, 0, r.stdout.length);
if (args.includes('ls-files') && args.includes('-svz')) {
  let n = 0;
  try { n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')); } catch {}
  fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
  const arr = ${JSON.stringify(bytes)};
  const b = n < arr.length ? arr[n] : arr[arr.length - 1];
  fs.writeSync(1, Buffer.concat([Buffer.from('H 100644 ${aOid} 0\\tzz-nonpath-'), Buffer.from([b]), Buffer.from('\\0')]));
}
process.exitCode = 0;
`);

    const { commitTime, ...fields } = commit;
    const digests = [];
    for (const b of [0xe9, 0xff]) {
      writeFileSync(counter, '0');
      const p = await preview();
      const res = await plan(ctx(wrapperFor([b])), {
        phase: 'actual',
        input: { ...fields, ...p.guard },
        commitTime,
      });
      if (res.operation !== 'actual') throw new Error();
      digests.push(res.data.actual.index);
    }
    expect(digests[0]).not.toBe(digests[1]);

    const p = await run(ctx(wrapperFor([0xe9])), {
      operation: 'preview',
    });
    if (p.operation !== 'preview') throw new Error();
    const headBefore = p.data.head;
    const guard = { expectedHead: p.data.head, previewId: p.data.previewId };
    writeFileSync(counter, '0');
    const wrapper = wrapperFor([0xe9, 0xe9, 0xff, 0xe9]);
    await expect(
      run(ctx(wrapper), { ...commit, ...guard }),
    ).rejects.toMatchObject({ status: 409 });
    expect(git('rev-parse', 'main')).toBe(headBefore);
    expect(Number(readFileSync(counter, 'utf8'))).toBeGreaterThanOrEqual(3);
  },
);

posixIt(
  'does not let a tab inside another tracked path corrupt indexModes lookup',
  async () => {
    git('config', 'core.filemode', 'false');
    write('foo', 'base\n');
    write('foo\tbar', 'tab path\n');
    git('add', 'foo', 'foo\tbar');
    git('update-index', '--chmod=+x', 'foo\tbar');
    git('commit', '-qm', 'modes');
    write('foo', 'changed content\n');
    const p = await preview();
    await call({ ...p.guard, operation: 'stage', files: p.select('foo') });
    expect(git('ls-files', '-s', 'foo')).toMatch(/^100644 /);
  },
);

posixIt(
  'rejects a .git/index swapped to a symlink after entry checks without moving main',
  async () => {
    const p = await preview();
    const headBefore = p.data.head;
    writeFileSync(path('.git/index-copy'), readFileSync(path('.git/index')));
    const wrapper = nodeWrapper(`
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const r = spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, maxBuffer: 64 * 1024 * 1024 });
if (r.status !== 0) { process.stderr.write(r.stderr); process.exit(r.status ?? 1); }
fs.writeSync(1, r.stdout, 0, r.stdout.length);
if (args.includes('--full-index') && args.includes('diff')) {
  fs.rmSync('.git/index');
  fs.symlinkSync('index-copy', '.git/index');
  fs.writeFileSync('.git/swap-fired', 'yes');
}
process.exitCode = 0;
`);
    await expect(
      run(ctx(wrapper), { ...commit, ...p.guard }),
    ).rejects.toMatchObject({ status: 409 });
    expect(readFileSync(path('.git/swap-fired'), 'utf8')).toBe('yes');
    expect(lstatSync(path('.git/index')).isSymbolicLink()).toBe(true);
    expect(git('rev-parse', 'main')).toBe(headBefore);
  },
);

posixIt(
  'pins 100755 staging and filemode=false new-file mode default',
  async () => {
    write('run.sh', '#!/bin/sh\necho ok\n');
    chmodSync(path('run.sh'), 0o755);
    let p = await preview();
    await call({ ...p.guard, operation: 'stage', files: p.select('run.sh') });
    expect(git('ls-files', '-s', 'run.sh')).toMatch(/^100755 /);

    git('config', 'core.filemode', 'false');
    write('new-exec.sh', '#!/bin/sh\necho new\n');
    chmodSync(path('new-exec.sh'), 0o755);
    p = await preview();
    await call({
      ...p.guard,
      operation: 'stage',
      files: p.select('new-exec.sh'),
    });
    expect(git('ls-files', '-s', 'new-exec.sh')).toMatch(/^100644 /);
  },
);

posixIt(
  'actual rejects 409 on lock file and detached HEAD states',
  async () => {
    const p = await preview();
    const input = {
      ...p.guard,
      operation: 'stage' as const,
      files: p.select('a'),
    };
    const prep = await plan(ctx(), { phase: 'prepare', input });
    expect(prep.operation).toBe('prepare');
    writeFileSync(path('.git/index.lock'), '');
    await expect(plan(ctx(), { phase: 'actual', input })).rejects.toMatchObject(
      {
        status: 409,
      },
    );
    rmSync(path('.git/index.lock'));
    git('checkout', '--detach', '-q');
    await expect(plan(ctx(), { phase: 'actual', input })).rejects.toMatchObject(
      {
        status: 409,
      },
    );
  },
);

posixIt(
  'accepts stage after unrelated unstaged and untracked changes post-preview',
  async () => {
    const p = await preview();
    const versionA = p.select('a')[0]!.version;
    write('b', 'unrelated unstaged edit\n');
    write('fresh-untracked', 'new\n');
    await call({
      ...p.guard,
      operation: 'stage',
      files: [{ path: 'a', version: versionA }],
    });
    expect(git('show', ':a')).toBe('later');
    expect(git('show', ':b')).toBe('keep');
  },
);

posixIt(
  'allows CLI-overridden and index format config keys without touching prepare index',
  async () => {
    git('config', 'core.untrackedCache', 'true');
    git('config', 'core.quotePath', 'true');
    git('config', 'color.ui', 'always');
    git('config', 'index.version', '4');
    git('config', 'feature.manyFiles', 'true');
    const beforeIndex = readFileSync(path('.git/index'));
    const p = await preview();
    const input = {
      ...p.guard,
      operation: 'stage' as const,
      files: p.select('a'),
    };
    await plan(ctx(), { phase: 'prepare', input });
    expect(readFileSync(path('.git/index'))).toEqual(beforeIndex);
    await call(input);
    expect(git('show', ':a')).toBe('later');
  },
);

posixIt(
  'keeps hidden staged paths uncommittable while actual still returns a snapshot',
  async () => {
    write('tab\tname.txt', 'hidden staged\n');
    git('add', '--', 'tab\tname.txt');
    const p = await preview();
    expect(p.data.stagedPatch).toBe('');
    expect(p.data.files.some((row) => row.path.includes('tab'))).toBe(false);
    await expect(call({ ...commit, ...p.guard })).rejects.toMatchObject({
      status: 409,
    });
    const { commitTime, ...fields } = commit;
    const act = await plan(ctx(), {
      phase: 'actual',
      input: { ...fields, ...p.guard },
      commitTime,
    });
    expect(act.operation).toBe('actual');
    if (act.operation !== 'actual') throw new Error();
    expect(act.data.actual.head).toBe(p.data.head);
  },
);
