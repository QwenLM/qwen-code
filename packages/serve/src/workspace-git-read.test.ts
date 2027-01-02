/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, mkdtemp, open } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  fetchGitDiff,
  fetchGitDiffHunksForFile,
  fetchGitLog,
  getGitWorkingTreeStatus,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import { readWorkspaceGit, type Query } from './workspace-git-read.js';

vi.mock('node:fs/promises', { spy: true });

let root: string;
function git(...args: string[]) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
    },
  }).trim();
}
function write(path: string, text: string) {
  writeFileSync(join(root, path), text);
}
function commit(subject = 'first') {
  git('add', '-A');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '--allow-empty',
    '-qm',
    subject,
  );
}
async function read(query: Query) {
  const result = await readWorkspaceGit(root, query);
  expect(result.operation).toBe(query.operation);
  expect(result.data).not.toHaveProperty('workspaceCwd');
  expect(result.data).not.toHaveProperty('worktreeSupported');
  return result.data;
}
function snapshot() {
  return {
    index: readFileSync(join(root, '.git/index')),
    head: git('rev-parse', 'HEAD'),
    refs: git('show-ref'),
  };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'workspace-git-read-'));
  git('init', '-qb', 'main');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('escapes literal path markers without changing patch text or relaxing Worker UTF-8 checks', async () => {
  const name = 'literal-~xe9';
  const path = 'literal-~x7exe9';
  write(name, 'before\n');
  commit();
  write(name, '~xe9\n');
  const preview = () =>
    readWorkspaceGit(root, { operation: 'diffFile', path }, undefined, {
      verifyHeadAndIndex: true,
    });
  expect(await read({ operation: 'diff' })).toMatchObject({
    files: [{ path }],
  });
  expect(await preview()).toMatchObject({
    data: { hunks: [{ lines: ['-before', '+~xe9'] }] },
  });
  writeFileSync(join(root, name), Buffer.from([0xe9, 0x0a]));
  await expect(preview()).rejects.toMatchObject({
    code: 'workspace_git_unavailable',
  });
});

it.skipIf(process.platform !== 'linux')(
  'keeps raw names distinct from UTF-8 names and preserves rename endpoints',
  async () => {
    const raw = Buffer.concat([
      Buffer.from(root + '/file-'),
      Buffer.from([0xff]),
    ]);
    writeFileSync(raw, 'one\ntwo\nthree\n');
    write('file-�', 'before\n');
    commit();
    renameSync(raw, join(root, 'new'));
    write('new', 'one\ntwo\nfour\n');
    write('file-�', 'after\n');
    git('add', '-A');
    const query = (q: Query) =>
      readWorkspaceGit(root, q, undefined, { verifyHeadAndIndex: true });
    expect(await query({ operation: 'diff' })).toMatchObject({
      data: {
        filesCount: 2,
        hiddenCount: 0,
        files: [{ path: 'file-�' }, { path: 'new', oldPath: 'file-~xff' }],
      },
    });
    expect(await query({ operation: 'diffFile', path: 'new' })).toMatchObject({
      data: { hunks: [{ lines: [' one', ' two', '-three', '+four'] }] },
    });
  },
);

it('discards a file preview if the tracked file changes during inspection', async () => {
  write('a.txt', 'first\n');
  commit();
  write('a.txt', 'second\n');
  vi.mocked(mkdtemp).mockImplementationOnce(async () => {
    write('a.txt', 'third version\n');
    return mkdtempSync(join(tmpdir(), 'git-read-test-'));
  });
  await expect(
    read({ operation: 'diffFile', path: 'a.txt' }),
  ).rejects.toMatchObject({
    code: 'workspace_git_unavailable',
  });
});

