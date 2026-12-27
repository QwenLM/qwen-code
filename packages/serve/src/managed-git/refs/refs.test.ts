import { type ChildProcess, execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { plan, run } from './refs.js';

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
      env: {
        HOME: home,
        PATH: '/usr/bin:/bin',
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
  await expect(plan(ctx(), { phase: 'prepare', input })).resolves.toMatchObject(
    { operation: 'prepare' },
  );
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
  const input = {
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
  expect(git('branch', '--list', input.name)).toBe('');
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
it('rejects comment drift during the final branch recheck', async () => {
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
        writeFileSync(file, changed);
      }
    });
  }
  processes.subscribe(inject);
  try {
    await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  } finally {
    processes.unsubscribe(inject);
  }
  expect(readFileSync(file, 'utf8')).toBe(changed);
  expect(git('branch', '--list', 'drift')).toBe('');
});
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
