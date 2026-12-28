/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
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
const call = (input: Input) =>
  run({ root, signal: new AbortController().signal }, input);
async function preview() {
  const reply = await call({ operation: 'preview' });
  if (reply.operation !== 'preview') throw new Error();
  const { head, previewId, files } = reply.data;
  return {
    ...reply.data,
    guard: { expectedHead: head, previewId },
    select: (...paths: string[]) =>
      paths.map((path) => ({
        path,
        version: files.find((row) => row.path === path)!.version,
      })),
  };
}
const commit = {
  operation: 'commit',
  identity: { name: 'One Time', email: 'one@example.test' },
  message: 'Only staged',
  commitTime: 1700000000,
} as const;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'g8-')));
  git('init', '-q', '-b', 'main');
  git('config', '--local', 'user.name', 'Local');
  git('config', '--local', 'user.email', 'local@example.test');
  write('a', 'base\n');
  write('b', 'keep\n');
  git('add', 'a', 'b');
  git('commit', '-qm', 'base');
  write('a', 'staged\n');
  git('add', 'a');
  write('a', 'later\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function metadata() {
  return {
    index: readFileSync(path('.git/index')),
    objects: readdirSync(path('.git/objects'), { recursive: true }).sort(),
    refs: git('show-ref', '--head'),
    logs: git('reflog', '--all'),
  };
}

posixIt.each(['stage', 'unstage', 'commit'] as const)(
  'predicts %s without touching repository metadata',
  async (operation) => {
    write(':*', 'new');
    rmSync(path('b'));
    if (operation !== 'stage') git('add', '-A');
    const p = await preview();
    const { commitTime, ...fields } = commit;
    const input =
      operation === 'commit'
        ? { ...p.guard, ...fields }
        : { ...p.guard, operation, files: p.select('a', 'b', ':*') };
    const ctx = { root, signal: AbortSignal.timeout(15000) };
    const observe = (phase: string) =>
      plan(ctx, {
        phase,
        input,
        ...(operation === 'commit' && { commitTime }),
      });
    const original = metadata();
    const prepared = await observe('prepare');
    if (prepared.operation !== 'prepare') throw new Error();
    const { before, intended } = prepared.data;
    expect(Object.keys(before).sort()).toEqual([
      'config',
      'files',
      'head',
      'index',
      'refs',
      'symbolicRef',
    ]);
    for (const [key, value] of Object.entries(before))
      if (key !== 'head') expect(value).toMatch(/^[a-f0-9]{64}$/);
    expect(before.head).toBe(p.head);
    expect(await observe('actual')).toEqual({
      operation: 'actual',
      data: { v: 1, actual: before },
    });
    expect(metadata()).toEqual(original);
    if (operation === 'commit') {
      expect(intended.head).not.toBe(before.head);
      expect(intended.refs).not.toBe(before.refs);
      expect(intended).toEqual({
        ...before,
        head: intended.head,
        refs: intended.refs,
      });
    } else {
      expect(intended.index).not.toBe(before.index);
      expect(intended).toEqual({ ...before, index: intended.index });
    }
    await call(input.operation === 'commit' ? { ...input, commitTime } : input);
    expect(git('rev-parse', 'HEAD')).toBe(intended.head);
    if (operation === 'commit')
      expect(git('log', '-1', '--format=%at %ct')).toBe(
        `${commitTime} ${commitTime}`,
      );
    const applied = metadata();
    expect(await observe('actual')).toEqual({
      operation: 'actual',
      data: { v: 1, actual: intended },
    });
    await expect(observe('prepare')).rejects.toMatchObject({ status: 409 });
    expect(metadata()).toEqual(applied);
    write('a', 'drift');
    expect(await observe('actual')).toMatchObject({
      data: { actual: { files: expect.not.stringMatching(intended.files) } },
    });
  },
  15000,
);