it('matches daemon counts, numstat, deletions, renames and hunks without refreshing the index or refs', async () => {
  write('a', 'base\n');
  write('old', 'rename\n');
  write('gone', 'remove');
  write('same', 'no');
  write('binary', '\0');
  commit();
  git('mv', 'old', 'new');
  git('rm', 'gone');
  write('a', 'staged\n');
  git('add', 'a');
  write('a', 'work\n');
  write('extra', 'one\ntwo');
  write('binary', '\0x');
  write('raw', '\0raw');
  const before = snapshot();
  const status = await read({ operation: 'status' });
  expect(status).toEqual({
    v: 2,
    ...(await getGitWorkingTreeStatus(root, { lightweight: true })),
    stashCount: 0,
  });
  const core = await fetchGitDiff(root);
  expect(core).not.toBeNull();
  expect(await read({ operation: 'diff' })).toEqual({
    v: 1,
    available: true,
    ...core!.stats,
    hiddenCount: 0,
    files: [...core!.perFileStats].map(([path, row]) => ({
      path,
      isUntracked: false,
      isDeleted: false,
      truncated: false,
      ...row,
    })),
  });
  for (const path of ['a', 'gone', 'extra']) {
    const hunks = await fetchGitDiffHunksForFile(root, path);
    expect(hunks?.hunks.length).toBeGreaterThan(0);
    expect(await read({ operation: 'diffFile', path })).toEqual({
      v: 1,
      path,
      available: true,
      hunks: hunks!.hunks,
    });
  }
  for (const path of ['new', 'same', 'binary', 'raw'])
    expect(await read({ operation: 'diffFile', path })).toEqual({
      v: 1,
      path,
      available: false,
      hunks: [],
    });
  expect(snapshot()).toEqual(before);
});

it.each([false, true])(
  'matches daemon rename hunks (edited: %s)',
  async (edited) => {
    const oldPath = 'old[1]';
    const path = 'new';
    const text = 'one\ntwo\nthree\nfour\nfive\nsix\n';
    write(oldPath, text);
    commit();
    git('mv', oldPath, path);
    if (edited) write(path, text.replace('three', 'THREE'));
    expect(await read({ operation: 'diff' })).toMatchObject({
      files: [
        { path, oldPath, added: Number(edited), removed: Number(edited) },
      ],
    });
    const daemon = await fetchGitDiffHunksForFile(root, path, oldPath);
    expect(daemon?.hunks.length ?? 0).toBe(Number(edited));
    expect(await read({ operation: 'diffFile', path })).toEqual({
      v: 1,
      path,
      available: edited,
      hunks: daemon?.hunks ?? [],
    });
  },
);

it.each(['never', 'always'])(
  'reads ordinary hunks with color.diff=%s',
  async (color) => {
    write('a', 'old\n');
    commit();
    write('a', 'new\n');
    git('config', 'color.diff', color);
    expect(await read({ operation: 'diffFile', path: 'a' })).toMatchObject({
      available: true,
      hunks: [{ lines: ['-old', '+new'] }],
    });
  },
);

it('preserves blank context with diff.suppressBlankEmpty enabled', async () => {
  write('a', 'first\n\nold\n');
  commit();
  write('a', 'first\n\nnew\n');
  git('config', 'diff.suppressBlankEmpty', 'true');
  expect(await read({ operation: 'diffFile', path: 'a' })).toMatchObject({
    hunks: [{ lines: [' first', ' ', '-old', '+new'] }],
  });
});

it('keeps unborn branch and returns unavailable for HEAD reads', async () => {
  write('new', 'text');
  expect(await read({ operation: 'status' })).toMatchObject({
    branch: 'main',
    hasHead: false,
    detached: false,
    untracked: 1,
  });
  expect(await read({ operation: 'diff' })).toEqual({
    v: 1,
    available: false,
    files: [],
    filesCount: 0,
    linesAdded: 0,
    linesRemoved: 0,
    hiddenCount: 0,
  });
  expect(await read({ operation: 'diffFile', path: 'new' })).toEqual({
    v: 1,
    available: false,
    hunks: [],
    path: 'new',
  });
  expect(await read({ operation: 'log' })).toEqual({
    v: 1,
    available: false,
    entries: [],
    hasMore: false,
  });
});

