/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ChildProcess, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { isPrivatePathSegment } from '../../workspace-private-paths.js';
import { type Input, plan, run } from './refs.js';

let home: string;
let root: string;
const ctx = () => ({ root, signal: new AbortController().signal });
const emptyFiles = createHash('sha256').update('[]').digest('hex');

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
  home = realpathSync(mkdtempSync(join(tmpdir(), 'd73-switch-')));
  root = home;
  git('init', '-b', 'main', 'repo');
  root = join(home, 'repo');
  writeFileSync(join(root, 'tracked'), 'base');
  git('add', 'tracked');
  git('commit', '-qm', 'base');
  return () => rmSync(home, { recursive: true, force: true });
});

function rawBlob(content: string) {
  return execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: root,
    input: content,
    encoding: 'utf8',
    env: {
      HOME: home,
      PATH: process.env['PATH'],
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: '',
    },
  }).trim();
}

async function guard(targetRoot = root) {
  const result = await run(
    { root: targetRoot, signal: new AbortController().signal },
    { operation: 'refs' },
  );
  if (result.operation !== 'refs') throw new Error();
  return {
    expectedHead: result.data.head,
    refsVersion: result.data.refsVersion,
  };
}

async function prepareAndSwitch(name: string, targetRoot = root) {
  const context = { root: targetRoot, signal: new AbortController().signal };
  const input: Input = {
    operation: 'switchBranch',
    name,
    ...(await guard(targetRoot)),
  };
  const prepared = await plan(context, { phase: 'prepare', input });
  if (prepared.operation !== 'prepare') throw new Error();
  expect(await plan(context, { phase: 'actual', input })).toEqual({
    operation: 'actual',
    data: { v: 1, actual: prepared.data.before },
  });
  await run(context, input);
  expect(await plan(context, { phase: 'actual', input })).toEqual({
    operation: 'actual',
    data: { v: 1, actual: prepared.data.intended },
  });
  return prepared.data;
}

it('projects an empty orphan target tree and switches back cleanly', async () => {
  git('switch', '-q', '--orphan', 'empty-branch');
  git('commit', '--allow-empty', '-qm', 'empty');
  git('switch', '-q', 'main');
  const toEmpty = await prepareAndSwitch('empty-branch');
  expect(toEmpty.intended.index).toBe(
    createHash('sha256').update('').digest('hex'),
  );
  expect(toEmpty.intended.files).toBe(emptyFiles);
  await prepareAndSwitch('main');
  expect(readFileSync(join(root, 'tracked'), 'utf8')).toBe('base');
});