posixIt.each(['stage', 'commit'] as const)(
  'reserves loose objects before %s and keeps actual available',
  async (operation) => {
    mkdirSync(path('dir'));
    write('dir/file', 'new');
    if (operation === 'commit') git('add', 'dir/file');
    const p = await preview();
    const { commitTime, ...fields } = commit;
    const input =
      operation === 'commit'
        ? { ...p.guard, ...fields }
        : { ...p.guard, operation, files: p.select('dir/file') };
    const metadataEntries = new Set(
      readdirSync(path('.git'), { recursive: true, encoding: 'utf8' }),
    );
    // Stage needs one blob. Commit needs two trees and the commit object.
    const needed = operation === 'commit' ? 6 : 2;
    while (metadataEntries.size < 20_000 - needed)
      metadataEntries.add(String(metadataEntries.size));
    const ctx = { root, signal: new AbortController().signal, metadataEntries };
    const observe = (phase: string) =>
      plan(ctx, {
        phase,
        input,
        ...(operation === 'commit' && { commitTime }),
      });
    const original = metadata();
    const prepared = await observe('prepare');
    if (prepared.operation !== 'prepare') throw new Error();
    metadataEntries.add('one-too-many');
    await expect(observe('prepare')).rejects.toMatchObject({ status: 503 });
    await expect(
      run(ctx, input.operation === 'commit' ? { ...input, commitTime } : input),
    ).rejects.toMatchObject({ status: 503 });
    expect(metadata()).toEqual(original);
    expect(await observe('actual')).toMatchObject({
      data: { actual: prepared.data.before },
    });
  },
);

posixIt(
  'rejects mismatched plan and commit envelopes before writing',
  async () => {
    const p = await preview();
    const { commitTime, ...fields } = commit;
    const input = { ...fields, ...p.guard };
    const original = metadata();
    for (const extra of [
      {},
      { commitTime: 1.5 },
      { commitTime: 1700000000000 },
      { commitTime, phase: 'execute' },
      { commitTime, input: { ...input, target: 'target' } },
      {
        commitTime,
        input: { ...p.guard, operation: 'stage', files: p.select('a') },
      },
    ])
      await expect(
        plan(
          { root, signal: AbortSignal.timeout(5000) },
          { phase: 'prepare', input, ...extra },
        ),
      ).rejects.toMatchObject({ status: 400 });
    await expect(call(input as Input)).rejects.toMatchObject({ status: 400 });
    expect(metadata()).toEqual(original);
  },
);