it('pages only detached HEAD history and shows the short SHA', async () => {
  commit();
  commit('second');
  commit('third');
  git('checkout', '-q', '--detach', 'HEAD~1');
  expect(await read({ operation: 'status' })).toMatchObject({
    branch: git('rev-parse', '--short', 'HEAD'),
    hasHead: true,
    detached: true,
  });
  const core = await fetchGitLog(root);
  expect(core?.entries.map((e) => e.subject)).toEqual(['second', 'first']);
  for (const skip of [0, 1, 2]) {
    const entries = core!.entries.slice(skip, skip + 1).map((e) => ({
      sha: e.sha,
      shortSha: e.shortSha,
      authorName: e.authorName,
      authorEmail: e.authorEmail,
      authorDate: e.authorDate,
      subject: e.subject,
      ...(e.refs ? { refs: e.refs } : {}),
      parents: e.parents,
    }));
    expect(await read({ operation: 'log', skip, limit: 1 })).toEqual({
      v: 1,
      available: true,
      entries,
      hasMore: skip === 0,
    });
  }
});

it('does not expand pathspecs or expose reserved worktrees, including tracked files', async () => {
  const dir = '.qwen-managed-worktrees';
  mkdirSync(join(root, dir));
  write(`${dir}/tracked`, 'before');
  write('other', 'before');
  write('[x]', 'literal');
  commit();
  write(`${dir}/tracked`, 'hidden');
  write(`${dir}/extra`, 'hidden');
  write('other', 'changed');
  write('[x]', 'after');
  write('x', 'other');
  expect(await read({ operation: 'status' })).toMatchObject({
    untracked: 1,
    unstaged: 2,
  });
  const summary = await read({ operation: 'diff' });
  expect(summary).toMatchObject({
    filesCount: 3,
    linesAdded: 3,
    linesRemoved: 2,
  });
  expect(JSON.stringify(summary)).not.toContain(dir);
  expect(await read({ operation: 'diffFile', path: '[x]' })).toMatchObject({
    available: true,
    hunks: [{ lines: expect.arrayContaining(['+after']) }],
  });
  for (const path of ['*', ':(glob)**'])
    expect(await read({ operation: 'diffFile', path })).toMatchObject({
      available: false,
      hunks: [],
    });
});

it('reads a linked checkout without falling back to its parent', async () => {
  commit();
  const child = join(root, '.qwen-managed-worktrees', 'child');
  git('worktree', 'add', '-qb', 'child', child);
  expect(await readWorkspaceGit(child, { operation: 'status' })).toMatchObject({
    data: { branch: 'child' },
  });
  rmSync(join(child, '.git'));
  await expect(
    readWorkspaceGit(child, { operation: 'status' }),
  ).rejects.toMatchObject({ code: 'workspace_git_not_repository' });
});

it('caps visible rows, tracked and new lines, and byte counts independently', async () => {
  write('a', 'old');
  commit();
  write('a', 'a\n'.repeat(401));
  write('b', 'b\n'.repeat(401));
  write('c', 'c'.repeat(1000001));
  for (let i = 0; i < 50; i++) write(`z${i}`, 'z');
  expect(await read({ operation: 'diff' })).toMatchObject({
    filesCount: 53,
    hiddenCount: 3,
    linesAdded: 852,
    files: expect.arrayContaining([
      expect.objectContaining({ path: 'c', truncated: true, added: 0 }),
    ]),
  });
  for (const path of ['a', 'b']) {
    const data = await read({ operation: 'diffFile', path });
    expect(data).toMatchObject({ available: true, truncated: true });
    if (!('hunks' in data)) throw new Error('Expected hunks');
    const lines = data.hunks[0].lines;
    expect(lines.filter((line) => !line.startsWith('\\'))).toHaveLength(400);
    expect(lines.filter((line) => line.startsWith('\\'))).toEqual(
      path === 'a' ? ['\\ No newline at end of file'] : [],
    );
  }
  for (let i = 50; i < 498; i++) write(`z${i}`, 'z');
  expect(await read({ operation: 'diff' })).toMatchObject({
    filesCount: 501,
    hiddenCount: 501,
    linesAdded: 401,
    files: [],
  });
});

