/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { summarizeUnifiedDiff } from '../agents/arena/diff-summary.js';
import { GitWorktreeService } from './gitWorktreeService.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

// Real git invocations (plus any user-global hooks) can take 10–20s per setup
// on slower runners; bump per-test and per-hook timeouts so the suite isn't
// flaky on CI, matching the sibling hooks/symlinks integration suites.
const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function commitInitial(tree: string): void {
  execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: tree });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: tree });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: tree });
  fs.writeFileSync(path.join(tree, 'README.md'), 'hi\n');
  execFileSync('git', ['add', '.'], { cwd: tree });
  execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
    cwd: tree,
  });
}

function initRepoAt(repo: string): string {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  commitInitial(repo);
  return repo;
}

const initRepo = (prefix: string) => initRepoAt(mkTmp(prefix));

/** `git worktree add -b review-pr-1 <repo>/.qwen/tmp/review-pr-1 HEAD`. */
function addReviewWorktree(repo: string): string {
  const wt = path.join(repo, '.qwen', 'tmp', 'review-pr-1');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'review-pr-1', wt, 'HEAD'], {
    cwd: repo,
  });
  return wt;
}

it.each([
  ['diff.noprefix', 'true'],
  ['diff.mnemonicPrefix', 'true'],
  ['color.diff', 'always'],
])(
  'summarizes and applies linked worktree changes with %s=%s',
  async (config, value) => {
    const repo = initRepo('qwen-linked-patch-');
    const wt = addReviewWorktree(repo);
    execFileSync('git', ['config', config, value], { cwd: repo });
    fs.writeFileSync(path.join(wt, 'README.md'), 'changed\n');
    const service = new GitWorktreeService(repo, path.dirname(wt));
    const patch = await service.getWorktreeDiff(wt, 'main');
    expect(summarizeUnifiedDiff(patch).files).toMatchObject([
      { path: 'README.md' },
    ]);
    expect(await service.applyWorktreeChanges(wt)).toEqual({ success: true });
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe(
      'changed\n',
    );
  },
);

it('keeps non-ASCII paths separate in Arena summaries', async () => {
  const repo = initRepo('qwen-linked-path-');
  const wt = addReviewWorktree(repo);
  execFileSync('git', ['config', 'core.quotePath', 'true'], { cwd: repo });
  fs.writeFileSync(path.join(wt, 'README.md'), 'changed\n');
  fs.writeFileSync(path.join(wt, '文.txt'), 'new\n');
  const service = new GitWorktreeService(repo, path.dirname(wt));
  const patch = await service.getWorktreeDiff(wt, 'main');
  expect(summarizeUnifiedDiff(patch).files).toMatchObject([
    { path: 'README.md', additions: 1, deletions: 1 },
    { path: '文.txt', additions: 1, deletions: 0 },
  ]);
});

it('applies a mid-file edit with diff.context=0', async () => {
  const repo = initRepo('qwen-linked-context-');
  const file = path.join(repo, 'README.md');
  fs.writeFileSync(file, 'first\nmiddle\nlast\n');
  execFileSync('git', ['commit', '--no-verify', '-qam', 'expand README'], {
    cwd: repo,
  });
  const wt = addReviewWorktree(repo);
  execFileSync('git', ['config', 'diff.context', '0'], { cwd: repo });
  const edited = 'first\nchanged\nlast\n';
  fs.writeFileSync(path.join(wt, 'README.md'), edited);
  const service = new GitWorktreeService(repo, path.dirname(wt));
  expect(await service.applyWorktreeChanges(wt)).toEqual({ success: true });
  expect(fs.readFileSync(file, 'utf8')).toBe(edited);
});

it('renders a gitlink as a patch with diff.submodule=log', async () => {
  const repo = initRepo('qwen-linked-gitlink-');
  const wt = addReviewWorktree(repo);
  execFileSync('git', ['config', 'diff.submodule', 'log'], { cwd: repo });
  fs.mkdirSync(path.join(wt, 'sub'));
  initRepoAt(path.join(wt, 'sub'));
  const service = new GitWorktreeService(repo, path.dirname(wt));
  expect(await service.getWorktreeDiff(wt, 'main')).toContain(
    '+Subproject commit ',
  );
});