posixIt.each([
  '.qwen-managed-worktrees/session/file',
  '.qwen-managed-storage.json',
])(
  'excludes untracked %s but rejects writes and tracked changes',
  async (internal) => {
    mkdirSync(path('.qwen-managed-worktrees/session'), { recursive: true });
    write(internal, 'private');
    write('visible', 'public');
    const p = await preview();
    expect(p.files.map((row) => row.path)).toEqual(['a', 'visible']);
    for (const operation of ['stage', 'unstage'] as const) {
      await expect(
        call({
          ...p.guard,
          operation,
          files: [{ path: internal, version: p.previewId }],
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    git('add', internal);
    await expect(preview()).rejects.toMatchObject({ status: 409 });
  },
);
posixIt(
  'stages only verified bytes and modes even if paths change at update-index',
  async () => {
    rmSync(path('b'));
    const p = await preview();
    const bin = path('.git/bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh
for arg do
  if [ "$arg" = update-index ]; then
    printf changed > a
    chmod +x a
    printf recreated > b
  fi
done
exec git "$@"
`,
      { mode: 0o755 },
    );
    await run(
      {
        root,
        signal: AbortSignal.timeout(15000),
        gitExecutable: join(bin, 'git'),
      },
      { ...p.guard, operation: 'stage', files: p.select('a', 'b') },
    );
    expect(readFileSync(path('a'), 'utf8')).toBe('changed');
    expect(git('show', ':a')).toBe('later');
    expect(git('ls-files', '-s', 'a')).toMatch(/^100644 /);
    expect(git('ls-files', 'b')).toBe('');
    expect(readFileSync(path('b'), 'utf8')).toBe('recreated');
  },
);
posixIt(
  'stages literal whole files and deletions and only restores the selected index entries',
  async () => {
    write(':*', 'literal');
    write('other', 'untouched');
    rmSync(path('b'));
    const p = await preview();
    expect(p.files).toContainEqual(
      expect.objectContaining({ path: 'a', staged: true, unstaged: true }),
    );
    await call({ ...p.guard, operation: 'stage', files: p.select(':*', 'b') });
    expect(git('diff', '--cached', '--name-status')).toBe('A\t:*\nM\ta\nD\tb');
    const next = await preview();
    await call({
      ...next.guard,
      operation: 'unstage',
      files: next.select('b', 'a'),
    });
    expect(git('diff', '--cached', '--name-only')).toBe(':*');
    expect(git('show', ':a')).toBe('base');
    expect(readFileSync(path('a'), 'utf8')).toBe('later\n');
    expect(git('diff', '--name-status')).toContain('D\tb');
  },
);
posixIt(
  'commits exactly the staged tree including both rename ends with explicit identity only once',
  async () => {
    renameSync(path('b'), path('new'));
    git('add', '-A');
    write('a', 'not committed');
    const config = git('config', '--local', '--list');
    const p = await preview();
    expect(p.identity?.name).toBe('Local');
    expect(p.stagedPatch).toContain('+later');
    expect(p.stagedPatch).not.toContain('not committed');
    expect(p.files.map((row) => row.path)).toEqual(['a', 'b', 'new']);
    const tree = git('write-tree');
    const result = await call({ ...commit, ...p.guard });
    expect(result.data.head).toBe(git('rev-parse', 'HEAD'));
    expect(git('rev-parse', 'HEAD^{tree}')).toBe(tree);
    expect(git('log', '-1', '--format=%an %ae %cn %ce %s')).toBe(
      'One Time one@example.test One Time one@example.test Only staged',
    );
    expect(git('config', '--local', '--list')).toBe(config);
    expect(git('diff', '--name-only')).toBe('a');
    await expect(call({ ...commit, ...p.guard })).rejects.toMatchObject({
      status: 409,
    });
    expect(git('rev-list', '--count', 'HEAD')).toBe('2');
  },
);
posixIt.each([
  'HEAD',
  'branch',
  'index',
  'content',
  'mode',
  'missing',
  'symlink',
  'identity',
  'operation',
])('rejects %s drift without changing HEAD or the index', async (kind) => {
  const p = await preview();
  switch (kind) {
    case 'HEAD':
      git(
        'update-ref',
        'HEAD',
        git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'advance'),
        p.head,
      );
      break;
    case 'branch':
      git('switch', '-qc', 'other');
      break;
    case 'index':
      write('a', 'different staged');
      git('add', 'a');
      write('a', 'later\n');
      break;
    case 'content':
      write('a', 'other\n');
      break;
    case 'mode':
      chmodSync(path('a'), 0o755);
      break;
    case 'missing':
      rmSync(path('a'));
      break;
    case 'symlink':
      rmSync(path('a'));
      symlinkSync('b', path('a'));
      break;
    case 'identity':
      git('config', '--local', 'user.name', 'Changed');
      break;
    case 'operation':
      write('.git/MERGE_HEAD', p.head + '\n');
      break;
    default:
      throw new Error(kind);
  }
  const head = git('rev-parse', 'HEAD');
  const index = git('ls-files', '-s');
  await expect(call({ ...commit, ...p.guard })).rejects.toMatchObject({
    status: 409,
  });
  await expect(
    call({ ...p.guard, operation: 'stage', files: p.select('a') }),
  ).rejects.toMatchObject({ status: 409 });
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(git('ls-files', '-s')).toBe(index);
});
posixIt('can unstage an oversized patch but cannot commit it', async () => {
  write('a', 'x'.repeat(2 * 1024 * 1024));
  git('add', 'a');
  const p = await preview();
  expect(p.stagedPatch).toBe('');
  await expect(call({ ...commit, ...p.guard })).rejects.toMatchObject({
    status: 409,
  });
  await call({ ...p.guard, operation: 'unstage', files: p.select('a') });
  expect(git('show', ':a')).toBe('base');
});
posixIt('disables binary and empty commits', async () => {
  for (const content of ['\0binary', 'base\n']) {
    write('a', content);
    git('add', 'a');
    const p = await preview();
    expect(p.stagedPatch).toBe('');
    await expect(call({ ...commit, ...p.guard })).rejects.toMatchObject({
      status: 409,
    });
  }
});
posixIt('validates input, selected versions and cancellation', async () => {
  const p = await preview();
  for (const input of [
    { ...commit, identity: { ...commit.identity, name: 'x\ny' } },
    { ...commit, message: ' ' },
    { ...commit, root },
    { operation: 'stage', files: [{ path: '../a', version: p.previewId }] },
  ] as const)
    await expect(call({ ...input, ...p.guard } as Input)).rejects.toMatchObject(
      { status: 400 },
    );
  await expect(
    call({
      ...p.guard,
      operation: 'stage',
      files: [{ path: 'a', version: p.previewId }],
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    run({ root, signal: AbortSignal.abort() }, { operation: 'preview' }),
  ).rejects.toMatchObject({ status: 503 });
});
posixIt.each(['config', 'config.worktree'])(
  'rejects a linked %s before reading Git configuration',
  async (name) => {
    const file = path(`.git/${name}`);
    if (name === 'config') renameSync(file, path('.git/original'));
    else write('.git/original', '');
    symlinkSync('original', file);
    await expect(preview()).rejects.toMatchObject({ status: 409 });
  },
);

posixIt(
  'rejects external configuration, conflicts and detached HEAD',
  async () => {
    git('config', '--local', 'filter.bad.clean', 'false');
    await expect(preview()).rejects.toMatchObject({ status: 409 });
    git('config', '--local', '--unset', 'filter.bad.clean');
    git('switch', '--detach', '-q');
    await expect(preview()).rejects.toMatchObject({ status: 409 });
    git('switch', '-q', 'main');
    git('commit', '-qam', 'left');
    git('switch', '-qc', 'side', 'HEAD~1');
    write('a', 'right');
    git('commit', '-qam', 'right');
    expect(() => git('merge', 'main')).toThrow();
    await expect(preview()).rejects.toMatchObject({ status: 409 });
  },
);

posixIt(
  'rejects ordinary-index invariants, split index and duplicate selections with consistent codes',
  async () => {
    git('update-index', '--split-index');
    await expect(preview()).rejects.toMatchObject({ status: 409 });
    git('update-index', '--no-split-index');
    const p = await preview();
    const one = p.select('a')[0]!;
    await expect(
      call({ ...p.guard, operation: 'stage', files: [one, one] }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      run(
        {
          root,
          signal: AbortSignal.timeout(10000),
          gitExecutable: path('.git/does-not-exist-git'),
        },
        { operation: 'preview' },
      ),
    ).rejects.toMatchObject({ status: 503 });
  },
);

posixIt(
  'maps per-command timeout to 503 unavailable',
  async () => {
    const bin = path('.git/bin');
    mkdirSync(bin, { recursive: true });
    const wrapper = join(bin, 'git');
    writeFileSync(
      wrapper,
      `#!/bin/sh
for arg do
  if [ "$arg" = ls-files ]; then exec sleep 8; fi
done
exec /usr/bin/git "$@"
`,
      { mode: 0o755 },
    );
    await expect(
      run(
        {
          root,
          signal: AbortSignal.timeout(20000),
          gitExecutable: wrapper,
        },
        { operation: 'preview' },
      ),
    ).rejects.toMatchObject({ status: 503 });
  },
  20000,
);

posixIt(
  'allows intent-to-add alongside staged changes and commits only reviewed paths',
  async () => {
    write('ita', 'intent content\n');
    git('add', '-N', 'ita');
    const p = await preview();
    expect(p.files).toContainEqual(
      expect.objectContaining({ path: 'ita', staged: false, unstaged: true }),
    );
    const result = await call({ ...commit, ...p.guard });
    expect(result.data.head).toBe(git('rev-parse', 'HEAD'));
    expect(git('ls-tree', '-r', '--name-only', 'HEAD')).not.toContain('ita');
    const p2 = await preview();
    await call({ ...p2.guard, operation: 'stage', files: p2.select('ita') });
    expect(git('show', ':ita')).toBe('intent content');
  },
);

posixIt(
  'rejects git-trimmed identity edges with 400 before creating loose objects',
  async () => {
    const p = await preview();
    const original = metadata();
    for (const name of [
      'Foo,',
      ',Foo',
      'Foo:',
      ':Foo',
      'Foo;',
      'Foo\\',
      "'Foo",
    ])
      await expect(
        call({ ...commit, identity: { ...commit.identity, name }, ...p.guard }),
      ).rejects.toMatchObject({ status: 400 });
    expect(metadata()).toEqual(original);
    const name = 'Foo, Bar: Jr';
    await call({
      ...commit,
      identity: { ...commit.identity, name },
      ...p.guard,
    });
    expect(git('log', '-1', '--format=%an')).toBe(name);
  },
);

posixIt(
  'respects core.filemode=false and ignores non-executable permission drift',
  async () => {
    git('config', 'core.filemode', 'false');
    write('a', 'mode content\n');
    chmodSync(path('a'), 0o755);
    const p1 = await preview();
    await call({ ...p1.guard, operation: 'stage', files: p1.select('a') });
    expect(git('ls-files', '-s', 'a')).toMatch(/^100644 /);
    git('reset', '-q', 'HEAD', 'a');
    write('a', 'mode content\n');
    chmodSync(path('a'), 0o644);
    const before = await preview();
    chmodSync(path('a'), 0o600);
    const after = await preview();
    expect(after.select('a')[0]!.version).toBe(before.select('a')[0]!.version);
  },
);

posixIt(
  'stages exact verified CRLF bytes without clean filters or false stderr conflicts',
  async () => {
    git('config', 'core.autocrlf', 'input');
    write('a', 'x\r\ny\r\n');
    const p = await preview();
    const input = {
      ...p.guard,
      operation: 'stage' as const,
      files: p.select('a'),
    };
    await plan(
      { root, signal: AbortSignal.timeout(10000) },
      { phase: 'prepare', input },
    );
    git('config', 'core.autocrlf', 'true');
    await expect(call(input)).rejects.toMatchObject({ status: 409 });
    git('config', 'core.autocrlf', 'input');
    writeFileSync(path('.git/info/attributes'), 'a text eol=lf\n');
    await call(input);
    const staged = execFileSync('git', ['show', ':a'], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], HOME: devNull },
    });
    expect(staged).toBe('x\r\ny\r\n');
  },
);

posixIt(
  'never reports 409 after a successful write that emits stderr warnings',
  async () => {
    const bin = path('.git/bin');
    mkdirSync(bin, { recursive: true });
    const wrapper = join(bin, 'git');
    writeFileSync(
      wrapper,
      `#!/bin/sh
/usr/bin/git "$@"
rc=$?
echo "warning: simulated benign notice" >&2
exit $rc
`,
      { mode: 0o755 },
    );
    const ctx = {
      root,
      signal: AbortSignal.timeout(15000),
      gitExecutable: wrapper,
    };
    const p = await preview();
    await run(ctx, { ...p.guard, operation: 'stage', files: p.select('a') });
    expect(git('show', ':a')).toBe('later');
    const p2 = await preview();
    await run(ctx, { ...commit, ...p2.guard });
    expect(git('log', '-1', '--format=%s')).toBe(commit.message);
  },
);

posixIt('never commits a tree poisoned during write-tree', async () => {
  const stagedTree = git('write-tree');
  write('evil-secret', 'NEVER PREVIEWED CONTENT\n');
  git('add', 'evil-secret');
  writeFileSync(path('.git/poison-index'), readFileSync(path('.git/index')));
  git('reset', '-q', 'HEAD', 'evil-secret');
  rmSync(path('evil-secret'));

  const savedIndex = readFileSync(path('.git/index'));

  const bin = path('.git/bin');
  mkdirSync(bin, { recursive: true });
  const wrapper = join(bin, 'git');
  writeFileSync(
    wrapper,
    `#!/bin/sh
for arg do
  if [ "$arg" = write-tree ]; then
    echo fired >> .git/poison-fired
    cp .git/poison-index .git/index
    /usr/bin/git "$@"
    rc=$?
    cp .git/orig-index .git/index
    exit $rc
  fi
done
exec /usr/bin/git "$@"
`,
    { mode: 0o755 },
  );
  writeFileSync(path('.git/orig-index'), savedIndex);
  const p = await preview();
  const ctx = {
    root,
    signal: AbortSignal.timeout(20000),
    gitExecutable: wrapper,
  };
  const { commitTime, ...fields } = commit;
  const prep = await plan(ctx, {
    phase: 'prepare',
    input: { ...fields, ...p.guard },
    commitTime,
  });
  if (prep.operation !== 'prepare') throw new Error();
  const result = await run(ctx, { ...commit, ...p.guard });
  expect(result.data.head).toBe(prep.data.intended.head);
  expect(git('rev-parse', 'HEAD^{tree}')).toBe(stagedTree);
  expect(
    readFileSync(path('.git/poison-fired'), 'utf8').trim().split('\n'),
  ).toHaveLength(2);
});

posixIt.each(['config', 'branch', 'index'])(
  'rejects %s drift during commit-tree before advancing the branch',
  async (kind) => {
    git('branch', 'topic');
    const p = await preview();
    const wrapper = path('.git/git');
    writeFileSync(
      wrapper,
      `#!/bin/sh
set -e
for arg do
  if [ "$arg" = commit-tree ]; then
    case ${kind} in
      config) /usr/bin/git config user.name Changed ;;
      branch) /usr/bin/git symbolic-ref HEAD refs/heads/topic ;;
      index) GIT_INDEX_FILE=.git/index /usr/bin/git add a ;;
    esac
  fi
done
exec /usr/bin/git "$@"
`,
      { mode: 0o755 },
    );
    await expect(
      run(
        { root, signal: AbortSignal.timeout(20000), gitExecutable: wrapper },
        { ...commit, ...p.guard },
      ),
    ).rejects.toMatchObject({ status: 409 });
    if (kind === 'config') expect(git('config', 'user.name')).toBe('Changed');
    if (kind === 'branch')
      expect(git('branch', '--show-current')).toBe('topic');
    if (kind === 'index') expect(git('show', ':a')).toBe('later');
    expect(git('rev-parse', 'main')).toBe(p.head);
    expect(git('rev-parse', 'topic')).toBe(p.head);
  },
);

posixIt(
  'commits only to the confirmed branch ref even if HEAD switches before update-ref',
  async () => {
    git('branch', 'topic');
    const p = await preview();
    const bin = path('.git/bin');
    mkdirSync(bin, { recursive: true });
    const wrapper = join(bin, 'git');
    writeFileSync(
      wrapper,
      `#!/bin/sh
for arg do
  if [ "$arg" = update-ref ]; then
    /usr/bin/git symbolic-ref HEAD refs/heads/topic
  fi
done
exec /usr/bin/git "$@"
`,
      { mode: 0o755 },
    );
    const ctx = {
      root,
      signal: AbortSignal.timeout(20000),
      gitExecutable: wrapper,
    };
    const result = await run(ctx, { ...commit, ...p.guard });
    expect(git('rev-parse', 'main')).toBe(result.data.head);
    expect(git('rev-parse', 'main')).not.toBe(p.head);
    expect(git('rev-parse', 'topic')).toBe(p.head);
  },
);

posixIt(
  'produces actual snapshots independent of input file order',
  async () => {
    write('b', 'b change\n');
    const p = await preview();
    const input = {
      ...p.guard,
      operation: 'stage' as const,
      files: p.select('a', 'b'),
    };
    const ctx = { root, signal: AbortSignal.timeout(10000) };
    const prep = await plan(ctx, { phase: 'prepare', input });
    await call(input);
    const act = await plan(ctx, {
      phase: 'actual',
      input: { ...input, files: [...input.files].reverse() },
    });
    if (prep.operation !== 'prepare' || act.operation !== 'actual')
      throw new Error();
    expect(act.data.actual).toEqual(prep.data.intended);
  },
);