it('rejects malformed queries, symlink components and reserved paths', async () => {
  symlinkSync(tmpdir(), join(root, 'link'), 'dir');
  for (const path of [
    '',
    '/etc',
    'C:x',
    'a\\b',
    'a\0b',
    'a\nb',
    'a\tb',
    'a//b',
    './a',
    'a/..',
    'link',
    'link/x',
    '.git/config',
    '.qwen-managed-worktrees/private',
  ])
    await expect(read({ operation: 'diffFile', path })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  for (const query of [
    { operation: 'status', auth: {} },
    { operation: 'log', skip: -1 },
    { operation: 'log', skip: 10001 },
    { operation: 'log', limit: 0 },
    { operation: 'log', limit: 201 },
    { operation: 'log', limit: 1.1 },
    { operation: 'push' },
  ])
    await expect(read(query as Query)).rejects.toMatchObject({
      code: 'invalid_request',
    });
});

it('ignores ambient Git settings and rejects local and worktree executable config before invoking helpers', async () => {
  write('.gitattributes', 'a filter=test\n');
  write('a', 'old');
  commit();
  write('a', 'changed');
  vi.stubEnv('GIT_DIR', '/missing');
  vi.stubEnv('GIT_EXTERNAL_DIFF', 'touch marker');
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  expect(await read({ operation: 'diff' })).toMatchObject({ filesCount: 1 });
  git('config', 'extensions.worktreeConfig', 'true');
  for (const [scope, key] of [
    ['--local', 'filter.test.clean'],
    ['--worktree', 'filter.test.process'],
    ['--local', 'diff.test.textconv'],
    ['--local', 'diff..textconv'],
    ['--local', 'diff..command'],
    ['--local', 'merge..driver'],
    ['--local', 'remote..promisor'],
    ['--local', 'include.path'],
    ['--local', 'includeIf.onbranch:main.path'],
    ['--local', 'core.attributesFile'],
    ['--local', 'core.excludesFile'],
    ['--local', 'core.worktree'],
    ['--local', 'extensions.partialClone'],
    ['--local', 'diff.orderFile'],
    ['--local', 'diff.external'],
    ['--local', 'core.hooksPath'],
    ['--local', 'core.fsmonitor'],
  ]) {
    git('config', scope, key, key === 'core.worktree' ? root : 'touch marker');
    await expect(read({ operation: 'status' })).rejects.toMatchObject({
      code: 'workspace_git_unavailable',
    });
    git('config', scope, '--unset', key);
  }
  expect(existsSync(join(root, 'marker'))).toBe(false);
});

it('permits overridden hooksPath and offline partial clone only when opted in, still rejecting unsafe config', async () => {
  write('a', 'one\n');
  commit();
  git('config', '--local', 'core.hooksPath', '.husky/_');
  git('config', '--local', 'extensions.partialClone', 'origin');
  git('config', '--local', 'remote.origin.promisor', 'true');

  await expect(read({ operation: 'status' })).rejects.toMatchObject({
    code: 'workspace_git_unavailable',
  });

  const optedIn = await readWorkspaceGit(
    root,
    { operation: 'status' },
    undefined,
    {
      allowOverriddenHooksPath: true,
      allowOfflinePartialClone: true,
    },
  );
  expect(optedIn.operation).toBe('status');
  expect(optedIn.data).toMatchObject({ v: 2, branch: 'main' });

  for (const [key, value] of [
    ['core.fsmonitor', 'touch marker'],
    ['filter.test.clean', 'touch marker'],
    ['include.path', 'other'],
    ['diff.external', 'touch marker'],
    ['core.worktree', root],
  ]) {
    git('config', '--local', key, value);
    await expect(
      readWorkspaceGit(root, { operation: 'status' }, undefined, {
        allowOverriddenHooksPath: true,
        allowOfflinePartialClone: true,
      }),
    ).rejects.toMatchObject({ code: 'workspace_git_unavailable' });
    git('config', '--local', '--unset', key);
  }
  expect(existsSync(join(root, 'marker'))).toBe(false);
});

it.each([
  ['merge', 'side'],
  ['cherry-pick', 'side'],
  ['revert', 'side'],
  ['rebase', '--merge', 'side'],
  ['rebase', '--apply', 'side'],
])('counts conflicts but withholds diffs during %s %s', async (...args) => {
  write('a', 'base');
  commit();
  git('checkout', '-qb', 'side');
  write('a', 'side');
  commit('side');
  git('checkout', '-q', 'main');
  write('a', 'main');
  commit('main');
  expect(() =>
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args),
  ).toThrow();
  expect(await read({ operation: 'status' })).toMatchObject({
    conflicted: 1,
    staged: 0,
    unstaged: 0,
  });
  expect(await read({ operation: 'diff' })).toMatchObject({
    available: false,
    files: [],
  });
  expect(await read({ operation: 'diffFile', path: 'a' })).toMatchObject({
    available: false,
    hunks: [],
  });
});

