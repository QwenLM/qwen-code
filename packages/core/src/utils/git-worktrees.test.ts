/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dryRunGitWorktreePrune,
  realpathOnDiskOrSelf,
  realpathOnDiskOrSelfAsync,
  realpathOrSelf,
  realpathOrSelfAsync,
  listGitWorktrees,
  parseGitWorktreeList,
  pruneGitWorktrees,
  removeGitWorktree,
  worktreeAdminHoldsModules,
  worktreeHoldsSubmodules,
} from './git-worktrees.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

const tmpRoots: string[] = [];

// git with the host's own configuration out of the way, so that nothing here
// passes because of something the author's machine happens to have set.
const hostless = () => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: hostless() });
}

/** Feeds `input` to `git update-index --index-info` in `cwd`. */
function indexInfo(
  cwd: string,
  input: string | Buffer,
  options: { encoding?: BufferEncoding; maxBuffer?: number } = {},
): void {
  execFileSync('git', ['update-index', '--index-info'], {
    cwd,
    input,
    ...options,
    env: hostless(),
  });
}

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

function makeRepo(): string {
  const dir = path.join(tmpDir('qwen-gitworktrees-'), 'repo');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  // Neutralize an inherited global core.hooksPath (hook managers installed
  // machine-wide), which would otherwise run somebody else's hooks here.
  git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Adds linked worktree `name` beside `repo` on a new branch; its path. */
function addWorktree(repo: string, name = 'wt', branch = 'side'): string {
  const wt = path.join(path.dirname(repo), name);
  git(repo, 'worktree', 'add', '-q', wt, '-b', branch);
  return wt;
}

function repoAndWorktree(): { repo: string; wt: string } {
  const repo = makeRepo();
  return { repo, wt: addWorktree(repo) };
}

const FILE_OK = ['-c', 'protocol.file.allow=always'];

/** A repository with another fresh repository committed as submodule `sub`. */
function repoWithSubmodule(): string {
  const outer = makeRepo();
  const inner = makeRepo();
  git(outer, ...FILE_OK, 'submodule', 'add', '-q', inner, 'sub');
  git(outer, 'commit', '-q', '-m', 'add submodule');
  return outer;
}

const initSubmodules = (wt: string) =>
  git(wt, ...FILE_OK, 'submodule', 'update', '--init', '-q');

/** Add a gitlink to the index without checking anything out. */
function gitlink(repo: string, at: string, sha: string): void {
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${sha},${at}`);
}

const adminDir = (repo: string, ...rest: string[]) =>
  path.join(repo, '.git', 'worktrees', ...rest);

const mkdirp = (...parts: string[]) =>
  fs.mkdirSync(path.join(...parts), { recursive: true });

/** A `.git` directory at `dot` holding a HEAD on `branch`. */
function fakeGitDir(dot: string, branch = 'main'): void {
  mkdirp(dot);
  fs.writeFileSync(path.join(dot, 'HEAD'), `ref: refs/heads/${branch}\n`);
}

/** Writes a back-pointer naming `wt`'s `.git` into `file`. */
function pointAt(file: string, wt: string): void {
  fs.writeFileSync(file, `${path.join(wt, '.git')}\n`);
}

/** Makes admin `entry`'s gitdir a link to a pointer naming `wt`. */
function linkPointer(repo: string, entry: string, wt: string): void {
  const elsewhere = path.join(path.dirname(repo), 'pointer');
  pointAt(elsewhere, wt);
  fs.rmSync(path.join(entry, 'gitdir'), { force: true });
  fs.symlinkSync(elsewhere, path.join(entry, 'gitdir'));
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('parseGitWorktreeList', () => {
  it('reads main, branch, detached, locked, prunable, and bare entries', () => {
    const raw = [
      'worktree /repo\0HEAD aaa\0branch refs/heads/main\0\0',
      'worktree /wt/feat\0HEAD bbb\0branch refs/heads/feat\0locked busy now\0\0',
      'worktree /wt/detached\0HEAD ccc\0detached\0prunable gitdir file points to non-existent location\0\0',
      'worktree /wt/bare\0bare\0locked\0\0',
    ].join('');
    const entry = (p: string, head: string, branch: string | null, o = {}) => ({
      path: p,
      head,
      branch,
      detached: false,
      bare: false,
      isMain: false,
      ...o,
    });
    expect(parseGitWorktreeList(raw)).toEqual([
      entry('/repo', 'aaa', 'main', { isMain: true }),
      entry('/wt/feat', 'bbb', 'feat', { locked: 'busy now' }),
      entry('/wt/detached', 'ccc', null, {
        detached: true,
        prunable: 'gitdir file points to non-existent location',
      }),
      entry('/wt/bare', '', null, { bare: true, locked: '' }),
    ]);
  });

  it('returns nothing for empty output', () => {
    expect(parseGitWorktreeList('')).toEqual([]);
  });
});

describe('listGitWorktrees', () => {
  it('lists the main worktree first, then linked ones with their state', async () => {
    const repo = makeRepo();
    // Linked worktrees list in directory order, so name them to sort.
    const linked = addWorktree(repo, 'a-linked', 'feat');
    const detached = path.join(path.dirname(repo), 'b-detached');
    git(repo, 'worktree', 'add', '-q', '--detach', detached);
    git(repo, 'worktree', 'lock', linked, '--reason', 'in use');

    const entries = await listGitWorktrees(linked);
    expect(entries.map((e) => [e.isMain, e.branch, e.detached])).toEqual([
      [true, 'main', false],
      [false, 'feat', false],
      [false, null, true],
    ]);
    expect(fs.realpathSync(entries[0].path)).toBe(fs.realpathSync(repo));
    expect(entries[1].locked).toBe('in use');
    expect(entries[1].head).toMatch(/^[0-9a-f]{40}$/);
    expect(entries[2].prunable).toBeUndefined();
  });

  it('rejects outside a repository', async () => {
    await expect(listGitWorktrees(tmpDir('qwen-norepo-'))).rejects.toThrow();
  });
});

describe('removeGitWorktree', () => {
  it('removes a clean worktree and refuses a dirty one without force', async () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'linked', 'feat');
    fs.writeFileSync(path.join(linked, 'dirty.txt'), 'x\n');

    await expect(removeGitWorktree(repo, linked)).rejects.toThrow();
    expect(fs.existsSync(linked)).toBe(true);

    await removeGitWorktree(repo, linked, { force: true });
    expect(fs.existsSync(linked)).toBe(false);
    expect((await listGitWorktrees(repo)).map((e) => e.branch)).toEqual([
      'main',
    ]);
    // The branch survives; only the checkout is gone.
    expect(git(repo, 'branch', '--list', 'feat').trim()).toBe('feat');
  });

  it('force-removes a locked worktree', async () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'locked', 'feat');
    git(repo, 'worktree', 'lock', linked);

    await expect(removeGitWorktree(repo, linked)).rejects.toThrow();
    await removeGitWorktree(repo, linked, { force: true });
    expect(fs.existsSync(linked)).toBe(false);
  });

  it('drops one stale registration without touching the others', async () => {
    const repo = makeRepo();
    const first = addWorktree(repo, 'gone-a', 'feat-a');
    const second = addWorktree(repo, 'gone-b', 'feat-b');
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });

    const before = await listGitWorktrees(repo);
    expect(before).toHaveLength(3);
    expect(before.slice(1).every((entry) => entry.prunable)).toBe(true);

    // No force: a directory that is already gone holds nothing to lose, so
    // git drops the registration on its own. Repository-wide prune would
    // have taken `gone-b` with it.
    await removeGitWorktree(repo, first);
    const after = await listGitWorktrees(repo);
    expect(after.map((entry) => entry.path.endsWith('gone-b'))).toEqual([
      false,
      true,
    ]);
    expect(git(repo, 'branch', '--list', 'feat-a').trim()).toBe('feat-a');
  });

  it('rejects a registration whose directory outlived its gitfile', async () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'orphan', 'feat');
    fs.writeFileSync(path.join(linked, 'kept.txt'), 'x\n');
    fs.rmSync(path.join(linked, '.git'));

    // git marks it prunable, but validates `<path>/.git` because the
    // directory is still there — at every force level.
    expect((await listGitWorktrees(repo))[1].prunable).toBeTruthy();
    await expect(removeGitWorktree(repo, linked)).rejects.toThrow();
    await expect(
      removeGitWorktree(repo, linked, { force: true }),
    ).rejects.toThrow();
  });
});

describe('pruneGitWorktrees', () => {
  it('clears what remove cannot, and keeps the files on disk', async () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'orphan', 'feat');
    fs.writeFileSync(path.join(linked, 'kept.txt'), 'x\n');
    fs.rmSync(path.join(linked, '.git'));

    await pruneGitWorktrees(repo);

    expect(await listGitWorktrees(repo)).toHaveLength(1);
    expect(fs.existsSync(path.join(linked, 'kept.txt'))).toBe(true);
  });

  it('leaves a locked worktree alone, and never marks one prunable', async () => {
    const repo = makeRepo();
    const locked = addWorktree(repo, 'locked', 'feat');
    git(repo, 'worktree', 'lock', locked, '--reason', 'busy');
    fs.rmSync(locked, { recursive: true, force: true });

    // A locked worktree is never marked prunable, even with its directory
    // gone, so `prunable` implies prune will clear it.
    const before = (await listGitWorktrees(repo))[1];
    expect(before.locked).toBe('busy');
    expect(before.prunable).toBeUndefined();

    await pruneGitWorktrees(repo);
    expect(await listGitWorktrees(repo)).toHaveLength(2);
  });
});

describe('worktreeHoldsSubmodules', () => {
  it('ignores a submodule nobody checked out', async () => {
    const wt = addWorktree(repoWithSubmodule());

    // `git worktree add` does not initialise submodules, so nothing under
    // the new checkout has a repository of its own yet, and warning that one
    // would be deleted would be a warning about a loss that cannot happen.
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');

    initSubmodules(wt);
    expect(await worktreeHoldsSubmodules(wt)).toBe('present');
  }, 30_000);
});

describe('worktreeHoldsSubmodules, on what a gitlink path holds', () => {
  it('does not call an empty or junk .git a repository', async () => {
    const wt = addWorktree(repoWithSubmodule());
    const dot = path.join(wt, 'sub', '.git');

    // git refuses these shapes too, but with a far more exact sentence than
    // "a nested repository would be deleted" — so do not say that first.
    fs.mkdirSync(dot, { recursive: true });
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');
    fs.writeFileSync(path.join(dot, 'not-a-head'), 'x\n');
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');
    fs.rmSync(dot, { recursive: true });
    fs.writeFileSync(dot, 'nonsense\n');
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');

    fs.rmSync(dot);
    fakeGitDir(dot);
    expect(await worktreeHoldsSubmodules(wt)).toBe('present');
  }, 30_000);
});

describe('worktreeHoldsSubmodules, on an index it cannot hold', () => {
  it('reads a monorepo-sized index without giving up on it', async () => {
    const { repo, wt } = repoAndWorktree();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const blob = git(repo, 'rev-parse', 'HEAD:a.txt').trim();

    // Sorted last, so the whole index has to stream past before the answer.
    gitlink(wt, 'zz-sub', head);
    fakeGitDir(path.join(wt, 'zz-sub', '.git'));

    // Entries only, no files: enough of them that a buffered read of
    // `ls-files --stage` would fail, which on this gate would read as
    // "nothing here to lose" and let the next click delete the repository.
    const rows: string[] = [];
    for (let i = 0; i < 160_000; i += 1) {
      rows.push(`100644 ${blob} 0\tfiller/${String(i).padStart(9, '0')}.txt`);
    }
    indexInfo(wt, `${rows.join('\n')}\n`, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const listed = execFileSync('git', ['ls-files', '--stage', '-z'], {
      cwd: wt,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    expect(listed.length).toBeGreaterThan(10 * 1024 * 1024);

    expect(await worktreeHoldsSubmodules(wt)).toBe('present');
  }, 60_000);

  it('says what it saw even after something it could not look at', async () => {
    const { repo, wt } = repoAndWorktree();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    // Sorted first: a gitlink whose path is not UTF-8, so it cannot be
    // looked at. Sorted after it: one that plainly holds a repository.
    const rows = `160000 ${head} 0\ta\xff\n160000 ${head} 0\tz\n`;
    indexInfo(wt, Buffer.from(rows, 'latin1'));
    fakeGitDir(path.join(wt, 'z', '.git'), 'x');

    // One seen outweighs one unseen: the user is told there is a repository.
    expect(await worktreeHoldsSubmodules(wt)).toBe('present');
  }, 20_000);

  it('says it cannot tell when a gitlink path is not UTF-8', async () => {
    const { repo, wt } = repoAndWorktree();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    // git keeps a path as the bytes it is. Read as UTF-8 this one names a
    // different directory, so whatever is at the real one cannot be looked
    // at — which is not the same as having looked and found nothing.
    indexInfo(wt, Buffer.from(`160000 ${head} 0\tsub\xff\n`, 'latin1'));

    expect(await worktreeHoldsSubmodules(wt)).toBe('unknown');
  }, 20_000);

  // Windows has no FIFOs on disk; Git Bash's `mkfifo` makes an ordinary file
  // there, so this would pass without testing anything.
  it.skipIf(process.platform === 'win32')(
    'will not wait on a gitlink whose .git never answers',
    async () => {
      const { repo, wt } = repoAndWorktree();
      gitlink(wt, 'sub', git(repo, 'rev-parse', 'HEAD').trim());
      mkdirp(wt, 'sub');
      // A FIFO blocks a reader until somebody writes, and nobody will. This
      // runs on the daemon's own thread, so waiting is every workspace and
      // every session waiting with it.
      execFileSync('mkfifo', [path.join(wt, 'sub', '.git')]);

      expect(await worktreeHoldsSubmodules(wt)).toBe('absent');
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'stops the git index stream early on the first initialized submodule even if git fails later',
    async () => {
      const root = tmpDir('qwen-wt-early-stop-');
      const subDir = path.join(root, 'sub');
      fs.mkdirSync(path.join(subDir, '.git'), { recursive: true });
      fs.writeFileSync(
        path.join(subDir, '.git', 'HEAD'),
        'ref: refs/heads/main\n',
      );
      const binDir = path.join(root, 'bin');
      fs.mkdirSync(binDir);
      const fakeGit = path.join(binDir, 'git');
      fs.writeFileSync(
        fakeGit,
        `#!/bin/sh
printf '160000 0000000000000000000000000000000000000000 0\\tsub\\0'
sleep 0.6
exit 128
`,
        { mode: 0o755 },
      );

      const t0 = Date.now();
      const result = await worktreeHoldsSubmodules(root, {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
      });
      expect(result).toBe('present');
      // Must have aborted git well before the 600ms sleep + exit 128 tail.
      expect(Date.now() - t0).toBeLessThan(500);
    },
    20_000,
  );
});

describe('worktreeAdminHoldsModules', () => {
  it('sees the repository the admin side keeps, initialised or not', async () => {
    const outer = repoWithSubmodule();
    const wt = addWorktree(outer);
    const plain = addWorktree(outer, 'plain', 'other');

    // Registered, but nothing has built a repository under it yet.
    expect(await worktreeAdminHoldsModules(outer, wt)).toBe('absent');

    initSubmodules(wt);
    expect(await worktreeAdminHoldsModules(outer, wt)).toBe('present');
    // Answered about the worktree it was asked about: every admin entry of
    // this repository is in the same directory, and the one next door now
    // has a `modules` of its own to be confused with.
    expect(await worktreeAdminHoldsModules(outer, plain)).toBe('absent');

    // `git submodule status` marks a deinitialised submodule with `-` and
    // says nothing more about it, but the repository it built is still under
    // the admin directory — and still goes with the worktree. This is the
    // whole reason the admin side is asked as well as the checkout.
    git(wt, 'submodule', 'deinit', '-f', 'sub');
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');
    expect(await worktreeAdminHoldsModules(outer, wt)).toBe('present');
  }, 30_000);

  it('does not call a plain file a repository, and answers when it cannot look', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo, 'wt');

    fs.writeFileSync(path.join(admin, 'modules'), 'not a repository\n');
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');
    fs.rmSync(path.join(admin, 'modules'));

    // git refuses a removal on this directory merely existing, but an empty
    // one holds nothing to lose, and a confident sentence about a repository
    // that is not there is worse than git's own.
    fs.mkdirSync(path.join(admin, 'modules'));
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');

    mkdirp(admin, 'modules', 'sub');
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('present');
  }, 20_000);

  it('answers about this worktree, not the entry its gitfile happens to name', async () => {
    const repo = makeRepo();
    const alpha = addWorktree(repo, 'alpha', 'a');
    const beta = addWorktree(repo, 'beta', 'b');

    // Renamed by hand rather than with `git worktree move`, which is an
    // ordinary mistake: beta's gitfile now names alpha's admin entry, while
    // the back-pointers still say which directory each entry was built for.
    fs.rmSync(beta, { recursive: true, force: true });
    fs.renameSync(alpha, beta);

    // Neither direction may be answered from the entry the gitfile names.
    mkdirp(adminDir(repo, 'alpha'), 'modules', 'sub');
    expect(await worktreeAdminHoldsModules(repo, beta)).toBe('absent');

    fs.rmSync(adminDir(repo, 'alpha', 'modules'), { recursive: true });
    mkdirp(adminDir(repo, 'beta'), 'modules', 'sub');
    // beta's own entry still points at beta, so this one is attributed.
    pointAt(adminDir(repo, 'beta', 'gitdir'), beta);
    expect(await worktreeAdminHoldsModules(repo, beta)).toBe('present');
  }, 20_000);

  // The fixture needs permission bits to bind: Windows ignores a
  // directory's mode bits, and root with its DAC capabilities bypasses them.
  it.skipIf(!arePermissionBitsEnforced())(
    'never lets "cannot look" pass for "nothing is there"',
    async () => {
      const { repo, wt } = repoAndWorktree();
      const modules = adminDir(repo, 'wt', 'modules');
      mkdirp(modules, 'sub');

      fs.chmodSync(modules, 0o000);
      try {
        // git refuses the removal over this directory whether or not anyone
        // can list it, and the one thing that must not happen is a second
        // click that deletes it with nothing said — so the answer is that it
        // could not be told, which a caller cannot mistake for "nothing".
        expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
      } finally {
        fs.chmodSync(modules, 0o755);
      }
    },
    20_000,
  );

  // A relative link loop needs the symlink privilege on Windows. Measured on
  // windows-2022.
  it.skipIf(process.platform === 'win32')(
    'never lets a link loop pass for "nothing is there"',
    async () => {
      const { repo, wt } = repoAndWorktree();
      const modules = adminDir(repo, 'wt', 'modules');

      // A loop is not "nothing is there".
      fs.symlinkSync('modules', modules);
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
    },
    20_000,
  );

  it('answers for any admin entry that points here, not just the first', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo);
    // A stale duplicate sorting first, claiming the same worktree and
    // holding nothing: answering from it would miss the one behind it.
    mkdirp(admin, 'a-ghost');
    pointAt(path.join(admin, 'a-ghost', 'gitdir'), wt);
    mkdirp(admin, 'wt', 'modules', 'sub');
    fs.rmSync(path.join(wt, '.git'));

    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('present');
  }, 20_000);

  it('stays unsure when a second entry names the same worktree', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo);
    // The worktree's own entry: a pointer this will not read, and a
    // repository inside it.
    linkPointer(repo, path.join(admin, 'wt'), wt);
    mkdirp(admin, 'wt', 'modules', 'sub');
    // A second entry naming the same path, readable and empty.
    fs.mkdirSync(path.join(admin, 'copy'));
    pointAt(path.join(admin, 'copy', 'gitdir'), wt);
    // No checkout left to say which entry is its own: git picks by
    // directory order, and the unreadable one may be the pick.
    fs.rmSync(wt, { recursive: true, force: true });

    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
  }, 20_000);

  describe('reading the worktree’s own gitfile to settle a doubt', () => {
    // A doubt to settle: entry `u` names this worktree through a pointer
    // this will not read, and holds a repository. The worktree's own entry
    // is readable and empty. Only the gitfile says which one git uses.
    const setUp = () => {
      const { repo, wt } = repoAndWorktree();
      const admin = adminDir(repo);
      mkdirp(admin, 'u', 'modules', 'sub');
      linkPointer(repo, path.join(admin, 'u'), wt);
      const gitfile = fs.readFileSync(path.join(wt, '.git'), 'utf8');
      return { repo, wt, admin, gitfile };
    };

    it('settles it when the gitfile names the entry that was read', async () => {
      const { repo, wt } = setUp();
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');
    });

    it('resolves a relative gitfile against the real worktree directory', async () => {
      const { repo, wt, admin } = setUp();
      // Written as git writes it under `worktree.useRelativePaths`, and
      // reached through a link at a different depth: resolving against the
      // spelling rather than the directory would name somewhere else.
      fs.writeFileSync(
        path.join(wt, '.git'),
        `gitdir: ${path.relative(wt, path.join(admin, 'wt'))}\n`,
      );
      const alias = path.join(path.dirname(repo), 'deeper', 'alias');
      fs.mkdirSync(path.dirname(alias));
      fs.symlinkSync(wt, alias);
      expect(await worktreeAdminHoldsModules(repo, alias)).toBe('absent');
    });

    it('keeps it when the gitfile is a link, however right its content', async () => {
      const { repo, wt, gitfile } = setUp();
      const copy = path.join(path.dirname(repo), 'gitfile-copy');
      fs.writeFileSync(copy, gitfile);
      fs.rmSync(path.join(wt, '.git'));
      fs.symlinkSync(copy, path.join(wt, '.git'));
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
    });

    it('keeps it when the gitfile runs past the bound, however it begins', async () => {
      const { repo, wt, gitfile } = setUp();
      fs.writeFileSync(path.join(wt, '.git'), gitfile + ' '.repeat(9000));
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
    });

    // Windows has no FIFOs on disk; Git Bash's `mkfifo` makes a plain file.
    it.skipIf(process.platform === 'win32')(
      'keeps it, without waiting, when the gitfile is a FIFO',
      async () => {
        const { repo, wt } = setUp();
        fs.rmSync(path.join(wt, '.git'));
        execFileSync('mkfifo', [path.join(wt, '.git')]);
        expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
      },
      20_000,
    );

    // POSIX fixture: Windows ignores a directory's mode bits.
    it.skipIf(process.platform === 'win32')(
      'keeps it when the unreadable entry cannot even be looked into',
      async () => {
        const { repo, wt, admin } = setUp();
        // Its gitfile gone, the worktree cannot settle anything; and the
        // entry that might be its own will not show what it holds.
        fs.rmSync(path.join(wt, '.git'));
        fs.chmodSync(path.join(admin, 'u'), 0o000);
        try {
          expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
        } finally {
          fs.chmodSync(path.join(admin, 'u'), 0o755);
        }
      },
      20_000,
    );
  });

  it('only doubts where an unreadable entry might hold a repository', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo, 'wt');
    linkPointer(repo, admin, wt);
    fs.rmSync(path.join(wt, '.git'));

    // Unattributable, but holding nothing: there is nothing to be unsure of.
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');
    // Holding something: now it may be this worktree's repository.
    mkdirp(admin, 'modules', 'sub');
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
  }, 20_000);

  it('answers present when any entry naming this worktree holds one', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo);
    // Two readable entries for one path, sorted so the one holding the
    // repository comes first and an empty one after it.
    mkdirp(admin, 'a-first', 'modules', 'sub');
    pointAt(path.join(admin, 'a-first', 'gitdir'), wt);
    fs.mkdirSync(path.join(admin, 'z-last'));
    pointAt(path.join(admin, 'z-last', 'gitdir'), wt);

    // A later empty match does not take back what an earlier one found.
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('present');
  }, 20_000);

  it('is not made unsure by an entry that belongs to somebody else', async () => {
    const repo = makeRepo();
    const a = addWorktree(repo, 'a', 'a');
    const b = addWorktree(repo, 'b', 'b');
    // b's pointer is a link this will not read, and b holds a repository.
    linkPointer(repo, adminDir(repo, 'b'), b);
    mkdirp(adminDir(repo, 'b'), 'modules', 'x');

    // a's own entry is found and readable, so b's is b's: a clean worktree
    // is not refused over a doubt about a different one.
    expect(await worktreeAdminHoldsModules(repo, a)).toBe('absent');
    // And b itself, whose own entry is the unreadable one, stays in doubt.
    expect(await worktreeAdminHoldsModules(repo, b)).toBe('unknown');
  }, 20_000);

  // The fixtures need permission bits to bind: Windows ignores a directory's
  // mode bits, and root with its DAC capabilities bypasses them.
  it.skipIf(!arePermissionBitsEnforced())(
    'says it cannot tell wherever it could not look',
    async () => {
      const { repo, wt } = repoAndWorktree();
      const admin = adminDir(repo);

      // The admin directory itself cannot be listed.
      fs.chmodSync(admin, 0o000);
      try {
        expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
      } finally {
        fs.chmodSync(admin, 0o755);
      }

      // A gitlink whose `.git` directory cannot be looked into for HEAD.
      gitlink(wt, 'sub', git(repo, 'rev-parse', 'HEAD').trim());
      const dot = path.join(wt, 'sub', '.git');
      fakeGitDir(dot);
      fs.chmodSync(dot, 0o000);
      try {
        expect(await worktreeHoldsSubmodules(wt)).toBe('unknown');
      } finally {
        fs.chmodSync(dot, 0o755);
      }
    },
    20_000,
  );

  // Windows needs a privilege to make a link. Measured on windows-2022.
  it.skipIf(process.platform === 'win32')(
    'says it cannot tell from a `.git` it will not read',
    async () => {
      const { repo, wt } = repoAndWorktree();
      gitlink(wt, 'sub', git(repo, 'rev-parse', 'HEAD').trim());
      mkdirp(wt, 'sub');
      const dot = path.join(wt, 'sub', '.git');

      // A `.git` file that is a link, which this will not open.
      const target = path.join(path.dirname(repo), 'gitfile');
      fs.writeFileSync(target, 'gitdir: /somewhere\n');
      fs.symlinkSync(target, dot);
      expect(await worktreeHoldsSubmodules(wt)).toBe('unknown');

      // A `.git` file far longer than any pointer git writes.
      fs.rmSync(dot);
      fs.writeFileSync(dot, `gitdir: /x${' '.repeat(9000)}\n`);
      expect(await worktreeHoldsSubmodules(wt)).toBe('unknown');
    },
    20_000,
  );

  // Windows has no FIFOs on disk; Git Bash's `mkfifo` makes an ordinary file
  // there (measured on windows-2022), so this fixture means nothing on it.
  it.skipIf(process.platform === 'win32')(
    'does not wait on a back-pointer that never ends',
    async () => {
      const { repo, wt } = repoAndWorktree();
      const admin = adminDir(repo, 'wt');
      mkdirp(admin, 'modules', 'sub');
      fs.rmSync(path.join(wt, '.git'));
      // Nor wait on one that never ends: a FIFO blocks a reader until somebody
      // writes, and this is a removal request's own thread. Not waiting is not
      // the same as having looked, so this too is an answer of "cannot tell".
      fs.rmSync(path.join(admin, 'gitdir'));
      execFileSync('mkfifo', [path.join(admin, 'gitdir')]);
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
    },
    20_000,
  );

  it('falls back to the back-pointer, and will not follow a link to one', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo, 'wt');
    mkdirp(admin, 'modules', 'sub');

    // With no gitfile there is nothing in the worktree to name its own admin
    // entry, so the back-pointers are read instead — which is the shape this
    // exists for, since git deletes that admin directory without a word once
    // the checkout is gone.
    fs.rmSync(path.join(wt, '.git'));
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('present');

    // And read without following a symlink: what a link points at is chosen
    // by whatever wrote it, and the same reader authorises a prune. But git
    // does follow it, so this entry may be the very one git listed the
    // worktree through — and it holds a repository. An entry that cannot be
    // attributed and holds one is one that cannot be ruled out.
    linkPointer(repo, admin, wt);
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');

    // And an entry with no pointer at all is not one git listed anything
    // through, so it is not this worktree's however much it holds.
    fs.rmSync(path.join(admin, 'gitdir'));
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');
  }, 20_000);
});

describe('realpathOrSelf / realpathOnDiskOrSelf', () => {
  it('keeps the caller’s spelling, and can ask the disk for its own', () => {
    const root = fs.realpathSync(tmpDir('qwen-rp-'));
    fs.mkdirSync(path.join(root, 'MiXeD'));
    const asked = path.join(root, 'mixed');
    // One directory under two spellings only where the volume folds case;
    // where it does not, `mixed` is simply not there and both answer alike.
    const folds = fs.existsSync(asked);

    // git records the spelling it was given, so a comparison against git's
    // own listing has to keep the caller's.
    expect(realpathOrSelf(asked)).toBe(asked);
    // Deciding whether two paths are the same place is the other question.
    expect(realpathOnDiskOrSelf(asked)).toBe(
      folds ? path.join(root, 'MiXeD') : asked,
    );
  });

  it('asks the platform for one spelling and not the other', () => {
    // Where the volume does not fold case the two answer alike for every
    // real path, so which one asks the platform is only visible by asking
    // it something distinctive — and a helper that quietly became the other
    // would leave every gate that compares a daemon-held path with a
    // git-recorded one blind to case on the volumes where it matters.
    const root = fs.realpathSync(tmpDir('qwen-rp-'));
    const onDisk = vi
      .spyOn(fs.realpathSync, 'native')
      .mockReturnValue('/as/the/disk/Spells/It');
    try {
      expect(realpathOnDiskOrSelf(root)).toBe('/as/the/disk/Spells/It');
      expect(realpathOrSelf(root)).toBe(root);
    } finally {
      onDisk.mockRestore();
    }
  });

  it('answers for a path that is not there at all', () => {
    const gone = path.join(os.tmpdir(), 'qwen-rp-missing', 'x');
    expect(realpathOrSelf(gone)).toBe(path.resolve(gone));
    expect(realpathOnDiskOrSelf(gone)).toBe(path.resolve(gone));
  });

  it('async variants preserve the caller-spelling vs on-disk contract', async () => {
    const root = fs.realpathSync(tmpDir('qwen-rp-async-'));
    // Unmocked runtime proof: callback `fs.realpath` (JS walker) lexically
    // folds `missing/..` before walking, whereas native `fs.promises.realpath`
    // rejects the missing intermediate segment with ENOENT on POSIX.
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    // Real symlink lookup: fails if realpathOrSelfAsync degrades to path.resolve.
    const link = path.join(root, 'link-to-sub');
    fs.symlinkSync(sub, link, 'dir');
    expect(await realpathOrSelfAsync(link)).toBe(sub);
    expect(await realpathOnDiskOrSelfAsync(link)).toBe(sub);

    // Keep the literal `..` segment unnormalized (path.join would fold it).
    const viaMissing = `${root}${path.sep}does-not-exist${path.sep}..${path.sep}sub`;
    if (process.platform !== 'win32') {
      await expect(fs.promises.realpath(viaMissing)).rejects.toThrow(/ENOENT/);
    }
    expect(await realpathOrSelfAsync(viaMissing)).toBe(sub);

    // Bidirectional dispatch spy: neither helper may silently cross over to
    // the other realpath implementation when both succeed.
    const onDisk = vi
      .spyOn(fs.promises, 'realpath')
      .mockResolvedValue('/as/the/disk/Spells/It');
    const jsWalker = vi.spyOn(fs, 'realpath').mockImplementation(((
      _target: fs.PathLike,
      cb: (err: NodeJS.ErrnoException | null, resolved: string) => void,
    ) => {
      cb(null, '/as/the/caller/spells/it');
    }) as typeof fs.realpath);
    try {
      expect(await realpathOnDiskOrSelfAsync(root)).toBe(
        '/as/the/disk/Spells/It',
      );
      expect(onDisk).toHaveBeenCalledTimes(1);
      expect(jsWalker).not.toHaveBeenCalled();

      onDisk.mockClear();
      expect(await realpathOrSelfAsync(root)).toBe('/as/the/caller/spells/it');
      expect(jsWalker).toHaveBeenCalledTimes(1);
      expect(onDisk).not.toHaveBeenCalled();

      // When native realpath fails, realpathOnDiskOrSelfAsync falls back to
      // the JS walker (matching realpathOnDiskOrSelf).
      onDisk.mockRejectedValueOnce(
        Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      );
      jsWalker.mockClear();
      expect(await realpathOnDiskOrSelfAsync(root)).toBe(
        '/as/the/caller/spells/it',
      );
      expect(jsWalker).toHaveBeenCalledTimes(1);
    } finally {
      onDisk.mockRestore();
      jsWalker.mockRestore();
    }

    const gone = path.join(os.tmpdir(), 'qwen-rp-async-missing', 'x');
    expect(await realpathOrSelfAsync(gone)).toBe(path.resolve(gone));
    expect(await realpathOnDiskOrSelfAsync(gone)).toBe(path.resolve(gone));
  });
});

describe('dryRunGitWorktreePrune', () => {
  it('names what prune would take, and the worktree each entry belongs to', async () => {
    const repo = makeRepo();
    addWorktree(repo, 'kept', 'keep');
    const stale = addWorktree(repo, 'stale', 'go');
    expect(await dryRunGitWorktreePrune(repo)).toEqual([]);

    fs.rmSync(path.join(stale, '.git'));
    // Litter prune names as well: neither holds a registration, a HEAD or a
    // reflog, so counting them would fail a removal over something that is
    // not a worktree at all.
    fs.writeFileSync(path.join(adminDir(repo), '.DS_Store'), '');
    fs.mkdirSync(path.join(adminDir(repo), 'leftover'));

    expect(await dryRunGitWorktreePrune(repo)).toEqual([
      { id: 'stale', worktreePath: fs.realpathSync(stale) },
    ]);
  }, 20_000);

  it('counts any link in the admin directory against the prune', async () => {
    const repo = makeRepo();
    const stale = path.join(path.dirname(repo), 'stale');
    git(repo, 'worktree', 'add', '-q', stale, '-b', 'go');
    fs.rmSync(path.join(stale, '.git'));
    // A stray file is litter: prune names it, and nothing is behind it.
    fs.writeFileSync(path.join(adminDir(repo), '.DS_Store'), '');
    // A link is not litter even where it leads nowhere today: what it leads
    // to is only known at this moment, the prune runs after it, and a
    // directory made at its target in between is one prune would empty.
    fs.symlinkSync(
      path.join(repo, 'nowhere'),
      path.join(adminDir(repo), 'dangling'),
    );

    // git announces in readdir() order, not by name, so which of the two
    // comes first is a filesystem property, not a contract: on a filesystem
    // whose hash puts `stale` ahead of `dangling`, the same two entries come
    // back reversed. The set and each entry's attribution are what this
    // protects, so the order is normalised away rather than pinned.
    expect(
      (await dryRunGitWorktreePrune(repo)).sort((a, b) =>
        String(a.id).localeCompare(String(b.id)),
      ),
    ).toEqual([
      { id: 'dangling', worktreePath: null },
      { id: 'stale', worktreePath: fs.realpathSync(stale) },
    ]);
  }, 20_000);

  it('never lets a link in the admin directory authorise a prune', async () => {
    const { repo, wt } = repoAndWorktree();
    fs.rmSync(wt, { recursive: true, force: true });
    // A directory outside the repository, holding a pointer that names the
    // very worktree being removed. Prune follows the link and empties it;
    // the pointer must not be what says that is the entry asked about.
    const outside = tmpDir('qwen-outside-');
    pointAt(path.join(outside, 'gitdir'), wt);
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep\n');
    fs.rmSync(adminDir(repo, 'wt'), { recursive: true });
    fs.symlinkSync(outside, adminDir(repo, 'wt'));

    const report = await dryRunGitWorktreePrune(repo);
    expect(report).toEqual([{ id: 'wt', worktreePath: null }]);
  }, 20_000);

  it('sees a registration the listing cannot show', async () => {
    const { repo } = repoAndWorktree();
    fs.rmSync(adminDir(repo, 'wt', 'gitdir'));

    // Absent from `git worktree list` — it cannot be locked either — and
    // dropped by prune all the same, which is why this asks git rather than
    // reading the listing.
    expect((await listGitWorktrees(repo)).map((e) => e.isMain)).toEqual([true]);
    expect(await dryRunGitWorktreePrune(repo)).toEqual([
      { id: 'wt', worktreePath: null },
    ]);
  }, 20_000);

  // A newline is not allowed in a Windows file name (EINVAL on windows-2022),
  // so this admin directory cannot exist there.
  it.skipIf(process.platform === 'win32')(
    'does not let an unreadable name hide a registration',
    async () => {
      const repo = makeRepo();
      const target = addWorktree(repo, 'target', 'go');
      fs.rmSync(path.join(target, '.git'));

      // The admin directory belongs to the repository, and git writes whatever
      // name is there into a `-v` line verbatim. A name holding a newline
      // splits that line in two, and neither half parses — so a line-by-line
      // reader loses the registration entirely and answers that the only thing
      // prune would take is the one that was asked for. It is not: prune takes
      // this one too, with the HEAD and reflog that may be the last anchor for
      // its commits.
      const ghost = adminDir(repo, 'ghost\nsecond-line');
      fs.mkdirSync(ghost);
      fs.writeFileSync(path.join(ghost, 'HEAD'), 'ref: refs/heads/ghost\n');

      const report = await dryRunGitWorktreePrune(repo);
      expect(report).toHaveLength(2);
      // Named or not, it is counted — which is what makes a caller refuse.
      expect(report.filter((one) => one.id === null)).toEqual([
        { id: null, worktreePath: null },
      ]);
    },
    20_000,
  );

  // `:` is reserved in Windows file names, so this admin directory cannot
  // exist there.
  it.skipIf(process.platform === 'win32')(
    'reads a name git would not have chosen itself',
    async () => {
      const { repo, wt } = repoAndWorktree();
      // git sanitises the id it derives from a basename, but the admin
      // directory belongs to the repository. The reason follows a `: `, so the
      // id is everything before that — cut at the first colon instead, this
      // would name a directory that is not there.
      const odd = adminDir(repo, 'co: lon');
      fs.renameSync(adminDir(repo, 'wt'), odd);
      fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${odd}\n`);
      const gone = path.join(path.dirname(repo), 'gone');
      fs.renameSync(wt, gone);
      fs.rmSync(gone, { recursive: true, force: true });

      expect(await dryRunGitWorktreePrune(repo)).toEqual([
        {
          id: 'co: lon',
          worktreePath: fs.realpathSync(path.dirname(wt)) + path.sep + 'wt',
        },
      ]);
    },
    20_000,
  );

  it('reads a relative back-pointer against the entry that holds it', async () => {
    const repo = makeRepo();
    const wt = path.join(repo, 'nested', 'wt');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'side');
    // git writes a relative pointer under `worktree.useRelativePaths`, and
    // resolving it against the process's own directory would name whatever
    // happens to sit there.
    const entry = adminDir(repo, 'wt');
    fs.writeFileSync(
      path.join(entry, 'gitdir'),
      `${path.relative(entry, path.join(wt, '.git'))}\n`,
    );
    fs.rmSync(wt, { recursive: true, force: true });

    expect(await dryRunGitWorktreePrune(repo)).toEqual([
      {
        id: 'wt',
        worktreePath:
          fs.realpathSync(path.join(repo, 'nested')) + path.sep + 'wt',
      },
    ]);
  }, 20_000);

  // git for Windows does not announce an entry whose pointer is only
  // whitespace (measured on windows-2022: nothing to prune, nothing to
  // parse), so there is no report here to read.
  it.skipIf(process.platform === 'win32')(
    'will not read a pointer that says nothing',
    async () => {
      const { repo, wt } = repoAndWorktree();
      fs.rmSync(wt, { recursive: true, force: true });
      // Trailing whitespace is git's line ending, not part of the path; a
      // pointer that is nothing but whitespace would otherwise resolve to the
      // admin directory holding it.
      fs.writeFileSync(adminDir(repo, 'wt', 'gitdir'), '  \n');

      expect(await dryRunGitWorktreePrune(repo)).toEqual([
        { id: 'wt', worktreePath: null },
      ]);
    },
    20_000,
  );

  it('will not read a pointer too long to be one', async () => {
    const { repo, wt } = repoAndWorktree();
    fs.rmSync(wt, { recursive: true, force: true });
    // Reading a prefix would hand back the parent of a cut-off path — a real
    // directory that was never meant, which a caller would then authorise a
    // prune against.
    fs.writeFileSync(
      adminDir(repo, 'wt', 'gitdir'),
      `${path.join(wt, '.git')}${' '.repeat(9000)}\n`,
    );

    expect(await dryRunGitWorktreePrune(repo)).toEqual([
      { id: 'wt', worktreePath: null },
    ]);
  }, 20_000);
});