it('rejects switchBranch prepare for invalid branch states, index flags, submodules and locks', async () => {
  git('branch', 'topic');
  // The read-only refs query is never plannable.
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { operation: 'refs' } as unknown as Input,
    }),
  ).rejects.toMatchObject({ status: 400 });
  const missing: Input = {
    operation: 'switchBranch',
    name: 'nope',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: missing }),
  ).rejects.toMatchObject({ status: 409 });

  const sameCurrent: Input = {
    operation: 'switchBranch',
    name: 'main',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: sameCurrent }),
  ).rejects.toMatchObject({ status: 409 });

  const sibling = join(home, 'wt-occ');
  git('worktree', 'add', '-q', sibling, 'topic');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
    }),
  ).rejects.toMatchObject({ status: 409 });
  git('worktree', 'remove', '--force', sibling);

  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    git('update-index', flag, 'tracked');
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
      }),
    ).rejects.toMatchObject({ status: 409 });
    git('update-index', flag.replace('--', '--no-'), 'tracked');
  }

  const head = git('rev-parse', 'HEAD');
  git('update-index', '--add', '--cacheinfo', `160000,${head},submod`);
  const gitlinkCommit = git('commit-tree', git('write-tree'), '-m', 'gitlink');
  git('branch', 'with-gitlink', gitlinkCommit);
  git('reset', '-q', 'HEAD', '--', 'submod');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: {
        operation: 'switchBranch',
        name: 'with-gitlink',
        ...(await guard()),
      },
    }),
  ).rejects.toMatchObject({ status: 409 });

  // Current index containing a 160000 gitlink -> rejected in prepare
  git('switch', '-q', 'with-gitlink');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { operation: 'switchBranch', name: 'main', ...(await guard()) },
    }),
  ).rejects.toMatchObject({ status: 409 });
  git('switch', '-q', 'main');

  for (const state of [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'REBASE_HEAD',
    'BISECT_LOG',
    'index.lock',
    'HEAD.lock',
  ]) {
    const marker = join(root, '.git', state);
    writeFileSync(marker, head);
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
      }),
    ).rejects.toMatchObject({ status: 409 });
    unlinkSync(marker);
  }
  for (const dirState of ['rebase-apply', 'rebase-merge', 'sequencer']) {
    const marker = join(root, '.git', dirState);
    mkdirSync(marker);
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
      }),
    ).rejects.toMatchObject({ status: 409 });
    rmSync(marker, { recursive: true, force: true });
  }
  expect(git('branch', '--show-current')).toBe('main');

  // Dirty worktree: modified tracked, staged, untracked
  writeFileSync(join(root, 'tracked'), 'dirty');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
    }),
  ).rejects.toMatchObject({ status: 409 });
  git('add', 'tracked');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
    }),
  ).rejects.toMatchObject({ status: 409 });
  git('reset', '-q', '--hard', 'HEAD');
  writeFileSync(join(root, 'untracked'), 'dirty');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
    }),
  ).rejects.toMatchObject({ status: 409 });
  unlinkSync(join(root, 'untracked'));

  // Stale expectedHead / refsVersion
  const fresh = await guard();
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: {
        operation: 'switchBranch',
        name: 'topic',
        expectedHead: '0'.repeat(fresh.expectedHead.length),
        refsVersion: fresh.refsVersion,
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: {
        operation: 'switchBranch',
        name: 'topic',
        expectedHead: fresh.expectedHead,
        refsVersion: '0'.repeat(64),
      },
    }),
  ).rejects.toMatchObject({ status: 409 });

  // Symlink along reflog path for target branch
  if (process.platform !== 'win32') {
    const logPath = join(root, '.git/logs/refs/heads/topic');
    const savedLog = readFileSync(logPath);
    unlinkSync(logPath);
    symlinkSync(join(root, '.git/logs/HEAD'), logPath);
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
      }),
    ).rejects.toMatchObject({ status: 409 });
    unlinkSync(logPath);
    writeFileSync(logPath, savedLog);
  }

  git('checkout', '-q', '--detach', 'HEAD');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { operation: 'switchBranch', name: 'topic', ...(await guard()) },
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
});