it('fails closed on excessive patch output', async () => {
  write('a', 'base');
  commit();
  write('a', 'x'.repeat(2100000));
  await expect(
    read({ operation: 'diffFile', path: 'a' }),
  ).rejects.toMatchObject({
    code: 'workspace_git_unavailable',
    cause: 'output_limit',
  });
});

it('keeps working when git warns on stderr about an unreadable untracked directory', async () => {
  write('a', 'one\n');
  commit();
  write('a', 'two\n');
  const locked = join(root, 'locked');
  mkdirSync(locked);
  write('locked/secret', 'x');
  chmodSync(locked, 0o000);
  try {
    const status = await read({ operation: 'status' });
    expect(status).toMatchObject({ branch: 'main', unstaged: 1 });
    const diff = await read({ operation: 'diff' });
    expect(diff).toMatchObject({ available: true, filesCount: 1 });
  } finally {
    chmodSync(locked, 0o755);
  }
});

it('hides paths outside the shared path grammar from diff rows while preserving totals', async () => {
  const text = 'one\ntwo\nthree\nfour\nfive\nsix\n';
  write('a', 'one\n');
  write('oldname', text);
  commit();
  write('a', 'two\n');
  git('mv', 'oldname', 'newname');
  write('newname', text.replace('three', 'THREE'));
  write('back\\slash.txt', 'hello\nworld\n');
  write('line\nbreak', 'hello\n');
  write('.qwen-managed-extra', 'internal\n');
  expect(await read({ operation: 'status' })).toMatchObject({ untracked: 2 });
  const diff = await read({ operation: 'diff' });
  expect(diff).toMatchObject({
    available: true,
    filesCount: 5,
    hiddenCount: 3,
  });
  if (!('files' in diff)) throw new Error('Expected files');
  expect(diff.files.map((f) => f.path).sort()).toEqual(['a', 'newname']);
  for (const f of diff.files) {
    const r = await readWorkspaceGit(root, {
      operation: 'diffFile',
      path: f.path,
    });
    if (r.operation !== 'diffFile') throw new Error('unexpected operation');
    expect(r.data.available).toBe(true);
  }
  expect(await read({ operation: 'diffFile', path: 'newname' })).toMatchObject({
    available: true,
    hunks: [{ lines: expect.arrayContaining(['-three', '+THREE']) }],
  });
});

it('degrades unreadable untracked files to binary rows instead of failing the request', async () => {
  write('a', 'one\n');
  commit();
  write('a', 'two\n');
  write('secret', 'hidden\n');
  const file = join(root, 'secret');
  chmodSync(file, 0o000);
  try {
    expect(await read({ operation: 'diff' })).toMatchObject({
      available: true,
      filesCount: 2,
      files: expect.arrayContaining([
        expect.objectContaining({ path: 'secret', isBinary: true, added: 0 }),
      ]),
    });
    expect(await read({ operation: 'diffFile', path: 'secret' })).toEqual({
      v: 1,
      path: 'secret',
      available: false,
      hunks: [],
    });
  } finally {
    chmodSync(file, 0o644);
  }
});

it('never executes a submodule core.fsmonitor helper', async () => {
  const sub = mkdtempSync(join(tmpdir(), 'workspace-git-submodule-'));
  try {
    const subGit = (...args: string[]) =>
      execFileSync('git', args, { cwd: sub, stdio: 'ignore' });
    subGit('init', '-qb', 'main');
    writeFileSync(join(sub, 'f'), '1');
    subGit('add', '.');
    subGit(
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e',
      'commit',
      '-qm',
      'init',
    );
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'sub');
    commit();
    const gitfile = readFileSync(join(root, 'sub/.git'), 'utf8');
    const target = gitfile.trim().slice('gitdir:'.length).trim();
    const gitdir = isAbsolute(target) ? target : join(root, 'sub', target);
    const marker = join(root, 'fsmonitor-ran');
    git(
      `--git-dir=${gitdir}`,
      'config',
      'core.fsmonitor',
      `touch "${marker}"; echo 0`,
    );
    git(
      `--git-dir=${gitdir}`,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e',
      'commit',
      '--allow-empty',
      '-qm',
      'advance',
    );
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    await read({ operation: 'status' });
    await read({ operation: 'diff' });
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(sub, { recursive: true, force: true });
  }
});

