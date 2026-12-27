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

it.each(['stage', 'unstage', 'commit'] as const)(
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

it('rejects mismatched plan and commit envelopes before writing', async () => {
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
});

it.each(['.qwen-managed-worktrees/session/file', '.qwen-managed-storage.json'])(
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
it('stages only verified bytes and modes even if paths change at update-index', async () => {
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
});
it('stages literal whole files and deletions and only restores the selected index entries', async () => {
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
});
it('commits exactly the staged tree including both rename ends with explicit identity only once', async () => {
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
});
it.each([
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
it('can unstage an oversized patch but cannot commit it', async () => {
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
it('disables binary and empty commits', async () => {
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
it('validates input, selected versions and cancellation', async () => {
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
it.each(['config', 'config.worktree'])(
  'rejects a linked %s before reading Git configuration',
  async (name) => {
    const file = path(`.git/${name}`);
    if (name === 'config') renameSync(file, path('.git/original'));
    else write('.git/original', '');
    symlinkSync('original', file);
    await expect(preview()).rejects.toMatchObject({ status: 409 });
  },
);

it('rejects external configuration, conflicts and detached HEAD', async () => {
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
});