const isLinked = (repo: string, target: string) =>
  new GitWorktreeService(repo).isRegisteredLinkedWorktree(target);

describe('GitWorktreeService.isRegisteredLinkedWorktree() (real git)', () => {
  it('returns false for the repository primary working tree', async () => {
    const repo = initRepo('qwen-linked-main-');
    expect(await isLinked(repo, repo)).toBe(false);
  });

  it('returns true for a linked worktree created via `git worktree add`', async () => {
    const repo = initRepo('qwen-linked-wt-');
    expect(await isLinked(repo, addReviewWorktree(repo))).toBe(true);
  });

  it('returns false for a main tree whose .git is a FILE (separate-git-dir)', async () => {
    // `git init --separate-git-dir` leaves the main working tree carrying a
    // `.git` FILE rather than a directory — the exact case a "`.git` is a
    // file ⟹ linked worktree" heuristic would misclassify. Its --git-dir and
    // --git-common-dir still coincide, so it is correctly the main tree.
    const base = mkTmp('qwen-linked-sep-');
    const tree = path.join(base, 'tree');
    const gitdir = path.join(base, 'gitdir');
    execFileSync('git', [
      'init',
      '-q',
      '-b',
      'main',
      `--separate-git-dir=${gitdir}`,
      tree,
    ]);
    commitInitial(tree);

    // Sanity: the heuristic this replaces would have been fooled here.
    expect(fs.statSync(path.join(tree, '.git')).isFile()).toBe(true);
    expect(await isLinked(tree, tree)).toBe(false);
  });

  it('returns false (fail-closed) for a path that is not a git repository', async () => {
    // rev-parse throws here, exercising the catch block that backs the
    // fail-closed contract: an unverifiable path is treated as "not linked"
    // so callers reject rather than mis-isolate.
    const plain = mkTmp('qwen-linked-plain-');
    expect(await isLinked(plain, plain)).toBe(false);
  });

  it('matches a registered worktree through a symlinked input path', async () => {
    // The input path is canonicalized before matching against the registry,
    // so a symlinked path to a real linked worktree still resolves to it —
    // the macOS `/var → /private/var` case, reproduced with an explicit
    // symlink so it runs everywhere. Without the realpath the symlink path
    // would not match the registry's canonical entry and this would be false.
    const repo = initRepo('qwen-linked-symlink-');
    const wt = addReviewWorktree(repo);
    const link = path.join(mkTmp('qwen-linked-symlink-lnk-'), 'wt-link');
    fs.symlinkSync(wt, link, 'dir');
    expect(await isLinked(repo, link)).toBe(true);
  });

  it('returns false for a fake worktree carrying a copied .git file (not registered)', async () => {
    // A directory with a `.git` file copied from a real linked worktree passes
    // a bare --git-dir vs --git-common-dir heuristic: it reports a per-worktree
    // git dir. But that entry's `gitdir` pointer names the REAL worktree, not
    // this copy, so verifying the pointer rejects it.
    const repo = initRepo('qwen-linked-fake-');
    const realWt = addReviewWorktree(repo);
    const fake = path.join(repo, 'fake-wt');
    fs.mkdirSync(fake);
    fs.copyFileSync(path.join(realWt, '.git'), path.join(fake, '.git'));
    expect(await isLinked(repo, fake)).toBe(false);
  });

  it('returns false for a fabricated .git chain that names itself (not in the repo registry)', async () => {
    // Everything a candidate-side check would read is attacker-controlled:
    // `<target>/.git` names a git dir the attacker also owns, whose `commondir`
    // can point at the real repo and whose `gitdir` can point back at itself.
    // Only reading `<commonDir>/worktrees/*` on the REPO side defeats this.
    const repo = initRepo('qwen-linked-fabricated-');
    const realWt = addReviewWorktree(repo);
    const evil = path.join(repo, 'evil');
    const fakeGitDir = path.join(evil, 'fakegit');
    fs.mkdirSync(fakeGitDir, { recursive: true });
    fs.writeFileSync(path.join(evil, '.git'), `gitdir: ${fakeGitDir}\n`);
    fs.writeFileSync(
      path.join(fakeGitDir, 'commondir'),
      `${path.join(repo, '.git')}\n`,
    );
    fs.writeFileSync(
      path.join(fakeGitDir, 'gitdir'),
      `${path.join(evil, '.git')}\n`,
    );
    fs.writeFileSync(path.join(fakeGitDir, 'HEAD'), 'ref: refs/heads/main\n');

    const svc = new GitWorktreeService(repo);
    expect(await svc.isRegisteredLinkedWorktree(evil)).toBe(false);
    // Sanity: the genuine worktree still validates.
    expect(await svc.isRegisteredLinkedWorktree(realWt)).toBe(true);
  });

  it('returns false for a stale registry record whose path was recreated as a plain directory', async () => {
    // Deleting a worktree directory without `git worktree remove`/`prune`
    // leaves the record in `git worktree list` (tagged `prunable`) for
    // gc.worktreePruneExpire (3 months by default). If the path is then
    // recreated as an ordinary directory, a registry-list match would accept
    // it — and `git rev-parse --show-toplevel` there resolves to the MAIN
    // checkout, so the pinned agent's git commands would hit the user's tree.
    // Probing the path itself catches this: with no `.git` of its own, git
    // resolves it into the main repo, where --git-dir == --git-common-dir.
    const repo = initRepo('qwen-linked-stale-');
    const wt = addReviewWorktree(repo);
    fs.rmSync(wt, { recursive: true, force: true }); // NOT `worktree remove`
    fs.mkdirSync(wt, { recursive: true }); // recreated as a plain directory
    expect(await isLinked(repo, wt)).toBe(false);
  });

  // A path component containing a newline is not representable on Win32 (the
  // embedded `C:` makes it an invalid path), so `git worktree add` errors out.
  // The injection this guards against cannot occur there either.
  it.skipIf(process.platform === 'win32')(
    'is not fooled by a worktree path containing a newline that fakes a registry entry',
    async () => {
      // A worktree whose path embeds "\nworktree <other>" would inject a bogus
      // record into any newline-split parse of `git worktree list --porcelain`.
      // Verifying the registry pointer for the one probed path sidesteps that
      // class of bug entirely — no list is parsed, on any git version.
      const repo = initRepo('qwen-linked-nl-');
      const fake = path.join(repo, 'fake');
      fs.mkdirSync(fake);
      const evil = `${path.join(repo, 'evil')}\nworktree ${fake}`;
      execFileSync('git', ['worktree', 'add', '-b', 'evil', evil, 'HEAD'], {
        cwd: repo,
      });

      const svc = new GitWorktreeService(repo);
      // The injected path must NOT be accepted as a registered worktree.
      expect(await svc.isRegisteredLinkedWorktree(fake)).toBe(false);
      // ...while the real (awkwardly named) worktree still validates.
      expect(await svc.isRegisteredLinkedWorktree(evil)).toBe(true);
    },
  );
});