it('orders merge history by --date-order matching daemon so parents never precede children', async () => {
  const dates = [
    '2020-01-01T00:10:00Z',
    '2020-01-01T00:05:00Z',
    '2020-01-01T00:06:00Z',
    '2020-01-01T00:07:00Z',
    '2020-01-01T00:20:00Z',
  ];
  const at = (i: number) => ({
    PATH: process.env['PATH'],
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_AUTHOR_DATE: dates[i],
    GIT_COMMITTER_DATE: dates[i],
  });
  const commitAt = (i: number, msg: string) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@e',
        'commit',
        '--allow-empty',
        '-qm',
        msg,
      ],
      { cwd: root, env: at(i) },
    );
  commitAt(0, 'base');
  git('checkout', '-qb', 'side');
  commitAt(1, 'side-1');
  commitAt(2, 'side-2');
  git('checkout', '-q', 'main');
  commitAt(3, 'main-1');
  execFileSync(
    'git',
    [
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e',
      'merge',
      '--no-ff',
      'side',
      '-qm',
      'merge-side',
    ],
    { cwd: root, env: at(4) },
  );
  const result = await readWorkspaceGit(root, { operation: 'log', limit: 50 });
  if (result.operation !== 'log') throw new Error('unexpected operation');
  const data = result.data;
  const daemonLog = await fetchGitLog(root);
  expect(data.available).toBe(true);
  expect(data.entries.map((e) => e.sha)).toEqual(
    daemonLog?.entries.map((e) => e.sha),
  );
  const pos = new Map(data.entries.map((e, i) => [e.sha, i]));
  for (const entry of data.entries) {
    for (const parent of entry.parents) {
      if (pos.has(parent))
        expect(pos.get(parent)!).toBeGreaterThan(pos.get(entry.sha)!);
    }
  }
});

it('keeps index bytes and mtime unchanged on stat-dirty tracked files without phantom diffs', async () => {
  write('a', 'same\n');
  commit();
  const indexPath = join(root, '.git/index');
  const beforeBytes = readFileSync(indexPath);
  const beforeMtime = statSync(indexPath).mtimeMs;
  const later = new Date(Date.now() + 120000);
  utimesSync(join(root, 'a'), later, later);
  await read({ operation: 'status' });
  // A stat-only touch must not fabricate a diff row.
  expect(await read({ operation: 'diff' })).toMatchObject({
    filesCount: 0,
    hiddenCount: 0,
    linesAdded: 0,
    linesRemoved: 0,
    files: [],
  });
  expect(statSync(indexPath).mtimeMs).toBe(beforeMtime);
  expect(readFileSync(indexPath)).toEqual(beforeBytes);
});

it('counts embedded repositories as hidden and keeps siblings readable', async () => {
  commit();
  git('init', '-q', 'group/child');
  write('group/child/private', 'nested only');
  write('group/user.txt', 'visible\n');
  expect(await read({ operation: 'status' })).toMatchObject({ untracked: 2 });
  expect(await read({ operation: 'diff' })).toMatchObject({
    filesCount: 2,
    hiddenCount: 1,
    linesAdded: 1,
    files: [{ path: 'group/user.txt' }],
  });
  await expect(
    read({ operation: 'diffFile', path: 'group/child/private' }),
  ).rejects.toMatchObject({ code: 'invalid_request' });
  expect(
    await read({ operation: 'diffFile', path: 'group/user.txt' }),
  ).toMatchObject({ hunks: [{ lines: ['+visible'] }] });
});

it('hides nested managed-prefixed directories from diff rows consistently with diffFile rejection', async () => {
  mkdirSync(join(root, 'sub/.qwen-managed-worktrees'), { recursive: true });
  write('sub/.qwen-managed-worktrees/nested', 'before');
  write('sub/ok', 'before');
  commit();
  write('sub/.qwen-managed-worktrees/nested', 'after');
  write('sub/ok', 'after');
  expect(await read({ operation: 'status' })).toMatchObject({ unstaged: 1 });
  const diff = await read({ operation: 'diff' });
  expect(diff).toMatchObject({
    filesCount: 2,
    hiddenCount: 1,
    files: [expect.objectContaining({ path: 'sub/ok' })],
  });
  await expect(
    read({ operation: 'diffFile', path: 'sub/.qwen-managed-worktrees/nested' }),
  ).rejects.toMatchObject({ code: 'invalid_request' });
});

