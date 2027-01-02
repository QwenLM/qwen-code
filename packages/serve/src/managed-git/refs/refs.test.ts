/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ChildProcess, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { type Input, plan, run } from './refs.js';

let home: string;
let root: string;
const url = 'https://github.com/example/project.git';
const ctx = () => ({ root, signal: new AbortController().signal });
function git(...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      ...args,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
      env: {
        HOME: home,
        PATH: process.env['PATH'],
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    },
  ).trim();
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'g9-')));
  root = home;
  git('init', '-b', 'main', 'repo');
  root = join(home, 'repo');
  writeFileSync(join(root, 'tracked'), 'base');
  git('add', 'tracked');
  git('commit', '-m', 'base');
  return () => rmSync(home, { recursive: true, force: true });
});
async function inspect() {
  const result = await run(ctx(), { operation: 'refs' });
  if (result.operation !== 'refs') throw new Error();
  return result.data;
}
async function guard() {
  const { head, refsVersion } = await inspect();
  return { expectedHead: head, refsVersion };
}
it.each(['createBranch', 'addRemote', 'setRemote', 'removeRemote'] as const)(
  'predicts %s before dispatch and observes independent drift',
  async (operation) => {
    if (operation === 'setRemote' || operation === 'removeRemote')
      git('remote', 'add', 'origin', url);
    const config = () => readFileSync(join(root, '.git/config'));
    const original = config();
    const input = {
      ...(operation === 'addRemote' || operation === 'setRemote'
        ? { operation, url: url + '2' }
        : { operation }),
      name: operation === 'createBranch' ? 'a/topic' : 'origin',
      ...(await guard()),
    };
    const prepared = await plan(ctx(), { phase: 'prepare', input });
    if (prepared.operation !== 'prepare') throw new Error();
    const { before, intended } = prepared.data;
    const observe = async () =>
      (await plan(ctx(), { phase: 'actual', input })).data;
    expect(await observe()).toEqual({ v: 1, actual: before });
    expect(config()).toEqual(original);
    expect(git('branch', '--list', 'a/topic')).toBe('');
    const field = operation === 'createBranch' ? 'refs' : 'config';
    expect(intended[field]).not.toBe(before[field]);
    expect(intended).toEqual({ ...before, [field]: intended[field] });
    await run(ctx(), input);
    expect(await observe()).toEqual({ v: 1, actual: intended });
    expect(git('branch', '--show-current')).toBe('main');
    expect(git('status', '--porcelain')).toBe('');
    await expect(
      plan(ctx(), { phase: 'prepare', input }),
    ).rejects.toMatchObject({ status: 409 });
    git('branch', 'drift');
    expect(await observe()).not.toEqual({ v: 1, actual: intended });
  },
  15000,
);
it('reserves both the loose ref and reflog before creating a branch', async () => {
  const input = {
    operation: 'createBranch' as const,
    name: 'topic',
    ...(await guard()),
  };
  const metadataEntries = new Set(['refs/heads', 'logs/refs/heads']);
  while (metadataEntries.size < 19_998)
    metadataEntries.add(String(metadataEntries.size));
  const context = { ...ctx(), metadataEntries };
  const observe = (phase: string) => plan(context, { phase, input });
  const prepared = await observe('prepare');
  if (prepared.operation !== 'prepare') throw new Error();
  metadataEntries.add('one-too-many');
  await expect(observe('prepare')).rejects.toMatchObject({ status: 503 });
  await expect(run(context, input)).rejects.toMatchObject({ status: 503 });
  expect(git('branch', '--list', 'topic')).toBe('');
  expect(await observe('actual')).toMatchObject({
    data: { actual: prepared.data.before },
  });
});

it.each(['reflog', 'split index'])(
  'reserves room for a new %s before switching',
  async (kind) => {
    git('branch', 'topic');
    if (kind === 'split index') git('update-index', '--split-index');
    else rmSync(join(root, '.git/logs/HEAD'));
    const input = {
      operation: 'switchBranch' as const,
      name: 'topic',
      ...(await guard()),
    };
    const metadataEntries = new Set(
      Array.from({ length: 19_999 }, (_, i) => String(i)),
    );
    const context = { ...ctx(), metadataEntries };
    const observe = (phase: string) => plan(context, { phase, input });
    const prepared = await observe('prepare');
    if (prepared.operation !== 'prepare') throw new Error();
    metadataEntries.add('last-slot');
    await expect(observe('prepare')).rejects.toMatchObject({ status: 503 });
    await expect(run(context, input)).rejects.toMatchObject({ status: 503 });
    expect(await observe('actual')).toMatchObject({
      data: { actual: prepared.data.before },
    });
  },
);

it('counts metadata and retained ignored files in the workspace limit', async () => {
  const tree = (count: number, entry: string) =>
    execFileSync('git', ['mktree'], {
      cwd: root,
      encoding: 'utf8',
      input: Array.from({ length: count }, (_, i) => `${entry}\tf${i}\n`).join(
        '',
      ),
    }).trim();
  const sub = tree(998, `100644 blob ${git('rev-parse', ':tracked')}`);
  const target = tree(100, `040000 tree ${sub}`);
  git('branch', 'topic', git('commit-tree', target, '-m', 'large'));
  const input = {
    operation: 'switchBranch' as const,
    name: 'topic',
    ...(await guard()),
  };
  writeFileSync(join(root, '.git/info/exclude'), 'ignored-*\n');
  const metadata =
    1 + readdirSync(join(root, '.git'), { recursive: true }).length;
  const free = 100_000 - (1 + 100 + 100 * 998 + metadata);
  expect(free).toBeGreaterThan(0);
  for (let i = 0; i < free; i++) writeFileSync(join(root, `ignored-${i}`), '');
  const prepare = () => plan(ctx(), { phase: 'prepare', input });
  await expect(prepare()).resolves.toMatchObject({ operation: 'prepare' });
  writeFileSync(join(root, 'ignored-extra'), '');
  await expect(prepare()).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});