describe('GitWorktreeService.getMainWorktreePath() (real git)', () => {
  it('answers the main tree even when called from inside a linked worktree', async () => {
    // The anchor this PR re-anchored on: `--show-toplevel` from a linked
    // worktree names the worktree's OWN root, which spuriously refused
    // sibling pins. The porcelain listing names the main tree regardless of
    // the calling worktree.
    const repo = initRepo('qwen-mainpath-wt-');
    const wt = addReviewWorktree(repo);

    const fromWorktree = new GitWorktreeService(wt);
    // Git emits forward slashes on Windows while `repo`/`wt` come from
    // Node's fs APIs (backslashes); compare normalized forms so this asserts
    // the resolved path, not the platform's separator style.
    const mainFromWorktree = (await fromWorktree.getMainWorktreePath()) ?? '';
    expect(path.normalize(mainFromWorktree)).toBe(path.normalize(repo));
    const topFromWorktree = (await fromWorktree.getRepoTopLevel()) ?? '';
    expect(path.normalize(topFromWorktree)).toBe(path.normalize(wt));
    const fromMain = new GitWorktreeService(repo);
    const mainFromMain = (await fromMain.getMainWorktreePath()) ?? '';
    expect(path.normalize(mainFromMain)).toBe(path.normalize(repo));
  });

  // Newline path components are not representable on Win32. Each row clones a
  // repository into `<outer>/sub/<leaf>`, a main-tree path with a newline:
  // - `\nR1`: the newline splits the porcelain first entry, and the truncated
  //   prefix can fall inside a DIFFERENT repository, against whose worktree
  //   registry the pin gate would then validate. The parse must refuse it so
  //   callers fall back to `--show-toplevel`, a single value in which interior
  //   newlines survive.
  // - `\ndetached` and `tree\n`: the parse check catches a remainder that is
  //   NOT attribute-shaped, but an attribute-shaped remainder (`detached`) or
  //   a path ending right at a newline parses cleanly. The anchor is trusted
  //   only after a round-trip: `rev-parse --git-common-dir` at the truncated
  //   prefix must agree with this repository's common dir. Here the prefix
  //   falls inside the enclosing repository (first) or nowhere at all
  //   (second), so both anchors are refused and the `--show-toplevel`
  //   fallback keeps the path intact.
  it.skipIf(process.platform === 'win32').each([
    [
      'refuses the truncated anchor when the main-tree path contains a newline',
      'qwen-mainpath-outer-',
      '\nR1',
    ],
    [
      'refuses a truncated anchor whose remainder is attribute-shaped',
      'qwen-mainpath-attr-',
      '\ndetached',
    ],
    [
      'refuses a truncated anchor when the main-tree path ends with a newline',
      'qwen-mainpath-trailnl-',
      'tree\n',
    ],
  ])('%s', async (_title, prefix, leaf) => {
    const outer = initRepo(prefix);
    const nlRepo = path.join(outer, 'sub', leaf);
    fs.mkdirSync(path.dirname(nlRepo), { recursive: true });
    execFileSync('git', ['clone', '-q', outer, nlRepo], { cwd: outer });

    const svc = new GitWorktreeService(nlRepo);
    expect(await svc.getMainWorktreePath()).toBeNull();
    expect(await svc.getRepoTopLevel()).toBe(nlRepo);
  });

  // git's command stdout is LF-terminated on all platforms, so a trailing CR
  // in the `--show-toplevel` / porcelain answer is part of the directory
  // name, not a line terminator. Stripping it mutates the anchor into the
  // CR-less sibling path — and when another repository lives there, the pin
  // gate consults THAT repository's worktree registry and accepts its
  // worktree. (A trailing CR is not representable on Win32.)
  it.skipIf(process.platform === 'win32')(
    'preserves a trailing CR in the repository directory name',
    async () => {
      const base = mkTmp('qwen-mainpath-cr-');
      const crRepo = path.join(base, 'repo\r');
      fs.mkdirSync(crRepo);
      initRepoAt(crRepo);
      const sibling = path.join(base, 'repo');
      fs.mkdirSync(sibling);
      initRepoAt(sibling);
      const foreignWt = path.join(sibling, 'wt');
      execFileSync('git', ['worktree', 'add', '-b', 'fbranch', foreignWt], {
        cwd: sibling,
      });
      const ownWt = path.join(crRepo, 'wt');
      execFileSync('git', ['worktree', 'add', '-b', 'sbranch', ownWt], {
        cwd: crRepo,
      });

      const svc = new GitWorktreeService(crRepo);
      const main = await svc.getMainWorktreePath();
      const top = await svc.getRepoTopLevel();
      expect(main).toBe(crRepo);
      expect(top).toBe(crRepo);
      // worktree-pin.ts anchors the registry gate at `main ?? top ?? cwd`:
      // a mutated anchor would read the sibling's registry and accept its
      // worktree as a pin target of THIS repository.
      const gate = new GitWorktreeService(main ?? top ?? crRepo);
      expect(await gate.isRegisteredLinkedWorktree(foreignWt)).toBe(false);
      expect(await gate.isRegisteredLinkedWorktree(ownWt)).toBe(true);
    },
  );
});