it('detects equal-size edits sharing the original index timestamp', async () => {
  git('config', 'core.trustctime', 'false');
  const time = Math.floor(Date.now() / 1000) - 60;
  const file = join(root, 'a');
  const index = join(root, '.git/index');
  write('a', 'old\n');
  utimesSync(file, time, time);
  commit();
  write('a', 'new\n');
  utimesSync(file, time, time);
  utimesSync(index, time, time);
  const before = snapshot();
  expect(git('--no-optional-locks', 'status', '--porcelain')).toBe('M a');
  expect(await read({ operation: 'status' })).toMatchObject({ unstaged: 1 });
  expect(await read({ operation: 'diff' })).toMatchObject({
    filesCount: 1,
    linesAdded: 1,
    linesRemoved: 1,
  });
  expect(await read({ operation: 'diffFile', path: 'a' })).toMatchObject({
    hunks: [{ lines: ['-old', '+new'] }],
  });
  expect(snapshot()).toEqual(before);
  expect(statSync(index).mtimeMs).toBe(time * 1000);
});

it('rejects an oversized index before opening or copying its contents', async () => {
  commit();
  const path = join(root, '.git/index');
  truncateSync(path, 64 * 1024 * 1024 + 1);
  vi.mocked(open).mockClear();
  vi.mocked(copyFile).mockClear();
  await expect(read({ operation: 'status' })).rejects.toMatchObject({
    code: 'workspace_git_unavailable',
  });
  expect(open).not.toHaveBeenCalled();
  expect(copyFile).not.toHaveBeenCalled();
});

it('leaves split-index shared files and index untouched across all four operations', async () => {
  write('a', 'one\n');
  commit();
  git('update-index', '--split-index');
  write('a', 'two\n');
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const targets = readdirSync(gitDir)
    .filter((name) => name === 'index' || name.startsWith('sharedindex.'))
    .map((name) => join(gitDir, name));
  expect(targets.length).toBeGreaterThan(1);
  const snap = () =>
    targets.map((p) => ({
      p,
      mtime: statSync(p).mtimeMs,
      bytes: readFileSync(p),
    }));
  const before = snap();
  for (const q of [
    { operation: 'status' },
    { operation: 'diff' },
    { operation: 'diffFile', path: 'a' },
    { operation: 'log' },
  ] as const) {
    await expect(read(q)).rejects.toMatchObject({
      code: 'workspace_git_unavailable',
    });
  }
  const after = snap();
  for (let i = 0; i < before.length; i++) {
    expect(after[i].mtime).toBe(before[i].mtime);
    expect(after[i].bytes).toEqual(before[i].bytes);
  }
  git('update-index', '--no-split-index');
  expect(await read({ operation: 'status' })).toMatchObject({ unstaged: 1 });
});