it('refuses a branch that would resolve an unlisted symbolic tag', async () => {
  const input = {
    operation: 'createBranch' as const,
    name: 'new',
    ...(await guard()),
  };
  const alias = 'refs/tags/alias';
  git('symbolic-ref', alias, 'refs/heads/new');
  expect(git('for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--list', 'new')).toBe('');
  expect(git('symbolic-ref', alias)).toBe('refs/heads/new');
  git('symbolic-ref', alias, 'refs/heads/main');
  const fresh = { ...input, ...(await guard()) };
  await expect(
    plan(ctx(), { phase: 'prepare', input: fresh }),
  ).resolves.toMatchObject({ operation: 'prepare' });
});
it('detects tag drift in a refs listing larger than 1 MiB', async () => {
  const head = git('rev-parse', 'HEAD');
  const tags = Array.from(
    { length: 20000 },
    (_, i) => `${head} refs/tags/v${String(i).padStart(5, '0')}\n`,
  );
  writeFileSync(join(root, '.git/packed-refs'), tags.join(''));
  const first = await guard();
  git('tag', 'last');
  expect((await guard()).refsVersion).not.toBe(first.refsVersion);
});
it('rejects a branch that would overflow the post-write evidence', async () => {
  const head = git('rev-parse', 'HEAD');
  const tag = (i: number) =>
    `${head} refs/tags/${String(i).padStart(5, '0')}${'x'.repeat(70)}\n`;
  const count = Math.floor(
    (1024 * 1024 - head.length - 19) / (tag(0).length + 1),
  );
  writeFileSync(
    join(root, '.git/packed-refs'),
    Array.from({ length: count }, (_, i) => tag(i)).join(''),
  );
  const input: Input = {
    operation: 'createBranch',
    name: 'b'.repeat(180),
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'actual', input })).resolves.toMatchObject({
    data: { actual: { head } },
  });
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--list', input.name)).toBe('');
  expect(await inspect()).toMatchObject({ head });
});
it('refuses planned mutations when refs evidence exceeds 1 MiB', async () => {
  const head = git('rev-parse', 'HEAD');
  const tags = Array.from(
    { length: 20000 },
    (_, i) => `${head} refs/tags/v${String(i).padStart(5, '0')}\n`,
  );
  writeFileSync(join(root, '.git/packed-refs'), tags.join(''));
  git('remote', 'add', 'origin', url);
  git('branch', 'other');
  const configBefore = readFileSync(join(root, '.git/config'));
  expect(await inspect()).toMatchObject({ head });
  const common = { name: 'origin', ...(await guard()) };
  const inputs: Input[] = [
    { operation: 'addRemote', url: url + '1', ...common, name: 'second' },
    { operation: 'setRemote', url: url + '2', ...common },
    { operation: 'removeRemote', ...common },
    { operation: 'switchBranch', ...common, name: 'other' },
  ];
  for (const input of inputs) {
    await expect(
      plan(ctx(), { phase: 'prepare', input }),
    ).rejects.toMatchObject({
      status: 409,
    });
    await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  }
  expect(readFileSync(join(root, '.git/config'))).toEqual(configBefore);
  expect(git('branch', '--show-current')).toBe('main');
});
it('creates without checkout, then switches and returns the new tip', async () => {
  const base = git('rev-parse', 'HEAD');
  expect((await inspect()).branches).toEqual([
    { name: 'main', oid: base, current: true, occupied: false },
  ]);
  await run(ctx(), {
    operation: 'createBranch',
    name: 'topic/a',
    ...(await guard()),
  });
  expect(git('branch', '--show-current')).toBe('main');
  expect(git('rev-parse', 'topic/a')).toBe(base);
  git('commit', '--allow-empty', '-m', 'next');
  expect(
    await run(ctx(), {
      operation: 'switchBranch',
      name: 'topic/a',
      ...(await guard()),
    }),
  ).toEqual({ operation: 'switchBranch', data: { head: base, v: 1 } });
  expect(git('branch', '--show-current')).toBe('topic/a');
});
it('binds sibling occupation and refuses an occupied branch', async () => {
  git('branch', 'topic');
  const old = await guard();
  git('worktree', 'add', '-q', join(home, 'other'), 'topic');
  const sibling = await run(
    { ...ctx(), root: join(home, 'other') },
    { operation: 'refs' },
  );
  expect(sibling.data).toMatchObject({
    branches: [
      { name: 'main', occupied: true },
      { name: 'topic', current: true },
    ],
  });
  expect((await inspect()).branches[1]).toMatchObject({
    occupied: true,
    current: false,
  });
  await expect(
    run(ctx(), { operation: 'createBranch', name: 'stale', ...old }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    run(ctx(), {
      operation: 'switchBranch',
      name: 'topic',
      ...(await guard()),
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});
it.each(['--assume-unchanged', '--skip-worktree'])(
  'refuses to switch with %s index entries',
  async (flag) => {
    git('branch', 'topic');
    git('update-index', flag, 'tracked');
    await expect(
      run(ctx(), {
        operation: 'switchBranch',
        name: 'topic',
        ...(await guard()),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(git('branch', '--show-current')).toBe('main');
  },
);
it('refuses to switch to a tree containing a gitlink', async () => {
  const head = git('rev-parse', 'HEAD');
  git('update-index', '--add', '--cacheinfo', `160000,${head},module`);
  const tip = git('commit-tree', git('write-tree'), '-m', 'gitlink');
  git('branch', 'topic', tip);
  git('reset', '-q', 'HEAD', '--', 'module');
  expect(git('status', '--porcelain')).toBe('');
  await expect(
    run(ctx(), {
      operation: 'switchBranch',
      name: 'topic',
      ...(await guard()),
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});
it('reserves an unborn sibling HEAD even without a branch tip', async () => {
  const old = await guard();
  const sibling = join(home, 'other');
  git('worktree', 'add', '-q', '--detach', sibling);
  git('-C', sibling, 'switch', '-q', '--orphan', 'topic');
  const fresh = await guard();
  expect(fresh.refsVersion).not.toBe(old.refsVersion);
  await expect(
    run(ctx(), { operation: 'createBranch', name: 'topic', ...fresh }),
  ).rejects.toMatchObject({ status: 409 });
  expect(git('-C', sibling, 'symbolic-ref', 'HEAD')).toBe('refs/heads/topic');
  expect(git('branch', '--list', 'topic')).toBe('');
});
it.each(['tracked', 'untracked', 'ignored', 'staged'])(
  'preserves %s files',
  async (mode) => {
    git('switch', '-qc', 'topic');
    writeFileSync(join(root, 'ignored'), 'target');
    git('add', 'ignored');
    git('commit', '-m', 'target');
    git('switch', '-q', 'main');
    const input = {
      operation: 'switchBranch' as const,
      name: 'topic',
      ...(await guard()),
    };
    writeFileSync(join(root, '.git/info/exclude'), 'ignored\n');
    writeFileSync(join(root, mode), 'keep');
    if (mode === 'staged') git('add', mode);
    await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
    expect(git('branch', '--show-current')).toBe('main');
    expect(readFileSync(join(root, mode), 'utf8')).toBe('keep');
  },
);
it('adds, replaces and removes config without accessing a remote', async () => {
  const name = 'origin';
  await run(ctx(), { operation: 'addRemote', name, url, ...(await guard()) });
  expect((await inspect()).remotes).toEqual([{ name, url }]);
  await run(ctx(), {
    operation: 'setRemote',
    name,
    url: url + '2',
    ...(await guard()),
  });
  expect(git('config', 'remote.origin.url')).toBe(url + '2');
  await run(ctx(), { operation: 'removeRemote', name, ...(await guard()) });
  expect(git('remote')).toBe('');
});
it.each(['addRemote', 'setRemote', 'removeRemote'] as const)(
  'preserves a concurrent URL change after recheck for %s',
  async (operation) => {
    const name = 'origin';
    if (operation !== 'addRemote') git('remote', 'add', name, url);
    const version = await guard();
    const concurrent = 'https://github.com/example/concurrent';
    const processes = channel('child_process');
    let injected = false;
    function inject(message: unknown) {
      const { process } = message as { process: ChildProcess };
      process.once('exit', () => {
        if (process.spawnargs.slice(-2).join(' ') !== 'rev-parse HEAD') return;
        git('config', 'remote.origin.url', concurrent);
        injected = true;
      });
    }
    processes.subscribe(inject);
    try {
      const change =
        operation === 'removeRemote'
          ? { operation }
          : { operation, url: url + '2' };
      await expect(
        run(ctx(), { ...change, name, ...version }),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      processes.unsubscribe(inject);
    }
    expect(injected).toBe(true);
    expect(git('config', '--get-all', 'remote.origin.url')).toBe(concurrent);
    expect(existsSync(join(root, '.git/config.lock'))).toBe(false);
  },
);
it.each(['comment', 'symref'])(
  'rejects %s drift during the final branch recheck',
  async (kind) => {
    const input = {
      operation: 'createBranch' as const,
      name: 'drift',
      ...(await guard()),
    };
    const file = join(root, '.git/config');
    const changed = readFileSync(file, 'utf8') + '# concurrent\n';
    const processes = channel('child_process');
    function inject(message: unknown) {
      const { process } = message as { process: ChildProcess };
      process.once('exit', () => {
        if (process.spawnargs.slice(-2).join(' ') === 'rev-parse HEAD') {
          if (kind === 'comment') writeFileSync(file, changed);
          else git('symbolic-ref', 'refs/tags/alias', 'refs/heads/drift');
        }
      });
    }
    processes.subscribe(inject);
    try {
      await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
    } finally {
      processes.unsubscribe(inject);
    }
    if (kind === 'comment') expect(readFileSync(file, 'utf8')).toBe(changed);
    else
      expect(git('symbolic-ref', 'refs/tags/alias')).toBe('refs/heads/drift');
    expect(git('branch', '--list', 'drift')).toBe('');
  },
);
it('rejects byte-only config drift between planning and execution', async () => {
  const input = {
    operation: 'addRemote' as const,
    name: 'origin',
    url,
    ...(await guard()),
  };
  await plan(ctx(), { phase: 'prepare', input });
  const file = join(root, '.git/config');
  const changed = readFileSync(file, 'utf8') + '# changed\n';
  writeFileSync(file, changed);
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(file, 'utf8')).toBe(changed);
});
it('leaves an existing config lock untouched', async () => {
  git('remote', 'add', 'origin', url);
  const lock = join(root, '.git/config.lock');
  writeFileSync(lock, 'other writer');
  await expect(
    run(ctx(), {
      operation: 'setRemote',
      name: 'origin',
      url: url + '2',
      ...(await guard()),
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(lock, 'utf8')).toBe('other writer');
  expect(git('config', 'remote.origin.url')).toBe(url);
});
it('rejects consecutive owner hyphens but permits them in repository names', async () => {
  const invalid = 'https://github.com/a--b/repo';
  await expect(
    run(ctx(), {
      operation: 'addRemote',
      name: 'origin',
      url: invalid,
      ...(await guard()),
    }),
  ).rejects.toMatchObject({ status: 400 });
  expect(git('remote')).toBe('');
  git('remote', 'add', 'origin', invalid);
  expect((await inspect()).remotes).toEqual([{ name: 'origin' }]);
  const valid = 'https://github.com/a-b/re--po';
  await run(ctx(), {
    operation: 'setRemote',
    name: 'origin',
    url: valid,
    ...(await guard()),
  });
  expect(git('config', 'remote.origin.url')).toBe(valid);
});
it('computes local divergence, distinguishes unknown and zero, protects upstream and tracking refs', async () => {
  git('remote', 'add', 'origin', url);
  git('config', 'branch.main.remote', 'origin');
  git('config', 'branch.main.merge', 'refs/heads/main');
  const remove = async () =>
    run(ctx(), {
      operation: 'removeRemote',
      name: 'origin',
      ...(await guard()),
    });
  const branch = async () => (await inspect()).branches[0];
  expect((await branch()).ahead).toBeUndefined();
  await expect(remove()).rejects.toMatchObject({ status: 409 });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  expect(await branch()).toMatchObject({
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
  });
  git('commit', '--allow-empty', '-m', 'local');
  const tip = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD^', '-m', 'remote');
  git('update-ref', 'refs/remotes/origin/main', tip);
  expect(await branch()).toMatchObject({ ahead: 1, behind: 1 });
  git('branch', '--unset-upstream');
  await expect(remove()).rejects.toMatchObject({ status: 409 });
  expect(git('rev-parse', 'refs/remotes/origin/main')).toBe(tip);
});
it.each(['head', 'config', 'tip', 'symbolic'])(
  'rejects %s drift',
  async (mode) => {
    git('branch', 'other');
    const old = await guard();
    if (mode === 'head') git('commit', '--allow-empty', '-m', 'next');
    if (mode === 'config') git('config', 'branch.main.description', 'changed');
    if (mode === 'tip')
      git(
        'update-ref',
        'refs/heads/other',
        git('commit-tree', 'HEAD^{tree}', '-m', 'tip'),
      );
    if (mode === 'symbolic') git('switch', '-q', 'other');
    await expect(
      run(ctx(), { operation: 'createBranch', name: 'stale', ...old }),
    ).rejects.toMatchObject({ status: 409 });
    expect(git('branch', '--list', 'stale')).toBe('');
  },
);
it('redacts unsafe URLs and refuses duplicate config', async () => {
  git('remote', 'add', 'origin', 'https://fixture@example.invalid/private');
  expect((await inspect()).remotes).toEqual([{ name: 'origin' }]);
  git('config', '--add', 'remote.origin.url', url);
  await expect(inspect()).rejects.toMatchObject({ status: 409 });
});
it('rejects unsafe names, revision expressions, URL and extra keys', async () => {
  const base = {
    operation: 'createBranch' as const,
    name: 'topic',
    ...(await guard()),
  };
  for (const extra of [
    { name: '-bad' },
    { name: 'a/../bad' },
    { expectedHead: 'HEAD' },
    { force: true },
  ])
    await expect(run(ctx(), { ...base, ...extra })).rejects.toMatchObject({
      status: 400,
    });
  await expect(
    run(ctx(), { ...base, operation: 'addRemote', url: url + '?query' }),
  ).rejects.toMatchObject({ status: 400 });
  expect(git('branch', '--list', 'topic')).toBe('');
});
it('rejects non-plain envelopes and inherited or non-enumerable keys with 400', async () => {
  const input: Input = {
    operation: 'createBranch',
    name: 'proto-test',
    ...(await guard()),
  };
  for (const bad of [null, undefined, 1, 'prepare', []]) {
    await expect(
      plan(ctx(), bad as unknown as Record<string, unknown>),
    ).rejects.toMatchObject({ status: 400 });
  }
  const arr = Object.assign([], { phase: 'prepare', input });
  await expect(
    plan(ctx(), arr as unknown as Record<string, unknown>),
  ).rejects.toMatchObject({ status: 400 });
  for (const operation of ['createBranch', 'addRemote'] as const) {
    const fields: Record<string, unknown> = {
      operation,
      name: operation === 'createBranch' ? 'inherited' : 'origin',
      ...(await guard()),
    };
    if (operation === 'addRemote') fields['url'] = url;
    const inherited = Object.assign(Object.create(fields), {
      a: 1,
      b: 2,
      c: 3,
      d: 4,
    }) as unknown as Input;
    await expect(run(ctx(), inherited)).rejects.toMatchObject({ status: 400 });
  }
  const hidden = { ...input };
  Object.defineProperty(hidden, 'extra', { value: 1 });
  await expect(run(ctx(), hidden)).rejects.toMatchObject({ status: 400 });
  const hiddenName = { ...input };
  Object.defineProperty(hiddenName, 'name', { enumerable: false });
  await expect(run(ctx(), hiddenName)).rejects.toMatchObject({ status: 400 });
  for (const key of ['operation', 'name']) {
    const accessor = { ...input };
    Object.defineProperty(accessor, key, {
      get() {
        throw new Error('read before validation');
      },
    });
    await expect(run(ctx(), accessor)).rejects.toMatchObject({ status: 400 });
  }
  const envelope = {
    input,
    get phase() {
      return 'prepare';
    },
  };
  await expect(plan(ctx(), envelope)).rejects.toMatchObject({ status: 400 });
  expect(git('branch', '--list', 'proto-test', 'inherited')).toBe('');
  expect(git('remote')).toBe('');
});
it('rejects invalid refname semantics with 400 before guard or phase checks', async () => {
  const { expectedHead, refsVersion } = await guard();
  for (const name of [
    'a..b',
    'a//b',
    'foo/',
    'foo.',
    'foo/.bar',
    'foo/bar.lock',
  ]) {
    const input: Input = {
      operation: 'createBranch',
      name,
      expectedHead,
      refsVersion,
    };
    await expect(run(ctx(), input)).rejects.toMatchObject({ status: 400 });
    const stale = { ...input, expectedHead: '0'.repeat(expectedHead.length) };
    await expect(run(ctx(), stale)).rejects.toMatchObject({ status: 400 });
    await expect(
      plan(ctx(), { phase: 'prepare', input: stale }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(plan(ctx(), { phase: 'actual', input })).rejects.toMatchObject(
      { status: 400 },
    );
  }
});
it('distinguishes branches at the same tip even with an ambiguous HEAD ref', async () => {
  git('branch', 'sibling');
  git('update-ref', 'refs/tags/HEAD', 'HEAD');
  const input: Input = {
    operation: 'createBranch',
    name: 'new',
    ...(await guard()),
  };
  const prepared = await plan(ctx(), { phase: 'prepare', input });
  if (prepared.operation !== 'prepare') throw new Error();
  git('switch', '-q', 'sibling');
  const observed = await plan(ctx(), { phase: 'actual', input });
  if (observed.operation !== 'actual') throw new Error();
  expect(observed.data.actual.head).toBe(prepared.data.before.head);
  expect(observed.data.actual.symbolicRef).not.toBe(
    prepared.data.before.symbolicRef,
  );
});
it('observes detached HEAD in actual while keeping writes on an attached branch', async () => {
  const input: Input = {
    operation: 'createBranch',
    name: 'from-main',
    ...(await guard()),
  };
  const prepared = await plan(ctx(), { phase: 'prepare', input });
  if (prepared.operation !== 'prepare') throw new Error();
  git('checkout', '-q', '--detach', 'HEAD');
  const observed = await plan(ctx(), { phase: 'actual', input });
  if (observed.operation !== 'actual') throw new Error();
  const { before } = prepared.data;
  const { actual } = observed.data;
  expect(
    Object.keys(before).filter(
      (key) =>
        before[key as keyof typeof before] !==
        actual[key as keyof typeof actual],
    ),
  ).toEqual(['symbolicRef']);
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { ...input, ...(await guard()) },
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--list', 'from-main')).toBe('');
});
it('rejects unlisted dangling symrefs in a linked worktree private refs dir', async () => {
  git('branch', 'wtbranch');
  const wt = join(home, 'wt');
  git('worktree', 'add', '-q', wt, 'wtbranch');
  git('-C', wt, 'symbolic-ref', 'refs/worktree/dangle', 'refs/heads/newbr');
  git('-C', wt, 'symbolic-ref', 'refs/bisect/dangle', 'refs/heads/newbr');
  const wtCtx = () => ({ root: wt, signal: new AbortController().signal });
  const snap = await run(wtCtx(), { operation: 'refs' });
  if (snap.operation !== 'refs') throw new Error();
  const input: Input = {
    operation: 'createBranch',
    name: 'newbr',
    expectedHead: snap.data.head,
    refsVersion: snap.data.refsVersion,
  };
  await expect(
    plan(wtCtx(), { phase: 'prepare', input }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(wtCtx(), input)).rejects.toMatchObject({ status: 409 });
  await expect(
    run(ctx(), { ...input, ...(await guard()) }),
  ).rejects.toMatchObject({ status: 409 });
  git('-C', wt, 'symbolic-ref', '--delete', 'refs/worktree/dangle');
  git('-C', wt, 'symbolic-ref', '--delete', 'refs/bisect/dangle');
  git('symbolic-ref', 'refs/worktree/dangle', 'refs/heads/newbr');
  await expect(
    plan(wtCtx(), { phase: 'prepare', input }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(wtCtx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--list', input.name)).toBe('');
  git('symbolic-ref', '--delete', 'refs/worktree/dangle');
  git('update-ref', 'refs/worktree/main-only', 'HEAD');
  git('update-ref', 'refs/bisect/main-bisect', 'HEAD');
  git('-C', wt, 'update-ref', 'refs/bisect/wt-live', 'HEAD');
  const wtSnap = await run(wtCtx(), { operation: 'refs' });
  if (wtSnap.operation !== 'refs') throw new Error();
  const freshInput: Input = {
    ...input,
    expectedHead: wtSnap.data.head,
    refsVersion: wtSnap.data.refsVersion,
  };
  const prepared = await plan(wtCtx(), { phase: 'prepare', input: freshInput });
  if (prepared.operation !== 'prepare') throw new Error();
  await run(wtCtx(), freshInput);
  const actual = await plan(wtCtx(), { phase: 'actual', input: freshInput });
  if (actual.operation !== 'actual') throw new Error();
  expect(actual.data.actual).toEqual(prepared.data.intended);
});
it('rejects Proxy requests and envelopes before invoking their traps', async () => {
  const input: Input = {
    operation: 'createBranch',
    name: 'topic',
    ...(await guard()),
  };
  const envelope = { phase: 'prepare', input };
  let calls = 0;
  const boom = () => {
    calls++;
    throw new Error('proxy trap');
  };
  for (const trap of [
    'getPrototypeOf',
    'ownKeys',
    'getOwnPropertyDescriptor',
    'get',
  ]) {
    const handler = { [trap]: boom };
    const proxy = new Proxy(input, handler);
    await expect(
      run(ctx(), new Proxy({ operation: 'refs' } as const, handler)),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      plan(ctx(), { ...envelope, input: proxy }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      plan(ctx(), new Proxy(envelope, handler)),
    ).rejects.toMatchObject({ status: 400 });
  }
  expect(calls).toBe(0);
});
it('keeps prepare read-only if the caller reuses the request', async () => {
  git('branch', 'topic');
  const input = {
    operation: 'createBranch',
    name: 'topic',
    ...(await guard()),
  };
  const pending = plan(ctx(), { phase: 'prepare', input });
  input.operation = 'switchBranch';
  await expect(pending).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});
it('refuses to report incomplete remotes from worktree-specific config', async () => {
  git('config', 'extensions.worktreeConfig', 'true');
  git('config', '--worktree', 'remote.origin.url', url);
  expect(git('remote', 'get-url', 'origin')).toBe(url);
  await expect(inspect()).rejects.toMatchObject({ status: 409 });
});
it('lists refs with local filter, submodule and credential settings while refusing writes', async () => {
  git('config', 'submodule.example.active', 'true');
  git('config', 'filter.lfs.required', 'false');
  git('config', 'credential.useHttpPath', 'true');
  git('config', 'url.https://github.com/.insteadOf', 'git@github.com:');
  git('config', 'core.excludesFile', '/dev/null');
  expect((await inspect()).branches[0].name).toBe('main');
  await expect(
    run(ctx(), {
      operation: 'createBranch',
      name: 'topic',
      ...(await guard()),
    }),
  ).rejects.toMatchObject({ status: 409 });
  git('config', 'include.path', 'other.config');
  await expect(inspect()).rejects.toMatchObject({ status: 409 });
});
it('preserves extra remote settings and narrowed fetch refspecs', async () => {
  git('remote', 'add', 'origin', url);
  git('remote', 'add', 'company.com', url);
  git('config', 'remote.origin.tagOpt', '--no-tags');
  git('config', 'remote.origin.prune', 'true');
  git(
    'config',
    'remote.origin.fetch',
    '+refs/heads/main:refs/remotes/origin/main',
  );
  const snap = await inspect();
  expect(snap.remotes).toEqual([
    { name: 'origin', url },
    { name: 'company.com', url },
  ]);
  await expect(
    run(ctx(), {
      operation: 'setRemote',
      name: 'company.com',
      url: url + '3',
      ...(await guard()),
    }),
  ).rejects.toMatchObject({ status: 400 });
  await run(ctx(), {
    operation: 'setRemote',
    name: 'origin',
    url: url + '2',
    ...(await guard()),
  });
  expect(git('config', 'remote.origin.url')).toBe(url + '2');
  expect(git('config', 'remote.origin.tagopt')).toBe('--no-tags');
  expect(git('config', 'remote.origin.prune')).toBe('true');
  expect(git('config', 'remote.origin.fetch')).toBe(
    '+refs/heads/main:refs/remotes/origin/main',
  );
  await run(ctx(), {
    operation: 'removeRemote',
    name: 'origin',
    ...(await guard()),
  });
  expect(git('remote')).toBe('company.com');
});
it('switches with benign ignored files and leaves them intact', async () => {
  git('branch', 'topic');
  writeFileSync(join(root, '.git/info/exclude'), 'node_modules/\n.env\n');
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(join(root, 'node_modules/dep'), 'modules');
  writeFileSync(join(root, '.env'), 'secret');
  await run(ctx(), {
    operation: 'switchBranch',
    name: 'topic',
    ...(await guard()),
  });
  expect(git('branch', '--show-current')).toBe('topic');
  expect(readFileSync(join(root, '.env'), 'utf8')).toBe('secret');
  expect(readFileSync(join(root, 'node_modules/dep'), 'utf8')).toBe('modules');
});
it('checks bare root refs/worktree loose files from a linked worktree', async () => {
  git('branch', 'wtbranch');
  const wt = join(home, 'wt-root');
  git('worktree', 'add', '-q', wt, 'wtbranch');
  const wtCtx = () => ({ root: wt, signal: new AbortController().signal });
  const makeInput = async (name: string) => {
    const snap = await run(wtCtx(), { operation: 'refs' });
    if (snap.operation !== 'refs') throw new Error();
    const input: Input = {
      operation: 'createBranch',
      name,
      expectedHead: snap.data.head,
      refsVersion: snap.data.refsVersion,
    };
    return input;
  };
  git('-C', wt, 'symbolic-ref', 'refs/worktree', 'refs/heads/root-br');
  const danglingInput = await makeInput('root-br');
  await expect(
    plan(wtCtx(), { phase: 'prepare', input: danglingInput }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(wtCtx(), danglingInput)).rejects.toMatchObject({
    status: 409,
  });
  git('-C', wt, 'symbolic-ref', 'refs/worktree', 'refs/heads/wtbranch');
  const liveInput = await makeInput('after-live-root');
  const prepared = await plan(wtCtx(), { phase: 'prepare', input: liveInput });
  if (prepared.operation !== 'prepare') throw new Error();
  await run(wtCtx(), liveInput);
  const actual = await plan(wtCtx(), { phase: 'actual', input: liveInput });
  if (actual.operation !== 'actual') throw new Error();
  expect(actual.data.actual).toEqual(prepared.data.intended);
  expect(git('branch', '--list', 'root-br')).toBe('');
});
it('binds refsVersion and prepare prediction to tag drift', async () => {
  const stale = await guard();
  const input: Input = {
    operation: 'addRemote',
    name: 'origin',
    url,
    ...stale,
  };
  git('tag', 'external-tag');
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  expect(git('tag', '--list', 'external-tag')).toBe('external-tag');
  expect(git('remote')).toBe('');
  const createInput: Input = {
    operation: 'createBranch',
    name: 'with-tag',
    ...(await guard()),
  };
  const prepared = await plan(ctx(), { phase: 'prepare', input: createInput });
  if (prepared.operation !== 'prepare') throw new Error();
  git('tag', 'second-tag');
  await expect(run(ctx(), createInput)).rejects.toMatchObject({
    status: 409,
  });
  const fresh = {
    ...createInput,
    ...(await guard()),
  };
  const p2 = await plan(ctx(), { phase: 'prepare', input: fresh });
  if (p2.operation !== 'prepare') throw new Error();
  await run(ctx(), fresh);
  const a2 = await plan(ctx(), { phase: 'actual', input: fresh });
  if (a2.operation !== 'actual') throw new Error();
  expect(a2.data.actual).toEqual(p2.data.intended);
});
it('supports multi-value fetch refspecs and preserves them on setRemote', async () => {
  git('remote', 'add', 'origin', url);
  git('config', 'remote.origin.url', url);
  git('remote', 'set-branches', '--add', 'origin', 'next');
  expect(git('config', '--get-all', 'remote.origin.fetch').split('\n')).toEqual(
    [
      '+refs/heads/*:refs/remotes/origin/*',
      '+refs/heads/next:refs/remotes/origin/next',
    ],
  );
  const input: Input = {
    operation: 'setRemote',
    name: 'origin',
    url: url + '2',
    ...(await guard()),
  };
  const prepared = await plan(ctx(), { phase: 'prepare', input });
  if (prepared.operation !== 'prepare') throw new Error();
  await run(ctx(), input);
  const actual = await plan(ctx(), { phase: 'actual', input });
  if (actual.operation !== 'actual') throw new Error();
  expect(actual.data.actual).toEqual(prepared.data.intended);
  expect(
    git('config', '--get-all', 'remote.origin.fetch').split('\n'),
  ).toHaveLength(2);
  git('config', '--unset-all', 'remote.origin.fetch', 'next');
  git('remote', 'set-branches', 'origin', '*');
  git(
    'config',
    '--add',
    'remote.origin.fetch',
    '+refs/heads/next:refs/remotes/origin/next',
  );
  await run(ctx(), {
    operation: 'removeRemote',
    name: 'origin',
    ...(await guard()),
  });
  expect(git('remote')).toBe('');
});
it('creates a branch over an empty leftover refs directory', async () => {
  mkdirSync(join(root, '.git/refs/heads/leftover'));
  const input: Input = {
    operation: 'createBranch',
    name: 'leftover',
    ...(await guard()),
  };
  await run(ctx(), input);
  expect(git('rev-parse', 'refs/heads/leftover')).toBe(
    git('rev-parse', 'HEAD'),
  );
  mkdirSync(join(root, '.git/refs/heads/other'));
  writeFileSync(
    join(root, '.git/refs/heads/other/unlisted'),
    git('rev-parse', 'HEAD'),
  );
  await expect(
    run(ctx(), {
      operation: 'createBranch',
      name: 'other/unlisted',
      ...(await guard()),
    }),
  ).rejects.toMatchObject({ status: 409 });
});
it('rejects case-mismatched parent casing on macOS/Windows while allowing matching siblings', async () => {
  git('branch', 'Feature/one');
  const bad: Input = {
    operation: 'createBranch',
    name: 'feature/two',
    ...(await guard()),
  };
  if (process.platform === 'darwin' || process.platform === 'win32') {
    await expect(
      plan(ctx(), { phase: 'prepare', input: bad }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(run(ctx(), bad)).rejects.toMatchObject({ status: 409 });
    expect(git('branch', '--list', 'Feature/two')).toBe('');
  } else {
    await run(ctx(), bad);
  }
  const good: Input = {
    operation: 'createBranch',
    name: 'Feature/three',
    ...(await guard()),
  };
  const prepared = await plan(ctx(), { phase: 'prepare', input: good });
  if (prepared.operation !== 'prepare') throw new Error();
  await run(ctx(), good);
  const actual = await plan(ctx(), { phase: 'actual', input: good });
  if (actual.operation !== 'actual') throw new Error();
  expect(actual.data.actual).toEqual(prepared.data.intended);
});
it('refuses removeRemote when custom fetch destinations have tracking refs', async () => {
  git('remote', 'add', 'origin', url);
  git(
    'config',
    'remote.origin.fetch',
    '+refs/heads/main:refs/remotes/cache/main',
  );
  git('update-ref', 'refs/remotes/cache/main', 'HEAD');
  const configBefore = readFileSync(join(root, '.git/config'));
  const input: Input = {
    operation: 'removeRemote',
    name: 'origin',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(join(root, '.git/config'))).toEqual(configBefore);
  expect(git('rev-parse', 'refs/remotes/cache/main')).toBe(
    git('rev-parse', 'HEAD'),
  );
  git('update-ref', '-d', 'refs/remotes/cache/main');
  git(
    'config',
    '--add',
    'remote.origin.fetch',
    '+refs/heads/*:refs/cache/*/tip',
  );
  git('update-ref', 'refs/cache/main/tip', 'HEAD');
  await expect(
    run(ctx(), { ...input, ...(await guard()) }),
  ).rejects.toMatchObject({ status: 409 });
  git('update-ref', '-d', 'refs/cache/main/tip');
  git('update-ref', 'refs/cache/main/other', 'HEAD');
  await run(ctx(), { ...input, ...(await guard()) });
  expect(git('remote')).toBe('');
});
it('handles repositories with large file indexes over 1 MiB', async () => {
  const dir = join(root, 'many-files');
  mkdirSync(dir);
  for (let i = 0; i < 4500; i++)
    writeFileSync(join(dir, `${'a'.repeat(185)}-${i}`), '');
  git('add', 'many-files');
  git('commit', '-qm', 'many files');
  const indexBytes = git('ls-files', '-svz');
  expect(Buffer.byteLength(indexBytes)).toBeGreaterThan(1024 * 1024);
  const input: Input = {
    operation: 'addRemote',
    name: 'origin',
    url,
    ...(await guard()),
  };
  const prepared = await plan(ctx(), { phase: 'prepare', input });
  if (prepared.operation !== 'prepare') throw new Error();
  expect(prepared.data.before.index).toBe(
    createHash('sha256').update(indexBytes).digest('hex'),
  );
  await run(ctx(), input);
  const actual = await plan(ctx(), { phase: 'actual', input });
  if (actual.operation !== 'actual') throw new Error();
  expect(actual.data.actual).toEqual(prepared.data.intended);
  git('branch', 'topic');
  await run(ctx(), {
    operation: 'switchBranch',
    name: 'topic',
    ...(await guard()),
  });
  expect(git('branch', '--show-current')).toBe('topic');
}, 30000);
it('supports remote.pushDefault and protects its named remote on removal', async () => {
  git('remote', 'add', 'origin', url);
  git('remote', 'add', 'other', url);
  git('config', 'remote.pushDefault', 'other');
  expect((await inspect()).remotes).toHaveLength(2);
  await run(ctx(), {
    operation: 'removeRemote',
    name: 'origin',
    ...(await guard()),
  });
  expect(git('remote')).toBe('other');
  git('config', 'remote.pushDefault', 'other');
  await expect(
    run(ctx(), {
      operation: 'removeRemote',
      name: 'other',
      ...(await guard()),
    }),
  ).rejects.toMatchObject({ status: 409 });
});
it('removes origin without touching sibling dotted remote origin.dev', async () => {
  git('remote', 'add', 'origin', url);
  git('remote', 'add', 'origin.dev', url);
  await run(ctx(), {
    operation: 'removeRemote',
    name: 'origin',
    ...(await guard()),
  });
  expect(git('remote')).toBe('origin.dev');
  expect(git('config', 'remote.origin.dev.url')).toBe(url);
});
it('predicts switchBranch across modes, paths, ignored collisions and dirty actual', async () => {
  git('branch', 'same-tip');
  git('switch', '-qc', 'feature');
  mkdirSync(join(root, 'a-b'), { recursive: true });
  mkdirSync(join(root, 'a/sub'), { recursive: true });
  mkdirSync(join(root, '中文'), { recursive: true });
  writeFileSync(join(root, 'a-a'), 'regular');
  writeFileSync(join(root, 'a-b/run.sh'), '#!/bin/sh\n');
  chmodSync(join(root, 'a-b/run.sh'), 0o755);
  writeFileSync(join(root, 'a.txt'), 'dot');
  writeFileSync(join(root, "a/sub/space (1) [a]'b'!.txt"), 'special');
  writeFileSync(join(root, '中文/测试 文件.txt'), '你好');
  if (process.platform !== 'win32')
    writeFileSync(join(root, 'a/sub/tab\t"q".txt'), 'posix-special');
  git('add', '-A');
  git('commit', '-qm', 'feature tree');
  const featureOid = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');

  // The managed access layer refuses symlinks, so a 120000 entry in the target
  // tree or the current index must be refused before any checkout.
  git('switch', '-qc', 'symlink-target');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `120000,${git('rev-parse', ':tracked')},tracked-link`,
  );
  git('commit', '-qm', 'symlink');
  git('switch', '-q', 'main');
  const symlinked: Input = {
    operation: 'switchBranch',
    name: 'symlink-target',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: symlinked }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(ctx(), symlinked)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
  if (process.platform !== 'win32') {
    git('switch', '-q', 'symlink-target');
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: { operation: 'switchBranch', name: 'main', ...(await guard()) },
      }),
    ).rejects.toMatchObject({ status: 409 });
    git('switch', '-q', 'main');
  }
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');

  const sameInput: Input = {
    operation: 'switchBranch',
    name: 'same-tip',
    ...(await guard()),
  };
  const samePlan = await plan(ctx(), { phase: 'prepare', input: sameInput });
  if (samePlan.operation !== 'prepare') throw new Error();
  expect(samePlan.data.intended).toEqual({
    ...samePlan.data.before,
    symbolicRef: sha('refs/heads/same-tip'),
    files: sha('[]'),
  });
  await run(ctx(), sameInput);
  expect(await plan(ctx(), { phase: 'actual', input: sameInput })).toEqual({
    operation: 'actual',
    data: { v: 1, actual: samePlan.data.intended },
  });

  writeFileSync(join(root, '.git/info/exclude'), 'a-a\n.env\n');
  writeFileSync(join(root, '.env'), 'benign');
  writeFileSync(join(root, 'a-a'), 'local-ignored');
  const diffInput: Input = {
    operation: 'switchBranch',
    name: 'feature',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: diffInput }),
  ).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(join(root, 'a-a'), 'utf8')).toBe('local-ignored');
  rmSync(join(root, 'a-a'));

  const indexBefore = readFileSync(join(root, '.git/index'));
  const headBefore = readFileSync(join(root, '.git/HEAD'));
  const diffPlan = await plan(ctx(), { phase: 'prepare', input: diffInput });
  if (diffPlan.operation !== 'prepare') throw new Error();
  expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
  expect(readFileSync(join(root, '.git/HEAD'))).toEqual(headBefore);
  expect(existsSync(join(root, '中文/测试 文件.txt'))).toBe(false);
  expect(diffPlan.data.intended).toEqual({
    ...diffPlan.data.before,
    head: featureOid,
    symbolicRef: sha('refs/heads/feature'),
    index: diffPlan.data.intended.index,
    files: sha('[]'),
  });
  expect(diffPlan.data.intended.index).not.toBe(diffPlan.data.before.index);
  await run(ctx(), diffInput);
  expect(await plan(ctx(), { phase: 'actual', input: diffInput })).toEqual({
    operation: 'actual',
    data: { v: 1, actual: diffPlan.data.intended },
  });
  expect(readFileSync(join(root, '.env'), 'utf8')).toBe('benign');
  writeFileSync(join(root, 'a-a'), 'partial-drift');
  const dirty = await plan(ctx(), { phase: 'actual', input: diffInput });
  if (dirty.operation !== 'actual') throw new Error();
  expect(dirty.data.actual.files).not.toBe(diffPlan.data.intended.files);
});