it('rejects all colliding ignored shapes in prepare while permitting benign ignored trees', async () => {
  const makeTarget = (branch: string, setup: () => void) => {
    git('switch', '-qc', branch, 'main');
    setup();
    git('add', '-A');
    git('commit', '-qm', branch);
    git('switch', '-q', 'main');
  };

  makeTarget('dir-file', () => {
    mkdirSync(join(root, 'build'));
    writeFileSync(join(root, 'build/app.js'), 'from-target');
  });
  makeTarget('dir-other', () => {
    mkdirSync(join(root, 'build'));
    writeFileSync(join(root, 'build/other.js'), 'from-target');
  });
  makeTarget('file-at-foo', () => {
    writeFileSync(join(root, 'foo'), 'file-content');
  });
  makeTarget('dir-at-foo', () => {
    mkdirSync(join(root, 'foo'));
    writeFileSync(join(root, 'foo/bar'), 'nested');
  });

  // 1. Ignored dir with same file -> rejected in prepare
  writeFileSync(join(root, '.git/info/exclude'), 'build/\nfoo\nfoo/\n');
  mkdirSync(join(root, 'build'));
  writeFileSync(join(root, 'build/app.js'), 'local-ignored');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: {
        operation: 'switchBranch',
        name: 'dir-file',
        ...(await guard()),
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(join(root, 'build/app.js'), 'utf8')).toBe(
    'local-ignored',
  );

  // 2. Ignored dir with DIFFERENT file -> allowed in prepare & run
  await prepareAndSwitch('dir-other');
  expect(readFileSync(join(root, 'build/app.js'), 'utf8')).toBe(
    'local-ignored',
  );
  await prepareAndSwitch('main');
  rmSync(join(root, 'build'), { recursive: true, force: true });

  // 3. Ignored file colliding with target ancestor directory -> rejected
  writeFileSync(join(root, 'foo'), 'local-file');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: {
        operation: 'switchBranch',
        name: 'dir-at-foo',
        ...(await guard()),
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
  unlinkSync(join(root, 'foo'));

  // 4. Ignored symlink-to-dir colliding with target ancestor directory -> rejected
  if (process.platform !== 'win32') {
    const outside = mkdtempSync(join(home, 'outside-'));
    symlinkSync(outside, join(root, 'foo'));
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: {
          operation: 'switchBranch',
          name: 'dir-at-foo',
          ...(await guard()),
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
    unlinkSync(join(root, 'foo'));
  }

  // 5. Ignored directory containing a file colliding with target file -> rejected
  mkdirSync(join(root, 'foo'));
  writeFileSync(join(root, 'foo/secret'), 'keep');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: {
        operation: 'switchBranch',
        name: 'file-at-foo',
        ...(await guard()),
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
  unlinkSync(join(root, 'foo/secret'));

  // 6. Empty untracked directory replaced by target file -> allowed
  await prepareAndSwitch('file-at-foo');
  expect(readFileSync(join(root, 'foo'), 'utf8')).toBe('file-content');
  await prepareAndSwitch('main');
});

it('allows tracked dir-to-file and file-to-dir transitions unless ignored files remain inside', async () => {
  mkdirSync(join(root, 'swap'));
  writeFileSync(join(root, 'swap/old'), 'old');
  git('add', 'swap/old');
  git('commit', '-qm', 'tracked dir');

  git('switch', '-qc', 'as-file');
  git('rm', '-rq', 'swap');
  writeFileSync(join(root, 'swap'), 'now-file');
  git('add', 'swap');
  git('commit', '-qm', 'now file');
  git('switch', '-q', 'main');

  writeFileSync(join(root, '.git/info/exclude'), 'swap/keep\n');
  writeFileSync(join(root, 'swap/keep'), 'local');
  await expect(
    plan(ctx(), {
      phase: 'prepare',
      input: { operation: 'switchBranch', name: 'as-file', ...(await guard()) },
    }),
  ).rejects.toMatchObject({ status: 409 });
  unlinkSync(join(root, 'swap/keep'));

  await prepareAndSwitch('as-file');
  expect(readFileSync(join(root, 'swap'), 'utf8')).toBe('now-file');
  await prepareAndSwitch('main');
  expect(readFileSync(join(root, 'swap/old'), 'utf8')).toBe('old');
});

it('handles case-only renames and catches case collisions on case-insensitive platforms', async () => {
  writeFileSync(join(root, 'FOO.txt'), 'v1');
  git('add', 'FOO.txt');
  git('commit', '-qm', 'upper');
  git('switch', '-qc', 'lower');
  git('mv', 'FOO.txt', 'foo.txt');
  git('commit', '-qm', 'lower');
  git('switch', '-q', 'main');
  await prepareAndSwitch('lower');
  await prepareAndSwitch('main');

  if (process.platform === 'darwin' || process.platform === 'win32') {
    git('switch', '-qc', 'ign-target');
    writeFileSync(join(root, 'ignored.txt'), 'target');
    git('add', 'ignored.txt');
    git('commit', '-qm', 'ignored target');
    git('switch', '-q', 'main');
    writeFileSync(join(root, '.git/info/exclude'), 'Ignored.txt\n');
    writeFileSync(join(root, 'Ignored.txt'), 'local');
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: {
          operation: 'switchBranch',
          name: 'ign-target',
          ...(await guard()),
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
    unlinkSync(join(root, 'Ignored.txt'));

    const b1 = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root,
      input: 'first',
      encoding: 'utf8',
    }).trim();
    const b2 = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root,
      input: 'second',
      encoding: 'utf8',
    }).trim();
    const tree = execFileSync('git', ['mktree'], {
      cwd: root,
      input: `100644 blob ${b1}\tdup.txt\n100644 blob ${b2}\tDUP.txt\n`,
      encoding: 'utf8',
    }).trim();
    const collideCommit = git('commit-tree', tree, '-m', 'case collide');
    git('branch', 'case-collide', collideCommit);
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: {
          operation: 'switchBranch',
          name: 'case-collide',
          ...(await guard()),
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
  }
});

it('observes interrupted dirty worktrees in actual even with index.lock and keeps dirty createBranch consistent', async () => {
  git('switch', '-qc', 'topic');
  writeFileSync(join(root, 'added'), 'hello');
  git('add', 'added');
  git('commit', '-qm', 'topic');
  git('switch', '-q', 'main');

  const input: Input = {
    operation: 'switchBranch',
    name: 'topic',
    ...(await guard()),
  };
  const prepared = await plan(ctx(), { phase: 'prepare', input });
  if (prepared.operation !== 'prepare') throw new Error();
  await run(ctx(), input);

  // Simulate partial checkout residue plus stale index.lock
  unlinkSync(join(root, 'added'));
  writeFileSync(join(root, '.git/index.lock'), 'stale-lock');
  const interrupted = await plan(ctx(), { phase: 'actual', input });
  if (interrupted.operation !== 'actual') throw new Error();
  expect(interrupted.data.actual.head).toBe(prepared.data.intended.head);
  expect(interrupted.data.actual.index).toBe(prepared.data.intended.index);
  expect(interrupted.data.actual.files).not.toBe(emptyFiles);
  expect(interrupted.data.actual.files).not.toBe(prepared.data.intended.files);
  unlinkSync(join(root, '.git/index.lock'));

  // Dirty createBranch keeps before.files === intended.files === actual.files
  const createInput: Input = {
    operation: 'createBranch',
    name: 'from-dirty',
    ...(await guard()),
  };
  const dirtyCreate = await plan(ctx(), {
    phase: 'prepare',
    input: createInput,
  });
  if (dirtyCreate.operation !== 'prepare') throw new Error();
  expect(dirtyCreate.data.before.files).not.toBe(emptyFiles);
  expect(dirtyCreate.data.intended.files).toBe(dirtyCreate.data.before.files);
  await run(ctx(), createInput);
  expect(await plan(ctx(), { phase: 'actual', input: createInput })).toEqual({
    operation: 'actual',
    data: { v: 1, actual: dirtyCreate.data.intended },
  });
  writeFileSync(join(root, 'extra-untracked'), 'drift');
  const afterDrift = await plan(ctx(), {
    phase: 'actual',
    input: createInput,
  });
  if (afterDrift.operation !== 'actual') throw new Error();
  expect(afterDrift.data.actual.files).not.toBe(
    dirtyCreate.data.intended.files,
  );
});

it('rejects concurrent worktree dirtiness during switchBranch prepare', async () => {
  git('branch', 'topic');
  const input: Input = {
    operation: 'switchBranch',
    name: 'topic',
    ...(await guard()),
  };
  const processes = channel('child_process');
  let injected = false;
  function inject(message: unknown) {
    const { process: proc } = message as { process: ChildProcess };
    proc.once('exit', () => {
      if (proc.spawnargs.slice(-2).join(' ') !== 'rev-parse HEAD' || injected)
        return;
      writeFileSync(join(root, 'concurrent-untracked'), 'dirty');
      injected = true;
    });
  }
  processes.subscribe(inject);
  try {
    await expect(
      plan(ctx(), { phase: 'prepare', input }),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    processes.unsubscribe(inject);
  }
  expect(injected).toBe(true);
  expect(existsSync(join(root, 'concurrent-untracked'))).toBe(true);
  expect(git('branch', '--show-current')).toBe('main');
});

it('plans and switches inside a linked worktree', async () => {
  git('branch', 'wt-start');
  git('switch', '-qc', 'wt-target');
  writeFileSync(join(root, 'wt-file'), 'wt');
  git('add', 'wt-file');
  git('commit', '-qm', 'wt target');
  git('switch', '-q', 'main');

  const wt = join(home, 'linked-wt');
  git('worktree', 'add', '-q', wt, 'wt-start');
  await prepareAndSwitch('wt-target', wt);
  expect(readFileSync(join(wt, 'wt-file'), 'utf8')).toBe('wt');
  expect(git('branch', '--show-current')).toBe('main');
});

it('excludes private workspace directories from status and ignore probes', async () => {
  mkdirSync(join(root, '.qwen-managed-worktrees/wt'), { recursive: true });
  writeFileSync(join(root, '.qwen-managed-worktrees/wt/untracked.txt'), 'wt');
  // Ignored only by the exclude file, so the rule-change guard would see it if
  // the private prefix were not excluded from the ignored probe.
  writeFileSync(join(root, '.git/info/exclude'), '*.log\n');
  writeFileSync(join(root, '.qwen-managed-worktrees/wt/cache.log'), 'log');
  mkdirSync(join(root, '.qwen-child-workspaces/c'), { recursive: true });
  writeFileSync(join(root, '.qwen-child-workspaces/c/f'), 'child');
  writeFileSync(join(root, '.qwen-managed-storage.json'), '{}');

  git('switch', '-qc', 'topic');
  writeFileSync(join(root, 'topic.txt'), 'topic');
  writeFileSync(join(root, '.gitignore'), '*.log\n');
  git('add', 'topic.txt', '.gitignore');
  git('commit', '-qm', 'topic');
  git('switch', '-q', 'main');

  const switched = await prepareAndSwitch('topic');
  expect(switched.intended.files).toBe(emptyFiles);
  expect(readFileSync(join(root, '.qwen-child-workspaces/c/f'), 'utf8')).toBe(
    'child',
  );

  const created = await plan(ctx(), {
    phase: 'prepare',
    input: {
      operation: 'createBranch',
      name: 'from-private',
      ...(await guard()),
    },
  });
  if (created.operation !== 'prepare') throw new Error();
  expect(created.data.before.files).toBe(emptyFiles);
  expect(created.data.intended.files).toBe(emptyFiles);
});

it('refuses switches that rewrite ignore or attribute rules over ignored or normalized files', async () => {
  writeFileSync(join(root, '.gitignore'), 'foo\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'ignore rule');
  writeFileSync(join(root, 'foo'), 'ignored-local');

  git('switch', '-qc', 'drop-rule');
  writeFileSync(join(root, '.gitignore'), '');
  git('add', '.gitignore');
  git('commit', '-qm', 'drop rule');
  git('switch', '-q', 'main');

  const dropping: Input = {
    operation: 'switchBranch',
    name: 'drop-rule',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: dropping }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(ctx(), dropping)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
  expect(readFileSync(join(root, 'foo'), 'utf8')).toBe('ignored-local');

  writeFileSync(join(root, 'crlf.txt'), 'a\r\nb\r\n');
  git('add', 'crlf.txt');
  git('commit', '-qm', 'crlf');
  git('switch', '-qc', 'add-attributes');
  writeFileSync(join(root, '.gitattributes'), '*.txt text\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'attributes');
  git('switch', '-q', 'main');

  const attributing: Input = {
    operation: 'switchBranch',
    name: 'add-attributes',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: attributing }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(ctx(), attributing)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});

it('refuses target trees and indexes holding tracked symlinks', async () => {
  git('switch', '-qc', 'symlink-target');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `120000,${git('rev-parse', ':tracked')},tracked-link`,
  );
  git('commit', '-qm', 'symlink');
  git('switch', '-q', 'main');

  const input: Input = {
    operation: 'switchBranch',
    name: 'symlink-target',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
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
});

it('refuses target trees and indexes holding runtime-private path segments', async () => {
  git('switch', '-qc', 'private-target');
  mkdirSync(join(root, '.qwen-managed-worktrees/w'), { recursive: true });
  writeFileSync(join(root, '.qwen-managed-worktrees/w/sub'), 'sibling');
  writeFileSync(join(root, '.qwen-managed-notes.txt'), 'notes');
  mkdirSync(join(root, '.qwen-child-workspaces/c'), { recursive: true });
  writeFileSync(join(root, '.qwen-child-workspaces/c/f'), 'child');
  git('add', '-A');
  git('commit', '-qm', 'private paths');
  git('switch', '-q', 'main');

  const input: Input = {
    operation: 'switchBranch',
    name: 'private-target',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');

  if (process.platform !== 'win32') {
    git('switch', '-q', 'private-target');
    await expect(
      plan(ctx(), {
        phase: 'prepare',
        input: { operation: 'switchBranch', name: 'main', ...(await guard()) },
      }),
    ).rejects.toMatchObject({ status: 409 });
    git('switch', '-q', 'main');
  }
});

it('refuses branches whose ref points at an annotated tag object', async () => {
  git('tag', '-a', 'annotated', '-m', 'annotated tag', 'main');
  // update-ref refuses to point a branch at a non-commit, but a loose ref
  // written by hand is still readable and must be refused.
  writeFileSync(
    join(root, '.git/refs/heads/tag-tip'),
    `${git('rev-parse', 'annotated')}\n`,
  );
  const input: Input = {
    operation: 'switchBranch',
    name: 'tag-tip',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});

it('refuses target blobs that check out dirty under existing conversion rules', async () => {
  writeFileSync(join(root, '.gitattributes'), '*.txt text\n');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git('add', '.gitattributes', 'base.txt');
  git('commit', '-qm', 'attributes');
  git('switch', '-qc', 'crlf-target');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${rawBlob('a\r\nb\r\n')},crlf.txt`,
  );
  git('commit', '-qm', 'crlf blob');
  git('switch', '-q', 'main');

  const input: Input = {
    operation: 'switchBranch',
    name: 'crlf-target',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');

  git('switch', '-qc', 'lf-target');
  writeFileSync(join(root, 'lf.txt'), 'a\nb\n');
  git('add', 'lf.txt');
  git('commit', '-qm', 'lf blob');
  git('switch', '-q', 'main');
  await prepareAndSwitch('lf-target');
  expect(readFileSync(join(root, 'lf.txt'), 'utf8')).toBe('a\nb\n');
});

it('switches many text files under text=auto without a conversion false positive', async () => {
  writeFileSync(join(root, '.gitattributes'), '* text=auto eol=lf\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'attributes');
  git('switch', '-qc', 'many');
  for (let i = 0; i < 80; i++)
    writeFileSync(join(root, `f${i}.txt`), `value ${i}\n`);
  git('add', '-A');
  git('commit', '-qm', 'many');
  git('switch', '-q', 'main');

  await prepareAndSwitch('many');
  expect(readFileSync(join(root, 'f79.txt'), 'utf8')).toBe('value 79\n');
  expect(git('status', '--porcelain=v1')).toBe('');
});

it('folds ignore and attribute rule names when core.ignorecase is set', async () => {
  git('config', 'core.ignorecase', 'true');
  writeFileSync(join(root, '.git/info/exclude'), 'foo\n');
  writeFileSync(join(root, 'foo'), 'ignored-local');
  writeFileSync(join(root, '.GitIgnore'), 'placeholder\n');
  git('add', '.GitIgnore');
  git('commit', '-qm', 'upper rule file');

  git('switch', '-qc', 'drop-upper-ignore');
  git('rm', '-q', '.GitIgnore');
  git('commit', '-qm', 'drop upper ignore');
  git('switch', '-q', 'main');

  const dropping: Input = {
    operation: 'switchBranch',
    name: 'drop-upper-ignore',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: dropping }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(ctx(), dropping)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
  expect(readFileSync(join(root, 'foo'), 'utf8')).toBe('ignored-local');

  git('switch', '-qc', 'add-upper-attributes');
  writeFileSync(join(root, '.GitAttributes'), '*.txt text\n');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${rawBlob('a\r\nb\r\n')},crlf.txt`,
  );
  git('add', '.GitAttributes');
  git('commit', '-qm', 'upper attributes');
  git('switch', '-q', 'main');

  const attributing: Input = {
    operation: 'switchBranch',
    name: 'add-upper-attributes',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: attributing }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(ctx(), attributing)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});

it('refuses legacy crlf and ident blobs that check out dirty', async () => {
  writeFileSync(join(root, '.gitattributes'), '*.txt crlf\n*.h ident\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'legacy attributes');

  git('switch', '-qc', 'legacy-target');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${rawBlob('a\r\nb\r\n')},legacy.txt`,
  );
  // A pre-expanded Id is rewritten by the checkout filter, so the blob can
  // never round-trip back to the same object.
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${rawBlob('$Id: 0123456789abcdef $')},version.h`,
  );
  git('commit', '-qm', 'converted blobs');
  git('switch', '-q', 'main');

  const input: Input = {
    operation: 'switchBranch',
    name: 'legacy-target',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});

it('folds rule-name alias spellings when the volume may normalise them', async () => {
  // `yes` is a valid boolean spelling Git honours; the engine must too.
  git('config', 'core.ignorecase', 'yes');
  git('switch', '-qc', 'dot-attributes');
  writeFileSync(join(root, '.gitattributes.'), '*.txt text\n');
  git('add', '.gitattributes.');
  git('commit', '-qm', 'dot attributes');
  git('switch', '-q', 'main');

  const input: Input = {
    operation: 'switchBranch',
    name: 'dot-attributes',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});

it('screens blobs under a bare eol attribute that implies text', async () => {
  writeFileSync(join(root, '.gitattributes'), '*.sh eol=lf\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'eol only');

  git('switch', '-qc', 'eol-crlf');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${rawBlob('#!/bin/sh\r\necho hi\r\n')},deploy.sh`,
  );
  git('commit', '-qm', 'crlf shell');
  git('switch', '-q', 'main');

  const crlf: Input = {
    operation: 'switchBranch',
    name: 'eol-crlf',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: crlf }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(ctx(), crlf)).rejects.toMatchObject({ status: 409 });

  // An explicit eol normalises even a blob Git would otherwise call binary.
  git('switch', '-qc', 'eol-nul');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${rawBlob('\0#!/bin/sh\r\necho hi\r\n')},nul.sh`,
  );
  git('commit', '-qm', 'nul shell');
  git('switch', '-q', 'main');
  const nul: Input = {
    operation: 'switchBranch',
    name: 'eol-nul',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: nul }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(ctx(), nul)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');

  git('switch', '-qc', 'eol-lf');
  writeFileSync(join(root, 'deploy.sh'), '#!/bin/sh\necho hi\n');
  git('add', 'deploy.sh');
  git('commit', '-qm', 'lf shell');
  git('switch', '-q', 'main');
  await prepareAndSwitch('eol-lf');
  expect(readFileSync(join(root, 'deploy.sh'), 'utf8')).toBe(
    '#!/bin/sh\necho hi\n',
  );
});

it('treats alias spellings of runtime names as private path segments', () => {
  for (const name of [
    '.git',
    '.GIT',
    '.git.',
    '.git ',
    '.git:stream',
    '.qwen-child-workspaces',
    '.qwen-child-workspaces.',
    '.qwen-managed-worktrees',
    '.qwen-managed-notes.txt',
  ])
    expect(isPrivatePathSegment(name)).toBe(true);
  // 8.3 short names are a Windows filesystem spelling only.
  for (const name of ['GIT~1', 'git~7'])
    expect(isPrivatePathSegment(name)).toBe(false);
  for (const name of ['GIT~1', 'git~7'])
    expect(isPrivatePathSegment(name, 'win32')).toBe(true);
  for (const name of [
    '.gitattributes',
    '.gitignore',
    'notes.txt',
    '.qwen-managed',
  ])
    expect(isPrivatePathSegment(name)).toBe(false);
  for (const name of ['.gitattributes.', '.gitignore ', 'notes.txt'])
    expect(isPrivatePathSegment(name, 'win32')).toBe(false);
});

it('refuses core.ignorestat where status evidence would go blind', async () => {
  git('branch', 'topic');
  git('config', 'core.ignorestat', 'true');
  const input: Input = {
    operation: 'switchBranch',
    name: 'topic',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});

it('does not count binary blobs against the conversion budget', async () => {
  writeFileSync(join(root, '.gitattributes'), '* text=auto eol=lf\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'attributes');
  git('switch', '-qc', 'binaries');
  for (let i = 0; i < 70; i++)
    writeFileSync(join(root, `b${i}.bin`), Buffer.from(`\0\r\n${i}\r\n`));
  git('add', '-A');
  git('commit', '-qm', 'binaries');
  git('switch', '-q', 'main');

  await prepareAndSwitch('binaries');
  expect(readFileSync(join(root, 'b69.bin')).length).toBeGreaterThan(0);
  expect(git('status', '--porcelain=v1')).toBe('');
});

it('honours every boolean spelling of core.autocrlf', async () => {
  // `yes` must be read as true, or a CRLF blob without attributes slips past
  // the screen and the checkout lands dirty.
  git('config', 'core.autocrlf', 'yes');
  git('switch', '-qc', 'autocrlf-yes');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${rawBlob('a\r\nb\r\n')},plain.txt`,
  );
  git('commit', '-qm', 'crlf blob');
  git('switch', '-q', 'main');

  const input: Input = {
    operation: 'switchBranch',
    name: 'autocrlf-yes',
    ...(await guard()),
  };
  await expect(plan(ctx(), { phase: 'prepare', input })).rejects.toMatchObject({
    status: 409,
  });
  await expect(run(ctx(), input)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});

it('bounds target depth to the Java WorkspaceGitAccess.checkTree limit', async () => {
  // 126 directories + one file = 127 segments stays inside the Java limit.
  git('switch', '-qc', 'depth-127');
  const shallow = `${'a/'.repeat(126)}f.txt`;
  mkdirSync(join(root, 'a/'.repeat(126)), { recursive: true });
  writeFileSync(join(root, shallow), 'ok\n');
  git('add', '-A');
  git('commit', '-qm', 'depth 127');
  git('switch', '-q', 'main');

  const allowed = await prepareAndSwitch('depth-127');
  expect(allowed.intended.files).toBe(emptyFiles);
  expect(readFileSync(join(root, shallow), 'utf8')).toBe('ok\n');
  await prepareAndSwitch('main');

  // 127 directories + one file = 128 segments, refused before any write.
  git('switch', '-qc', 'depth-128');
  git(
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${rawBlob('deep\n')},${'a/'.repeat(127)}f.txt`,
  );
  git('commit', '-qm', 'depth 128');
  git('switch', '-q', 'main');

  const deep: Input = {
    operation: 'switchBranch',
    name: 'depth-128',
    ...(await guard()),
  };
  await expect(
    plan(ctx(), { phase: 'prepare', input: deep }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(run(ctx(), deep)).rejects.toMatchObject({ status: 409 });
  expect(git('branch', '--show-current')).toBe('main');
});