it.each([
  ['item', 'item/new.txt'],
  ['item/old.txt', 'item'],
])('reads both sides of a replacement from %s to %s', async (from, to) => {
  const item = join(root, 'item');
  if (from !== 'item') mkdirSync(item);
  write(from, 'old\n');
  commit();
  rmSync(item, { recursive: true });
  if (to !== 'item') mkdirSync(item);
  write(to, 'new\n');
  for (const staged of [false, true]) {
    if (staged) git('add', '-A');
    expect(await read({ operation: 'diff' })).toMatchObject({
      filesCount: 2,
      hiddenCount: 0,
      files: expect.arrayContaining([
        expect.objectContaining({ path: from, removed: 1, isDeleted: true }),
        expect.objectContaining({ path: to, added: 1, isUntracked: !staged }),
      ]),
    });
    expect(await read({ operation: 'diffFile', path: from })).toEqual({
      v: 1,
      path: from,
      available: true,
      hunks: [
        { oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ['-old'] },
      ],
    });
    expect(await read({ operation: 'diffFile', path: to })).toEqual({
      v: 1,
      path: to,
      available: true,
      hunks: [
        { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+new'] },
      ],
    });
  }
});

it('keeps the tracked deletion row when the same path is recreated untracked', async () => {
  write('a', 'old\n');
  commit();
  git('rm', '--cached', '-q', 'a');
  write('a', 'one\ntwo\n');
  const diff = await read({ operation: 'diff' });
  expect(diff).toMatchObject({
    files: [
      {
        path: 'a',
        added: 0,
        removed: 1,
        isDeleted: true,
        isUntracked: false,
      },
    ],
  });
  if (!('files' in diff)) throw new Error('Expected files');
  expect(diff.files.length + diff.hiddenCount).toBe(diff.filesCount);
  expect(await read({ operation: 'diffFile', path: 'a' })).toMatchObject({
    available: true,
    hunks: [{ lines: ['-old'] }],
  });
});

it('shows the untracked replacement at the source of a rename', async () => {
  write('old', 'before\n');
  commit();
  git('mv', 'old', 'new');
  write('old', 'replacement\n');
  expect(await read({ operation: 'diff' })).toMatchObject({
    files: [
      { path: 'new', oldPath: 'old' },
      { path: 'old', isUntracked: true, added: 1 },
    ],
  });
  expect(await read({ operation: 'diffFile', path: 'old' })).toMatchObject({
    hunks: [{ lines: ['+replacement'] }],
  });
});

it('keeps accessible rows when another path cannot be opened', async () => {
  const dir = join(root, 'sub');
  mkdirSync(dir);
  write('sub/a', 'before\n');
  write('b', 'before\n');
  commit();
  write('sub/a', 'after\n');
  git('add', 'sub/a');
  write('b', 'after\n');
  symlinkSync('b', join(root, 'link'));
  chmodSync(dir, 0o000);
  try {
    expect(await read({ operation: 'diff' })).toMatchObject({
      filesCount: 3,
      hiddenCount: 2,
      files: [{ path: 'b' }],
    });
  } finally {
    chmodSync(dir, 0o755);
  }
});

it('isolates rename hunks from large additions under the former path', async () => {
  const text = 'one\ntwo\nthree\nfour\nfive\nsix\n';
  write('old', text);
  commit();
  git('mv', 'old', 'new');
  write('new', text.replace('three', 'THREE'));
  mkdirSync(join(root, 'old'));
  write('old/large', 'x'.repeat(1_010_000));
  git('add', 'old/large');
  expect(await read({ operation: 'diffFile', path: 'new' })).toMatchObject({
    available: true,
    hunks: [{ lines: expect.arrayContaining(['-three', '+THREE']) }],
  });
});

it.each([
  '.qwen-child-workspaces/old',
  'sub/.QWEN-managed-extra/old',
  'sub/.qwen-managed-worktrees/old',
  'old\\name',
  'old\tname',
])('hides a rename with a non-queryable source %j', async (oldPath) => {
  const text = 'one\ntwo\nthree\nfour\nfive\nsix\n';
  mkdirSync(dirname(join(root, oldPath)), { recursive: true });
  write(oldPath, text);
  commit();
  git('mv', oldPath, 'newname');
  write('newname', text.replace('three', 'THREE'));
  expect(await read({ operation: 'diff' })).toMatchObject({
    filesCount: 1,
    hiddenCount: 1,
    files: [],
  });
  expect(await read({ operation: 'diffFile', path: 'newname' })).toMatchObject({
    available: false,
    hunks: [],
  });
});

it('never converts a broken index into clean status or echoes diagnostics', async () => {
  commit();
  write('.git/index', 'broken');
  await expect(read({ operation: 'status' })).rejects.toMatchObject({
    code: 'workspace_git_unavailable',
    message: 'workspace_git_unavailable',
    cause: 'git_exit',
  });
});
it.skipIf(process.platform === 'win32')(
  'still summarizes repositories tracking backslash or control names',
  async () => {
    write('back\\slash.txt', 'one\n');
    write('ctrl\x01name.txt', 'one\n');
    commit();
    expect(await read({ operation: 'status' })).toBeTruthy();
    expect(await read({ operation: 'diff' })).toBeTruthy();
  },
);
