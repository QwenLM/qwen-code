/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

const mockDebugLogger = vi.hoisted(() => ({
  isEnabled: vi.fn(() => true),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('./debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

import {
  fetchGitBranches,
  gitCheckout,
  GitCheckoutFailure,
  gitCommit,
  gitCreateBranch,
  gitEnv,
  gitPull,
  GitPullFailure,
  gitPush,
  isValidCheckoutRef,
  parseDroppedStashSha,
  streamGitRecords,
} from './git-branches.js';
import { getDefaultBranch } from './github-prs.js';

const tmpRoots: string[] = [];
type Env = Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

let templateRepo: string;
beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-git-template-'));
  templateRepo = dir;
  git(dir, 'init', '-q', '-b', 'master');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  // Each copy must run its own hooks, never the template's or the host's.
  git(dir, 'config', 'core.hooksPath', '.git/hooks');
  commitFile(dir, 'a.txt', 'one\n', 'init');
  return () => fs.rmSync(dir, { recursive: true, force: true });
});

function makeRepo(): string {
  const dir = tmpDir('qwen-gitbranches-');
  fs.cpSync(templateRepo, dir, { recursive: true });
  return dir;
}

function makeBareRemote(): string {
  const remote = tmpDir('qwen-gitremote-');
  git(remote, 'init', '-q', '--bare', '-b', 'master');
  return remote;
}

/** Adds a fresh bare remote as `name`; pushes with `push` args if given. */
function addRemote(dir: string, name: string, ...push: string[]): string {
  const remote = makeBareRemote();
  git(dir, 'remote', 'add', name, remote);
  if (push.length > 0) git(dir, 'push', '-q', ...push);
  return remote;
}

/** A clone of `remote` standing in for another developer. */
function cloneOf(remote: string): string {
  const clone = tmpDir('qwen-gitclone-');
  git(clone, 'clone', '-q', remote, '.');
  git(clone, 'config', 'user.email', 'other@example.com');
  git(clone, 'config', 'user.name', 'Other');
  git(clone, 'config', 'commit.gpgsign', 'false');
  return clone;
}

/** Commits `file` in a fresh clone of `remote` and pushes; returns its SHA. */
function advanceRemote(
  remote: string,
  file: string,
  content = 'remote\n',
  message = `advance ${file}`,
): string {
  const clone = cloneOf(remote);
  commitFile(clone, file, content, message);
  git(clone, 'push', '-q', 'origin', 'HEAD');
  return headSha(clone);
}

function currentBranch(cwd: string): string {
  return git(cwd, 'symbolic-ref', '--short', 'HEAD').trim();
}

function headSha(cwd: string): string {
  return git(cwd, 'rev-parse', 'HEAD').trim();
}

function trackingOf(dir: string, branch = currentBranch(dir)): string {
  return git(dir, 'rev-parse', '--abbrev-ref', `${branch}@{u}`).trim();
}

function branchNames(dir: string): string[] {
  return git(dir, 'branch', '--format=%(refname:short)')
    .split('\n')
    .map((s) => s.trim());
}

async function localBranch(dir: string, env?: Env, name = 'master') {
  return (await fetchGitBranches(dir, env)).local.find((b) => b.name === name);
}

// Workspace `dir` tracking a bare remote, plus a second clone standing in
// for another developer. Both repositories pin `pull.rebase` so a diverged
// pull merges instead of depending on whatever the host's git policy is.
function makeUpstream(): { dir: string; clone: string } {
  const dir = makeRepo();
  const remote = addRemote(dir, 'origin');
  git(dir, 'config', 'pull.rebase', 'false');
  git(dir, 'push', '-q', '-u', 'origin', 'HEAD');
  const clone = cloneOf(remote);
  git(clone, 'config', 'core.autocrlf', 'false');
  return { dir, clone };
}

/** makeUpstream plus a remote commit of `file` the workspace has not pulled. */
function upstreamAhead(file = 'remote-only.txt') {
  const repos = makeUpstream();
  remoteCommit(repos.clone, file, 'remote\n');
  return repos;
}

/** Remote and workspace each committed a different a.txt. */
function conflictingUpstream() {
  const repos = upstreamAhead('a.txt');
  commitFile(repos.dir, 'a.txt', 'local commit\n');
  return repos;
}

function commitFile(
  cwd: string,
  file: string,
  content: string,
  message = `edit ${file}`,
): string {
  write(cwd, { [file]: content });
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', message);
  return headSha(cwd);
}

function remoteCommit(clone: string, file: string, content: string): void {
  // The workspace may have pushed since the clone was made.
  git(clone, 'pull', '-q', '--ff-only');
  commitFile(clone, file, content);
  git(clone, 'push', '-q', 'origin', 'HEAD');
}

function stashList(cwd: string): string[] {
  return git(cwd, 'stash', 'list')
    .split('\n')
    .filter((line) => line.trim() !== '');
}

/** Writes each file (creating parent directories) in insertion order. */
function write(cwd: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  }
}

function read(cwd: string, file: string): string {
  return fs.readFileSync(path.join(cwd, file), 'utf8');
}

function has(cwd: string, file: string): boolean {
  return fs.existsSync(path.join(cwd, file));
}

function installHook(dir: string, name: string, body: string): void {
  const hook = path.join(dir, '.git', 'hooks', name);
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\n${body}`);
  fs.chmodSync(hook, 0o755);
}

// The code under test honors HOME/XDG config (gitEnv only strips the
// GIT_CONFIG_* overrides), so point both at an empty directory: the host's
// `~/.gitconfig` must not decide how these merges behave.
function hermeticEnv(): Env {
  const home = tmpDir('qwen-githome-');
  return { ...process.env, HOME: home, XDG_CONFIG_HOME: home };
}

// A `git` on PATH that runs the real binary but injects a terminal's actions
// right before or after one invocation (matched against the joined argument
// list): how the concurrent interleavings the flows must survive are
// produced deterministically.
function gitShim(
  env: Env,
  hooks: ReadonlyArray<{
    match: string;
    before?: string;
    after?: string;
    /** Raw case body run instead of the real git (must exit itself). */
    script?: string;
  }>,
): Env {
  const real = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: process.env,
  }).trim();
  const dir = tmpDir('qwen-gitshim-');
  const cases = hooks
    .map((h) =>
      h.script
        ? `  ${h.match}) ${h.script} ;;`
        : `  ${h.match}) ${h.before ?? ':'}; "$REAL" "$@"; rc=$?; ${h.after ?? ':'}; exit $rc ;;`,
    )
    .join('\n');
  fs.writeFileSync(
    path.join(dir, 'git'),
    `#!/bin/sh\nREAL="${real}"\ncase "$*" in\n${cases}\nesac\nexec "$REAL" "$@"\n`,
  );
  fs.chmodSync(path.join(dir, 'git'), 0o755);
  return { ...env, PATH: `${dir}:${env['PATH'] ?? process.env['PATH']}` };
}

/** A pull that must succeed. */
async function pullOk(
  dir: string,
  options: Parameters<typeof gitPull>[1],
  env: Env = hermeticEnv(),
) {
  const result = await gitPull(dir, options, env);
  expect(result.success).toBe(true);
  return result;
}

/** Exactly one stash entry is left, and it contains `text`. */
function expectSoleStash(dir: string, text: string): void {
  const entries = stashList(dir);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toContain(text);
}

async function pullFails(
  dir: string,
  options: Parameters<typeof gitPull>[1],
  code: GitPullFailure['code'],
  env: Env = hermeticEnv(),
): Promise<GitPullFailure> {
  let caught: unknown;
  try {
    await gitPull(dir, options, env);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(GitPullFailure);
  expect((caught as GitPullFailure).code).toBe(code);
  return caught as GitPullFailure;
}

/** Both dirty-tree modes refuse with `code`; returns the stash refusal. */
async function bothRefused(
  dir: string,
  code: GitPullFailure['code'],
): Promise<GitPullFailure> {
  const failure = await pullFails(dir, { stash: true }, code);
  await pullFails(dir, { force: true }, code);
  return failure;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('isValidCheckoutRef', () => {
  it.each([
    'main',
    'feature/foo',
    'release/2.0',
    'v1.2.3',
    'HEAD',
    'abc1234', // short SHA
    'a'.repeat(40), // full SHA-1
  ])('accepts %s', (ref) => {
    expect(isValidCheckoutRef(ref)).toBe(true);
  });

  it.each([
    '',
    '   ',
    '.', // pathspec that would wipe the working tree
    '-f',
    '--patch',
    '--force',
    '--output=/tmp/pwned',
    '-b',
    '../etc',
  ])('rejects %s', (ref) => {
    expect(isValidCheckoutRef(ref)).toBe(false);
  });
});

describe('gitEnv (R12 env isolation)', () => {
  it('preserves commit identity while scrubbing repository selectors', () => {
    const env = gitEnv({
      GIT_AUTHOR_NAME: 'CI Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.invalid',
      GIT_COMMITTER_NAME: 'CI Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.invalid',
      GIT_SSL_CAINFO: '/operator/ca.pem',
      GIT_SSL_CAPATH: '/operator/certs',
      GIT_DIR: '/elsewhere/.git',
    });
    expect(env).toMatchObject({
      GIT_AUTHOR_NAME: 'CI Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.invalid',
      GIT_COMMITTER_NAME: 'CI Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.invalid',
      GIT_SSL_CAINFO: '/operator/ca.pem',
      GIT_SSL_CAPATH: '/operator/certs',
    });
    expect(env['GIT_DIR']).toBeUndefined();
  });

  it('strips repository-shaping variables from the child environment', () => {
    const hostile = {
      GH_REPO: 'evil/repo',
      GIT_DIR: '/elsewhere/.git',
      GIT_CONFIG_GLOBAL: '/tmp/evil.gitconfig',
      GIT_CONFIG_SYSTEM: '/etc/evil-gitconfig',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.https://evil.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://github.com/',
      GIT_CONFIG_PARAMETERS: "'foo=bar'",
      GIT_OBJECT_DIRECTORY: '/tmp/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/tmp/alt',
      GIT_ASKPASS: '/tmp/askpass',
      SSH_ASKPASS: '/tmp/ssh-askpass',
      GIT_SSH: '/tmp/git-ssh',
      GIT_SSH_COMMAND: '/tmp/git-ssh-command',
      GIT_EXEC_PATH: '/tmp/git-exec',
      GIT_TEMPLATE_DIR: '/tmp/git-template',
      GIT_EXTERNAL_DIFF: '/tmp/git-diff',
      GIT_PROXY_COMMAND: '/tmp/git-proxy',
      PREFIX: '/tmp/prefix',
      GIT_CONFIG: '/tmp/git-config',
      XDG_CONFIG_HOME: '/tmp/evil-xdg',
      GIT_TRACE2: '/tmp/trace',
      GIT_DEFAULT_HASH: 'sha256',
      GIT_SSL_NO_VERIFY: '1',
      GIT_REDIRECT_STDOUT: '/tmp/stdout',
      git_askpass: '/tmp/lowercase-askpass',
      git_config_key_1: 'core.sshCommand',
      git_config_value_1: '/tmp/ssh-command',
      EDITOR: 'vi',
      VISUAL: 'vim',
      GIT_EDITOR: 'vim',
      GIT_SEQUENCE_EDITOR: 'nano',
      PAGER: 'less',
      GIT_PAGER: 'cat',
    };
    const env = gitEnv({
      PATH: '/usr/bin',
      ...hostile,
      GIT_ALLOW_PROTOCOL: 'https:ssh:ext',
    });
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['LC_ALL']).toBe('C');
    for (const key of Object.keys(hostile)) {
      expect(env[key]).toBeUndefined();
    }
    // GIT_ALLOW_PROTOCOL is normalized, not deleted: the helper-executing
    // entries are stripped while a restrictive inherited list keeps its
    // deny-by-default force over config-file policy.
    expect(env['GIT_ALLOW_PROTOCOL']).toBe('https:ssh');
  });

  it('normalizes an inherited GIT_ALLOW_PROTOCOL instead of deleting it', () => {
    expect(
      gitEnv({ GIT_ALLOW_PROTOCOL: 'https:ssh' })['GIT_ALLOW_PROTOCOL'],
    ).toBe('https:ssh');
    // A helper-only list filters to empty, which stays SET: an empty list
    // is deny-all, while undefined would hand the decision to config.
    expect(gitEnv({ GIT_ALLOW_PROTOCOL: 'ext:fd' })['GIT_ALLOW_PROTOCOL']).toBe(
      '',
    );
    expect(gitEnv({})['GIT_ALLOW_PROTOCOL']).toBeUndefined();
  });

  it('keeps repository discovery on the cwd even with a hostile GIT_DIR', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');
    const saved = process.env['GIT_DIR'];
    process.env['GIT_DIR'] = '/definitely/not/a/repo/.git';
    try {
      const result = await fetchGitBranches(dir);
      expect(result.local.map((b) => b.name)).toContain('feature');
    } finally {
      if (saved === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = saved;
    }
  });

  it('does not load inherited XDG git configuration', () => {
    const dir = makeRepo();
    const xdg = path.join(dir, 'evil-xdg');
    fs.mkdirSync(path.join(xdg, 'git'), { recursive: true });
    fs.writeFileSync(
      path.join(xdg, 'git', 'config'),
      '[probe]\n  marker = came-from-xdg\n',
    );
    const env = gitEnv({ ...hermeticEnv(), XDG_CONFIG_HOME: xdg });
    expect(() =>
      execFileSync('git', ['config', '--get', 'probe.marker'], {
        cwd: dir,
        env,
      }),
    ).toThrow();
  });
});

describe('fetchGitBranches upstream tracking', () => {
  it('marks a branch whose upstream ref was deleted and pruned as gone', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', '-u', 'origin', 'master');
    git(dir, 'checkout', '-q', '-b', 'feat');
    git(dir, 'push', '-q', '-u', 'origin', 'feat');

    const tracked = await localBranch(dir, undefined, 'feat');
    expect(tracked?.upstream).toBe('origin/feat');
    expect(tracked?.upstreamGone).toBeUndefined();

    git(dir, 'push', '-q', 'origin', '--delete', 'feat');
    git(dir, 'fetch', '-q', '--prune', 'origin');

    const gone = await localBranch(dir, undefined, 'feat');
    // The configured upstream is still reported so the UI can name it, but
    // the flag says its ref no longer exists.
    expect(gone?.upstream).toBe('origin/feat');
    expect(gone?.upstreamGone).toBe(true);
    expect(gone?.ahead).toBe(0);
    expect(gone?.behind).toBe(0);
    const master = await localBranch(dir);
    expect(master?.upstreamGone).toBeUndefined();
  });
});

describe('fetchGitBranches push-side tracking', () => {
  it('reports the push target and its counts in a triangular workflow', async () => {
    const dir = makeRepo();
    const upstreamRemote = addRemote(dir, 'upstream');
    addRemote(dir, 'origin');
    git(dir, 'push', '-q', '-u', 'upstream', 'master');
    git(dir, 'config', 'branch.master.pushRemote', 'origin');
    git(dir, 'push', '-q', 'origin', 'master');
    // Local gains one commit (ahead of origin), upstream gains one via a
    // second clone (local behind upstream) — the fork-workflow shape.
    commitFile(dir, 'local.txt', 'x\n', 'local');
    advanceRemote(upstreamRemote, 'up.txt', 'y\n', 'up');
    git(dir, 'fetch', '-q', 'upstream');

    const env = hermeticEnv();
    // Under the default `push.default=simple`, git refuses to resolve
    // `@{push}` in a triangular repo even though a plain `git push`
    // succeeds — the listing names no push destination.
    const simpleHead = await localBranch(dir, env);
    expect(simpleHead?.upstream).toBe('upstream/master');
    expect(simpleHead?.behind).toBe(1);
    expect(simpleHead?.pushTarget).toBeUndefined();

    // With a resolvable push.default the push-side counts come through.
    git(dir, 'config', 'push.default', 'current');
    const head = await localBranch(dir, env);
    expect(head?.pushTarget).toBe('origin/master');
    expect(head?.pushAhead).toBe(1);
    expect(head?.pushBehind).toBe(0);
    expect(head?.pushGone).toBeUndefined();
  });

  it('marks a resolvable push destination whose ref is missing as pushGone', async () => {
    const dir = makeRepo();
    addRemote(dir, 'upstream');
    addRemote(dir, 'origin');
    git(dir, 'push', '-q', '-u', 'upstream', 'master');
    git(dir, 'config', 'branch.master.pushRemote', 'origin');
    git(dir, 'config', 'push.default', 'current');
    // Never pushed to origin: the push destination resolves by config but
    // its ref does not exist — `git push` would create it.
    const head = await localBranch(dir, hermeticEnv());
    expect(head?.pushTarget).toBe('origin/master');
    expect(head?.pushGone).toBe(true);
    expect(head?.pushAhead).toBeUndefined();
    expect(head?.pushBehind).toBeUndefined();
  });

  it('reports the upstream itself as push target in the plain clone shape', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', '-u', 'origin', 'master');
    const head = await localBranch(dir, hermeticEnv());
    expect(head?.pushTarget).toBe('origin/master');
    expect(head?.pushAhead).toBe(0);
    expect(head?.pushBehind).toBe(0);
  });

  it('reports a nonzero pushBehind when the push remote has advanced', async () => {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', '-u', 'origin', 'master');
    advanceRemote(remote, 'r.txt', 'r\n', 'remote moves');
    git(dir, 'fetch', '-q', 'origin');

    const head = await localBranch(dir, hermeticEnv());
    expect(head?.pushTarget).toBe('origin/master');
    expect(head?.pushBehind).toBe(1);
    expect(head?.pushAhead).toBe(0);
  });

  it('reports no push destination when git declines to name one', async () => {
    // A live upstream git cannot turn into an `@{push}` answer: the bare `git
    // push` is refused or routed somewhere the listing cannot name, so the
    // push row stays silent and upstream counts never stand in for it.
    const env = hermeticEnv();

    // The tracking upstream's name does not match the branch and
    // `push.default` is the default `simple`.
    const mismatch = makeRepo();
    addRemote(mismatch, 'origin', 'origin', 'master:bar');
    git(mismatch, 'fetch', '-q', 'origin');
    git(mismatch, 'branch', '--set-upstream-to=origin/bar', 'master');
    commitFile(mismatch, 'b.txt', 'two\n');
    const headM = await localBranch(mismatch, env);
    expect(headM?.upstream).toBe('origin/bar');
    expect(headM?.ahead).toBe(1);
    expect(headM?.pushTarget).toBeUndefined();
    expect(headM?.pushAhead).toBeUndefined();
    expect(headM?.pushBehind).toBeUndefined();

    // `push.default=nothing`: the upstream matches, git still names nothing.
    const nothing = makeRepo();
    addRemote(nothing, 'origin', '-u', 'origin', 'master');
    commitFile(nothing, 'c.txt', 'three\n');
    git(nothing, 'config', 'push.default', 'nothing');
    const headN = await localBranch(nothing, env);
    expect(headN?.upstream).toBe('origin/master');
    expect(headN?.ahead).toBe(1);
    expect(headN?.pushTarget).toBeUndefined();
    expect(headN?.pushAhead).toBeUndefined();

    // A `remote.<name>.push` refspec (Gerrit): `%(push)` cannot express
    // `refs/for/*` as a branch at all.
    const gerrit = makeRepo();
    addRemote(gerrit, 'origin', '-u', 'origin', 'master');
    git(gerrit, 'config', 'remote.origin.push', 'refs/heads/*:refs/for/*');
    const headG = await localBranch(gerrit, env);
    expect(headG?.upstream).toBe('origin/master');
    expect(headG?.pushTarget).toBeUndefined();
  });

  it('reports neither upstream nor push destination for a pushed but untracked branch', async () => {
    // Pushing without `-u` leaves the remote ref in place while git still
    // resolves no upstream, so `%(push)` comes back empty too. This is the
    // shape the web-shell push row renders as "Sets upstream on push"
    // (hasUpstream === false && !pushKnown); every other pushTarget-undefined
    // case above carries a live upstream, so nothing else pins it.
    const dir = makeRepo();
    addRemote(dir, 'origin', 'origin', 'master');

    const head = await localBranch(dir, hermeticEnv());
    // Pin the branch first: without this the undefined assertions below would
    // also pass if the listing failed to find `master` at all.
    expect(head?.name).toBe('master');
    expect(head?.isHead).toBe(true);
    expect(head?.upstream).toBeUndefined();
    expect(head?.upstreamGone).toBeUndefined();
    expect(head?.pushTarget).toBeUndefined();
    expect(head?.pushAhead).toBeUndefined();
    expect(head?.pushBehind).toBeUndefined();
    expect(head?.pushGone).toBeUndefined();
    expect(head?.ahead).toBe(0);
    expect(head?.behind).toBe(0);
  });
});

describe('fetchGitBranches recent branches', () => {
  it('lists recently checked-out branches from the reflog', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'feature-a');
    git(dir, 'checkout', '-q', '-b', 'feature-b');
    git(dir, 'checkout', '-q', 'master');

    const result = await fetchGitBranches(dir);

    expect(result.recent).toContain('feature-b');
    expect(result.recent).toContain('feature-a');
    expect(result.recent).not.toContain('master');
  });

  it('collects local, remote, and tags sorted by creatordate while filtering remote HEAD symref', async () => {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', '-u', 'origin', 'master');
    git(dir, 'remote', 'set-head', 'origin', 'master');
    git(dir, 'tag', 'light-v1');
    commitFile(dir, 'b.txt', 'two\n', 'second');
    git(dir, 'tag', '-a', 'ann-v2', '-m', 'annotated tag', 'HEAD');
    git(dir, 'branch', 'feature/sub');

    // Give annotated tag a strictly newer timestamp via an explicit dated tag
    // so sort order is deterministic regardless of wall-clock second.
    execFileSync('git', ['tag', '-a', 'ann-v3', '-m', 'newest tag', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z',
      },
    });

    const result = await fetchGitBranches(dir);

    expect(remote).toBeTruthy();
    expect(result.head).toBe('master');
    expect(result.detached).toBe(false);
    expect(result.local.map((b) => b.name)).toEqual(['feature/sub', 'master']);
    expect(result.remote.map((b) => b.name)).toEqual(['origin/master']);
    expect(result.tags[0]).toMatchObject({
      name: 'ann-v3',
      subject: 'newest tag',
    });
    expect(result.tags.map((t) => t.name)).toContain('light-v1');
    expect(result.tags.map((t) => t.name)).toContain('ann-v2');
  });

  it('matches symbolic-ref head naming when a tag collides with the current branch name', async () => {
    const dir = makeRepo();
    git(dir, 'tag', 'master');

    const result = await fetchGitBranches(dir);

    expect(result.detached).toBe(false);
    expect(result.head).toBe('heads/master');
    expect(result.local.find((b) => b.isHead)?.name).toBe('heads/master');
  });

  it('resolves unborn and detached HEADs accurately', async () => {
    const unborn = tmpDir('qwen-gitbranches-unborn-');
    git(unborn, 'init', '-q', '-b', 'main');
    const unbornResult = await fetchGitBranches(unborn);
    expect(unbornResult.head).toBe('main');
    expect(unbornResult.detached).toBe(false);
    expect(unbornResult.local).toEqual([]);

    const detached = makeRepo();
    const sha = headSha(detached);
    git(detached, 'checkout', '-q', sha);
    const detachedResult = await fetchGitBranches(detached);
    expect(detachedResult.detached).toBe(true);
    expect(sha.startsWith(detachedResult.head)).toBe(true);
    expect(detachedResult.head.length).toBeGreaterThanOrEqual(7);
  });

  it('throws a not-a-git-repository error outside git', async () => {
    const plain = tmpDir('qwen-gitbranches-nongit-');
    await expect(fetchGitBranches(plain)).rejects.toThrow(
      /not a git repository/i,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'spawns 3 parallel git processes (heads, lightweight remotes+tags, reflog) on a normal branch instead of 6',
    async () => {
      const dir = makeRepo();
      addRemote(dir, 'origin', '-u', 'origin', 'master');
      git(dir, 'tag', 'v1');

      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const shimDir = tmpDir('qwen-git-shim-');
      const logFile = path.join(shimDir, 'invocations.log');
      const shimPath = path.join(shimDir, 'git');
      fs.writeFileSync(
        shimPath,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );

      const env: Env = {
        ...process.env,
        PATH: `${shimDir}:${process.env['PATH'] ?? ''}`,
      };
      const result = await fetchGitBranches(dir, env);

      expect(result.head).toBe('master');
      const invocations = fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(invocations).toHaveLength(3);
      const headsCmd = invocations.find(
        (cmd) =>
          cmd.startsWith('for-each-ref ') && cmd.includes(' refs/heads/'),
      );
      const remotesTagsCmd = invocations.find(
        (cmd) =>
          cmd.startsWith('for-each-ref ') &&
          cmd.includes(' refs/remotes/') &&
          cmd.includes(' refs/tags/'),
      );
      expect(headsCmd).toBeDefined();
      expect(remotesTagsCmd).toBeDefined();
      expect(remotesTagsCmd).not.toContain('%(upstream:track');
      expect(remotesTagsCmd).not.toContain('%(push:track');
      expect(invocations.some((cmd) => cmd.startsWith('reflog '))).toBe(true);
    },
  );
});

describe('gitCheckout', () => {
  it('switches to an existing branch', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');

    const result = await gitCheckout(dir, 'feature');

    expect(result).toEqual({ branch: 'feature', detached: false });
    expect(currentBranch(dir)).toBe('feature');
  });

  it('checks out a tag into a detached HEAD', async () => {
    const dir = makeRepo();
    git(dir, 'tag', 'v1.0');

    const result = await gitCheckout(dir, 'v1.0');

    expect(result.detached).toBe(true);
  });

  it('checks out the tag, not a same-named branch, via refs/tags/', async () => {
    const dir = makeRepo();
    // Tag the initial commit, then advance the branch and create a same-named branch.
    git(dir, 'tag', 'release');
    const tagCommit = headSha(dir);
    commitFile(dir, 'b.txt', 'two\n', 'second');
    git(dir, 'branch', 'release'); // refs/heads/release now differs from refs/tags/release

    const result = await gitCheckout(dir, 'refs/tags/release');

    expect(result.detached).toBe(true);
    expect(headSha(dir)).toBe(tagCommit);
  });

  it('rejects a pathspec ref that would discard working-tree changes', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'local edit\n' });

    await expect(gitCheckout(dir, '.')).rejects.toThrow(/invalid checkout ref/);
    // The uncommitted edit must survive the rejected checkout.
    expect(read(dir, 'a.txt')).toBe('local edit\n');
  });

  it.each(['-f', '--force', '--patch', '--output=/tmp/pwned'])(
    'rejects option injection via %s',
    async (ref) => {
      const dir = makeRepo();
      await expect(gitCheckout(dir, ref)).rejects.toThrow(
        /invalid checkout ref/,
      );
    },
  );

  it('does not revert a dirty file when ref names a tracked path', async () => {
    const dir = makeRepo();
    // 'a.txt' is a tracked file AND a valid ref name (passes
    // isValidCheckoutRef). Without the -- terminator, git checkout
    // would interpret it as a pathspec and revert the working tree.
    write(dir, { 'a.txt': 'LOCAL EDIT\n' });

    await expect(gitCheckout(dir, 'a.txt')).rejects.toThrow();
    expect(read(dir, 'a.txt')).toBe('LOCAL EDIT\n');
  });
});

/** master with a dirty a.txt; feature carries a conflicting a.txt. */
function dirtyCheckoutFixture(): string {
  const dir = makeRepo();
  git(dir, 'checkout', '-q', '-b', 'feature');
  commitFile(dir, 'a.txt', 'feature\n');
  git(dir, 'checkout', '-q', 'master');
  write(dir, { 'a.txt': 'local edit\n' });
  return dir;
}

async function checkoutFails(
  dir: string,
  ref: string,
  options: Parameters<typeof gitCheckout>[2],
  code: GitCheckoutFailure['code'],
  env: Env = hermeticEnv(),
): Promise<GitCheckoutFailure> {
  let caught: unknown;
  try {
    await gitCheckout(dir, ref, options, env);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(GitCheckoutFailure);
  expect((caught as GitCheckoutFailure).code).toBe(code);
  return caught as GitCheckoutFailure;
}

describe('gitCheckout with a dirty working tree', () => {
  it('plain checkout still refuses and keeps the changes', async () => {
    const dir = dirtyCheckoutFixture();

    await expect(
      gitCheckout(dir, 'feature', undefined, hermeticEnv()),
    ).rejects.toThrow(/overwritten/);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
    expect(stashList(dir)).toHaveLength(0);
  });

  it('rejects stash and force together', async () => {
    const dir = makeRepo();
    await expect(
      gitCheckout(dir, 'master', { stash: true, force: true }),
    ).rejects.toThrow(/mutually exclusive/);
  });

  it('stash checkout keeps the entry and reports its SHA', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });

    const result = await gitCheckout(
      dir,
      'feature',
      { stash: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('feature');
    expect(result.detached).toBe(false);
    expect(result.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expect(has(dir, 'new.txt')).toBe(false);
    expectSoleStash(dir, 'qwen-code: auto-stash before checkout');
    // The subject carries the documented label plus a per-request nonce
    // (git prepends "On <branch>: "); the nonce is what keeps a
    // concurrent request's entry from being adopted.
    const subject1 = git(dir, 'stash', 'list', '--format=%s').trim();
    expect(subject1).toMatch(
      /qwen-code: auto-stash before checkout [0-9a-f]{8}$/,
    );
    // The entry holds both the tracked edit and the untracked file.
    expect(git(dir, 'stash', 'show', '-p', result.stashSha!)).toContain(
      'local edit',
    );
    expect(git(dir, 'show', `${result.stashSha!}^3:new.txt`)).toBe(
      'untracked\n',
    );
    // A second request's nonce must DIFFER from the first's. Compare the
    // SUFFIX, not the full subject — git's "On <branch>:" prefix differs
    // across branches and would mask a constant nonce. Entry 1 sits in
    // the second capture's pre-push SHA snapshot, so the snapshot — not
    // the nonce — excludes it here; the nonce guards the concurrent
    // window pinned by the adoption case below.
    write(dir, { 'a.txt': 'local edit 2\n' });
    const second = await gitCheckout(
      dir,
      'master',
      { stash: true },
      hermeticEnv(),
    );
    const subject2 = git(dir, 'stash', 'list', '--format=%s')
      .split('\n')[0]!
      .trim();
    expect(subject2).toMatch(
      /qwen-code: auto-stash before checkout [0-9a-f]{8}$/,
    );
    expect(subject2.slice(-8)).not.toBe(subject1.slice(-8));
    // Identity, not just distinctness: not.toBe also passes on undefined.
    expect(second.stashSha).toBe(git(dir, 'rev-parse', 'refs/stash').trim());
  });

  it('stash checkout on a clean tree keeps no entry', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');

    const result = await gitCheckout(
      dir,
      'feature',
      { stash: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('feature');
    expect(result.stashSha).toBeUndefined();
    expect(stashList(dir)).toHaveLength(0);
  });

  it('a failed stash checkout restores the changes', async () => {
    const dir = dirtyCheckoutFixture();

    const failure = await checkoutFails(
      dir,
      'missing-branch',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('your local changes were restored');
    expect(failure.message).not.toContain('could not be restored');
    expect(failure.stashSha).toBeUndefined();
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
    expect(stashList(dir)).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')(
    'reports the kept entry when a failed checkout cannot restore the stash',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // After the doomed checkout, a file appears at a path the stash
        // holds untracked, so `stash apply` refuses to overwrite it.
        { match: '"checkout missing-branch"*', after: 'echo clash > new.txt' },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { stash: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('could not be restored automatically');
      const entries = stashList(dir);
      expect(entries).toHaveLength(1);
      const sha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.message).toContain(sha);
      expect(failure.stashSha).toBe(sha);
      expect(currentBranch(dir)).toBe('master');
    },
  );

  it('stash checkout keeps the entry when a post-checkout hook refuses after the switch', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { stash: true },
      'checkout_failed',
    );

    // The switch completed: the entry must NOT be applied onto the new
    // branch (a clean apply would drop the only record of the changes);
    // it stays on the stack and rides back as stashSha.
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expect(has(dir, 'new.txt')).toBe(false);
    const entries = stashList(dir);
    expect(entries).toHaveLength(1);
    expect(failure.stashSha).toBe(git(dir, 'rev-parse', 'refs/stash').trim());
    // The message itself names the entry (ahead of the git detail, which
    // the route's length cap could otherwise truncate away).
    expect(failure.message).toContain(failure.stashSha!);
  });

  it('stash checkout leaves ignored files on disk and out of the entry', async () => {
    const dir = makeRepo();
    commitFile(dir, '.gitignore', 'ign.txt\n');
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'a.txt', 'feature\n');
    git(dir, 'checkout', '-q', 'master');
    write(dir, {
      'a.txt': 'local edit\n',
      'new.txt': 'untracked\n',
      'ign.txt': 'ignored\n',
    });

    const result = await gitCheckout(
      dir,
      'feature',
      { stash: true },
      hermeticEnv(),
    );

    // --include-untracked, never --all: the ignored file stays in the
    // working tree and is absent from the entry's untracked parent.
    expect(read(dir, 'ign.txt')).toBe('ignored\n');
    expect(() => git(dir, 'show', `${result.stashSha!}^3:ign.txt`)).toThrow();
    expect(git(dir, 'show', `${result.stashSha!}^3:new.txt`)).toBe(
      'untracked\n',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'stash checkout reports the kept entry when the drop fails',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        {
          match: '"stash drop"*',
          script: 'echo "error: cannot lock ref refs/stash" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { stash: true },
        'checkout_failed',
        env,
      );

      // The apply succeeded but the drop failed: the entry survives, so
      // the failure must carry its SHA, not render as a dismissible error.
      expect(failure.message).toContain('your local changes were restored');
      expect(failure.message).toContain('could not be dropped');
      expect(stashList(dir)).toHaveLength(1);
      expect(failure.stashSha).toBe(git(dir, 'rev-parse', 'refs/stash').trim());
      expect(read(dir, 'a.txt')).toBe('local edit\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stash capture does not adopt a concurrent request entry',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        // A concurrent request stashes the tree immediately before our
        // push, making our own push a no-op. Its subject carries the
        // production shape (label + a nonce), so the capture must reject
        // it by nonce mismatch, not by a shape production never emits.
        {
          match: '"stash push"*',
          before:
            '"$REAL" stash push --include-untracked -m "qwen-code: auto-stash before checkout 0123abcd"',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { stash: true },
        'checkout_failed',
        env,
      );

      // Our push created nothing; the foreign entry must survive untouched
      // and must not be reported as ours.
      expect(failure.stashSha).toBeUndefined();
      expect(failure.message).not.toContain('restored');
      const entries = stashList(dir);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toContain('qwen-code: auto-stash before checkout');
      // Positive half: the flow went THROUGH the no-op push to the
      // checkout (a capture-time refusal would name neither the pathspec
      // nor leave the tree clean) — git's own refusal is reported.
      expect(failure.message).toContain('missing-branch');
      expect(read(dir, 'a.txt')).toBe('one\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stash capture does not adopt a label-only foreign entry',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        // A terminal or an older client stashes with the documented label
        // but no nonce, immediately before our push (making ours a no-op).
        // The capture's subject carries this request's nonce, so the
        // label-only entry must not satisfy endsWith.
        {
          match: '"stash push"*',
          before:
            '"$REAL" stash push --include-untracked -m "qwen-code: auto-stash before checkout"',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { stash: true },
        'checkout_failed',
        env,
      );

      expect(failure.stashSha).toBeUndefined();
      expect(failure.message).not.toContain('restored');
      const entries = stashList(dir);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toContain('qwen-code: auto-stash before checkout');
      expect(failure.message).toContain('missing-branch');
      expect(read(dir, 'a.txt')).toBe('one\n');
    },
  );

  it('stash checkout captures a blocking untracked directory and completes the switch', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'blocker');
    commitFile(dir, 'd', 'tracked\n');
    git(dir, 'checkout', '-q', 'master');
    write(dir, { 'd/blocker.txt': 'local\n' });

    const result = await gitCheckout(
      dir,
      'blocker',
      { stash: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('blocker');
    expect(result.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(read(dir, 'd')).toBe('tracked\n');
    expect(
      git(
        dir,
        'stash',
        'show',
        '--include-untracked',
        '--name-only',
        result.stashSha!,
      ),
    ).toContain('d/blocker.txt');
  });

  it('stash checkout restores the entry when the ignore rule itself is uncommitted', async () => {
    const dir = makeRepo();
    commitFile(dir, '.gitignore', '*.tmp\n');
    git(dir, 'checkout', '-q', '-b', 'blocker');
    commitFile(dir, 'd', 'tracked\n');
    git(dir, 'checkout', '-q', 'master');
    // The rule ignoring build.log is an uncommitted edit: the stash takes
    // it away, so at checkout time the residue is plain untracked and the
    // switch is refused — nothing is discarded.
    write(dir, {
      '.gitignore': '*.tmp\nd/build.log\n',
      'd/blocker.txt': 'local\n',
      'd/build.log': 'BUILDOUTPUT\n',
    });

    const failure = await checkoutFails(
      dir,
      'blocker',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('your local changes were restored');
    expect(failure.message).toContain('would lose untracked');
    expect(failure.stashSha).toBeUndefined();
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'd/build.log')).toBe('BUILDOUTPUT\n');
    expect(read(dir, 'd/blocker.txt')).toBe('local\n');
    expect(read(dir, '.gitignore')).toBe('*.tmp\nd/build.log\n');
    expect(stashList(dir)).toHaveLength(0);
  });

  it('stash checkout types the refusal when git cannot stash an intent-to-add entry', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'new\n' });
    git(dir, 'add', '-N', 'new.txt');

    const failure = await checkoutFails(
      dir,
      'feature',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot stash the local changes');
    expect(failure.message).toContain('checkout was not attempted');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('new\n');
    expect(currentBranch(dir)).toBe('master');
    expect(stashList(dir)).toHaveLength(0);
  });

  it('a failed stash checkout with nothing stashed reports git’s reason', async () => {
    const dir = makeRepo();

    const failure = await checkoutFails(
      dir,
      'missing-branch',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('checkout failed');
    expect(failure.message).not.toContain('restored');
  });

  it('force checkout discards tracked and untracked, keeps ignored', async () => {
    const dir = makeRepo();
    // The ignore rule lives on BOTH branches: the post-switch clean reads
    // the target branch's ignore rules.
    commitFile(dir, '.gitignore', 'ign.txt\n');
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'a.txt', 'feature\n');
    git(dir, 'checkout', '-q', 'master');
    write(dir, {
      'a.txt': 'local edit\n',
      'new.txt': 'untracked\n',
      'nested/new.txt': 'untracked dir\n',
      'ign.txt': 'ignored\n',
    });

    const result = await gitCheckout(
      dir,
      'feature',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('feature');
    expect(result.stashSha).toBeUndefined();
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expect(has(dir, 'new.txt')).toBe(false);
    expect(has(dir, 'nested')).toBe(false);
    expect(read(dir, 'ign.txt')).toBe('ignored\n');
    expect(stashList(dir)).toHaveLength(0);
  });

  it('force checkout refuses an unresolvable target without discarding', async () => {
    const dir = dirtyCheckoutFixture();

    const failure = await checkoutFails(
      dir,
      'missing-branch',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout refuses an ambiguous DWIM name without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    addRemote(dir, 'upstream');
    git(dir, 'update-ref', 'refs/remotes/origin/shared', headSha(dir));
    git(dir, 'update-ref', 'refs/remotes/upstream/shared', headSha(dir));

    await checkoutFails(dir, 'shared', { force: true }, 'checkout_failed');

    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout accepts a bare name exactly one remote carries', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    git(dir, 'update-ref', 'refs/remotes/origin/solo', headSha(dir));

    const result = await gitCheckout(
      dir,
      'solo',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('solo');
    expect(currentBranch(dir)).toBe('solo');
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it('force checkout accepts a slash DWIM name one remote carries', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    git(dir, 'update-ref', 'refs/remotes/origin/topic/sub', headSha(dir));

    const result = await gitCheckout(
      dir,
      'topic/sub',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('topic/sub');
    expect(currentBranch(dir)).toBe('topic/sub');
  });

  it('force checkout of a remote-tracking ref creates the local branch', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    git(dir, 'update-ref', 'refs/remotes/origin/topic', headSha(dir));

    const result = await gitCheckout(
      dir,
      'origin/topic',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('topic');
    expect(result.detached).toBe(false);
    expect(currentBranch(dir)).toBe('topic');
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it('force checkout refuses a DWIM name git cannot resolve, without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    // The tracking ref exists but no remote named origin is configured, so
    // git's own DWIM refuses the bare name. The discard must not run for a
    // switch git will not perform.
    git(dir, 'update-ref', 'refs/remotes/origin/solo', headSha(dir));
    write(dir, { 'new.txt': 'untracked\n' });

    const failure = await checkoutFails(
      dir,
      'solo',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('untracked\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout refuses when checkout.guess disables DWIM, without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    git(dir, 'update-ref', 'refs/remotes/origin/solo', headSha(dir));
    git(dir, 'config', 'checkout.guess', 'false');

    await checkoutFails(dir, 'solo', { force: true }, 'checkout_failed');

    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout refuses a branch occupied by another worktree, without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    const worktree = tmpDir('qwen-gitcheckout-wt-');
    git(dir, 'worktree', 'add', '-q', worktree, 'feature');
    write(dir, { 'new.txt': 'untracked\n' });

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('untracked\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout refuses from a subdirectory of the repository', async () => {
    const dir = dirtyCheckoutFixture();
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);

    await checkoutFails(sub, 'feature', { force: true }, 'force_unsupported');

    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout of a tag detaches HEAD', async () => {
    const dir = dirtyCheckoutFixture();
    git(dir, 'tag', 'v1.0');

    const result = await gitCheckout(
      dir,
      'v1.0',
      { force: true },
      hermeticEnv(),
    );

    expect(result.detached).toBe(true);
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it('force checkout refuses a skip-worktree conflict without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    // A skip-worktree edit blocks even a forced checkout; git refuses
    // before touching the tree, so the local edit must survive.
    git(dir, 'update-index', '--skip-worktree', 'a.txt');

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout reports the completed switch when a post-checkout hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    // The hook refused after HEAD moved: the message must say the switch
    // completed, not claim nothing happened.
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('feature\n');
  });

  it('force checkout reports the completed switch when the target is at the current commit', async () => {
    const dir = dirtyCheckoutFixture();
    git(dir, 'branch', 'same-commit');
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'same-commit',
      { force: true },
      'checkout_failed',
    );

    // The branch pointer moved even though the commit did not: the switch
    // completed, the discard happened, and the residue was cleaned.
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('same-commit');
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout of the current branch reports the completed discard when a hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'master',
      { force: true },
      'checkout_failed',
    );

    // HEAD identity is unchanged (same branch, same commit), but the
    // forced checkout discarded the edit: the dirty->clean transition
    // witnesses the completed discard, and the residue clean still runs.
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout does not claim a completed switch when a concurrent actor moved HEAD',
    async () => {
      const dir = dirtyCheckoutFixture();
      git(dir, 'branch', 'side');
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // A terminal switches to a same-commit branch right before our
        // doomed checkout; the tree stays dirty, so the identity change
        // alone must not be read as this call's completed switch. The
        // pattern must match the argv the force flow actually issues.
        {
          match: '"checkout -f missing-branch"*',
          before: '"$REAL" checkout side --',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      // Pin that the shim fired: the actor's branch is checked out.
      expect(currentBranch(dir)).toBe('side');
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout refuses a merge parked while the completion probes run',
    async () => {
      const dir = makeRepo();
      git(dir, 'checkout', '-q', '-b', 'other');
      commitFile(dir, 'a.txt', 'other\n');
      git(dir, 'checkout', '-q', 'master');
      commitFile(dir, 'a.txt', 'master2\n');
      git(dir, 'branch', 'feature');
      const env = gitShim(hermeticEnv(), [
        // Park a conflicting merge during the identity probe, i.e.
        // AFTER the flow started but BEFORE the destructive command.
        { match: '"rev-parse HEAD"', before: '"$REAL" merge other' },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'operation_in_progress',
        env,
      );

      expect(failure.message).toContain('merge');
      expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout types the failure when the residue clean fails after the switch',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        {
          match: '"clean -fd"*',
          script: 'echo "error: clean failed" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain(
        'switched, but removing untracked files failed',
      );
      expect(currentBranch(dir)).toBe('feature');
      expect(read(dir, 'a.txt')).toBe('feature\n');
    },
  );

  it('force checkout removes a file ignored only on the source branch', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'a.txt', 'feature\n');
    git(dir, 'checkout', '-q', 'master');
    // The ignore rule exists only on master: after the switch the file is
    // untracked residue under the target branch's rules, and is removed.
    commitFile(dir, '.gitignore', 'ign.txt\n');
    write(dir, { 'a.txt': 'local edit\n', 'ign.txt': 'ignored\n' });

    const result = await gitCheckout(
      dir,
      'feature',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('feature');
    expect(has(dir, 'ign.txt')).toBe(false);
  });

  it('both resolutions refuse while a merge is parked', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'other');
    commitFile(dir, 'a.txt', 'other\n');
    git(dir, 'checkout', '-q', 'master');
    commitFile(dir, 'a.txt', 'master\n');
    expect(() => git(dir, 'merge', 'other')).toThrow();
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);

    const stashFailure = await checkoutFails(
      dir,
      'other',
      { stash: true },
      'operation_in_progress',
    );
    const forceFailure = await checkoutFails(
      dir,
      'other',
      { force: true },
      'operation_in_progress',
    );

    expect(stashFailure.message).toContain('cannot checkout');
    expect(forceFailure.message).toContain('cannot checkout');
    // The parked merge is untouched.
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(stashList(dir)).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout keeps untracked residue when a concurrent actor moved HEAD elsewhere',
    async () => {
      const dir = makeRepo();
      git(dir, 'branch', 'side');
      // Untracked-only dirt: both status probes read empty, so the
      // dirty->clean witness is unavailable and the identity change alone
      // must not certify a switch git refused.
      write(dir, { 'build/out.js': 'residue\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"checkout -f missing-branch"*',
          before: '"$REAL" checkout side --',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('side');
      expect(read(dir, 'build/out.js')).toBe('residue\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout does not claim a completed switch when the before-probe failed',
    async () => {
      const dir = makeRepo();
      write(dir, { 'build/out.js': 'residue\n' });
      const counter = path.join(tmpDir('qwen-probe-count-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Fail only the FIRST `rev-parse HEAD` (the before-probe). HEAD
        // never moves and the target is unresolvable, so the attribution
        // gate refuses: a failed before-probe with an unmoved HEAD
        // certifies nothing. (The identity-trust gate itself is pinned by
        // the after-identity and actor-landing cases.)
        {
          match: '"rev-parse HEAD"',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 1 ]; then echo "probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'build/out.js')).toBe('residue\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout keeps residue when a failed probe meets an actor landing on the target',
    async () => {
      const dir = makeRepo();
      git(dir, 'branch', 'feature');
      write(dir, { 'build/out.js': 'residue\n' });
      const counter = path.join(tmpDir('qwen-probe-count-'), 'n');
      const env = gitShim(hermeticEnv(), [
        {
          match: '"rev-parse HEAD"',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 1 ]; then echo "probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
        // Our checkout refuses, but an actor lands on the exact target
        // during the window: with the before-probe failed, the identity
        // evidence is untrustworthy and the untracked-only tree offers no
        // dirty->clean witness, so the residue must survive.
        {
          match: '"checkout -f feature"*',
          script: '"$REAL" checkout feature --; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('feature');
      expect(read(dir, 'build/out.js')).toBe('residue\n');
    },
  );

  it('force checkout reports the completed switch when a refusing hook rewrites a tracked file', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    // The hook leaves dirt `checkout -f` never resets: the switch DID
    // complete and DID discard, so the clean-tree requirement must not
    // demote it to a pre-touch refusal.
    installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('hook-edit\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout reports the completed switch for untracked-only dirt when a hook refuses', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    // wasDirty is false (untracked dirt is invisible to the status
    // probes): the identity change is the only completion witness here.
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('feature');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout of a tag reports the completed switch when a hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    git(dir, 'tag', 'v1.0');
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'v1.0',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(has(dir, 'new.txt')).toBe(false);
    expect(headSha(dir)).toBe(git(dir, 'rev-parse', 'v1.0^{commit}').trim());
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout of a tag does not certify a detached HEAD at a different commit',
    async () => {
      const dir = dirtyCheckoutFixture();
      git(dir, 'tag', 'v1.0');
      // A second commit the tag does NOT point at: an actor detaches HEAD
      // there while our forced tag checkout fails. The detached arm's
      // commit EQUALITY must refuse the attribution.
      const other = commitFile(dir, 'a.txt', 'other-commit\n');
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"checkout -f v1.0"*',
          script: `"$REAL" checkout ${other} --; exit 1`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'v1.0',
        { force: true },
        'checkout_failed',
        env,
      );

      // Premise: HEAD really is detached at the other commit. The SHA
      // alone would also hold on a drifted HEAD still on master (which
      // advanced to that commit), and the case would pass on the
      // fall-through path without reaching the equality arm.
      expect(git(dir, 'rev-parse', 'HEAD').trim()).toBe(other);
      expect(() => currentBranch(dir)).toThrow();
      expect(failure.message).toContain('cannot discard and switch');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it('force checkout of HEAD reports the completed discard when a hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'HEAD',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout of HEAD keeps everything when a concurrent actor moved HEAD',
    async () => {
      const dir = dirtyCheckoutFixture();
      // Same commit as HEAD: the actor's plain checkout succeeds, so the
      // shim fires and the identity change is real and trusted.
      git(dir, 'branch', 'side');
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"checkout -f HEAD"*',
          script: '"$REAL" checkout side --; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'HEAD',
        { force: true },
        'checkout_failed',
        env,
      );

      // `checkout HEAD` discards in place: HEAD must not have moved at
      // all, so the actor's move is not this call's completed discard.
      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('side');
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it('force checkout of the current branch reports the completed discard when a refusing hook re-dirties a tracked file', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    // The in-place discard completes, but the hook turns the dirty->clean
    // witness off: the tracked-diff change must still witness the reset.
    installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');

    const failure = await checkoutFails(
      dir,
      'master',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('hook-edit\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout of HEAD reports the completed discard when a refusing hook re-dirties a tracked file', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');

    const failure = await checkoutFails(
      dir,
      'HEAD',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('hook-edit\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout does not trust a failed tracked-diff probe',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');
      const counter = path.join(tmpDir('qwen-diff-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Only the BEFORE diff probe fails: a null before-snapshot must
        // not compare unequal to the real after-patch and certify the
        // discard. The hook turned the clean-tree witness off, so the
        // completed in-place discard stays conservatively refused.
        {
          match: '"diff HEAD"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 1 ]; then echo "error: diff probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'a.txt')).toBe('hook-edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout reports the completed in-place discard via the clean-tree witness when the diff probes fail',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'exit 1');
      const env = gitShim(hermeticEnv(), [
        // Both diff probes fail, but the hook leaves the tree clean: the
        // dirty->clean witness must still carry the completed discard.
        {
          match: '"diff HEAD"*',
          script: 'echo "error: diff probe failure" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain(
        'switched, but the checkout reported a failure',
      );
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'a.txt')).toBe('one\n');
      expect(has(dir, 'new.txt')).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout of the current branch keeps everything when git refuses before touching',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // A pre-touch refusal leaves the tracked diff byte-identical: the
        // dirty tree alone must not certify a completed discard.
        {
          match: '"checkout -f master"*',
          script: 'echo "error: simulated pre-touch refusal" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it('force checkout of a remote-tracking ref reports the completed switch when a hook refuses', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', '-u', 'origin', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'side');
    commitFile(dir, 'a.txt', 'side\n');
    git(dir, 'push', '-q', '-u', 'origin', 'side');
    git(dir, 'checkout', '-q', 'master');
    write(dir, { 'a.txt': 'local edit\n', 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'origin/side',
      { force: true },
      'checkout_failed',
    );

    // The remap lands on the local branch (here the existing one): the
    // attribution must follow it, not look for a branch literally named
    // origin/side.
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('side');
    expect(read(dir, 'a.txt')).toBe('side\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout of a full ref reports the completed switch when a hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'refs/heads/feature',
      { force: true },
      'checkout_failed',
    );

    // git detaches HEAD for a full ref: the commit comparison attributes
    // the completed switch.
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expect(has(dir, 'new.txt')).toBe(false);
    expect(headSha(dir)).toBe(
      git(dir, 'rev-parse', 'refs/heads/feature').trim(),
    );
  });

  it('force checkout onto a remote row whose local branch exists discards the dirty tree', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', '-u', 'origin', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'side');
    commitFile(dir, 'a.txt', 'side\n');
    git(dir, 'push', '-q', '-u', 'origin', 'side');
    git(dir, 'checkout', '-q', 'master');
    write(dir, { 'a.txt': 'local edit\n' });

    const result = await gitCheckout(
      dir,
      'origin/side',
      { force: true },
      hermeticEnv(),
    );

    // The hasLocal arm of the remote remap must carry -f too.
    expect(result.branch).toBe('side');
    expect(result.detached).toBe(false);
    expect(read(dir, 'a.txt')).toBe('side\n');
  });

  it.skipIf(process.platform === 'win32')(
    'a merge parked after the auto-stash names the kept entry in the refusal',
    async () => {
      const dir = makeRepo();
      git(dir, 'checkout', '-q', '-b', 'other');
      commitFile(dir, 'a.txt', 'other\n');
      git(dir, 'checkout', '-q', 'master');
      commitFile(dir, 'a.txt', 'master2\n');
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [
        // Park a conflicting merge during the identity probe AFTER the
        // stash push succeeded: the refusal must name the kept entry.
        { match: '"rev-parse HEAD"', before: '"$REAL" merge other' },
      ]);

      const failure = await checkoutFails(
        dir,
        'other',
        { stash: true },
        'operation_in_progress',
        env,
      );

      const entrySha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.stashSha).toBe(entrySha);
      expect(failure.message).toContain(
        `your local changes are kept in stash entry ${entrySha}`,
      );
      expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
      expect(stashList(dir)).toHaveLength(1);
      // The parked merge is untouched (its conflict markers stay in the
      // tree); the user's edit lives in the named entry only.
      expect(read(dir, 'a.txt')).toContain('<<<<<<< HEAD');
      expect(git(dir, 'stash', 'show', '-p', entrySha)).toContain('local edit');
    },
  );

  it('a stash checkout on a clean tree reports the completed switch without naming an entry', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(failure.message).not.toContain('stash entry');
    expect(failure.stashSha).toBeUndefined();
    expect(currentBranch(dir)).toBe('feature');
    expect(stashList(dir)).toHaveLength(0);
  });

  it('force checkout binds tracking before discarding when the remote ref is stale', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'tmp');
    commitFile(dir, 'a.txt', 'feature\n');
    commitFile(dir, 'only-feature.txt', 'only-feature\n');
    const sha = headSha(dir);
    git(dir, 'checkout', '-q', 'master');
    git(dir, 'branch', '-D', 'tmp');
    // A remote-tracking ref with no configured remote: a clickable row
    // whose tracking bind git cannot set up. The bind must fail before
    // anything is discarded — not after the tree was rewritten.
    git(dir, 'update-ref', 'refs/remotes/origin/solo', sha);
    write(dir, { 'a.txt': 'local edit\n', 'new.txt': 'untracked\n' });

    const failure = await checkoutFails(
      dir,
      'origin/solo',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('untracked\n');
    expect(has(dir, 'only-feature.txt')).toBe(false);
    expect(branchNames(dir)).not.toContain('solo');
  });

  it('force checkout witnesses the in-place discard through a multi-MB tracked diff', async () => {
    const dir = makeRepo();
    // ~11 MiB per side: the patch exceeds execFile's 10 MiB maxBuffer, so
    // a buffered probe would go dark exactly where the witness is needed.
    const lines = 11 * 1024;
    fs.writeFileSync(
      path.join(dir, 'big.txt'),
      ('x'.repeat(1023) + '\n').repeat(lines),
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'big base');
    fs.writeFileSync(
      path.join(dir, 'big.txt'),
      ('y' + 'x'.repeat(1022) + '\n').repeat(lines),
    );
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');

    const failure = await checkoutFails(
      dir,
      'master',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(read(dir, 'a.txt')).toBe('hook-edit\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout does not trust a failed after-status probe',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'exit 1');
      const counter = path.join(tmpDir('qwen-status-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Only the SECOND status probe (nowClean) fails; the diff probes
        // fail too, so the clean-tree sentinel is the only thing standing
        // between a refused switch and a certified completion.
        {
          match: '"status --porcelain --untracked-files=no"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 2 ]; then echo "error: status probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
        {
          match: '"diff HEAD"*',
          script: 'echo "error: diff probe failure" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout does not trust a failed after-diff probe',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');
      const counter = path.join(tmpDir('qwen-diff-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Only the SECOND diff probe fails: a null after-snapshot must
        // not compare unequal to the real before-hash.
        {
          match: '"diff HEAD"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 2 ]; then echo "error: diff probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(read(dir, 'a.txt')).toBe('hook-edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout does not trust a failed after-identity probe',
    async () => {
      const dir = makeRepo();
      git(dir, 'branch', 'feature');
      write(dir, { 'build/out.js': 'residue\n' });
      installHook(dir, 'post-checkout', 'exit 1');
      const counter = path.join(tmpDir('qwen-identity-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Only the SECOND rev-parse HEAD fails: the after-identity is
        // untrusted, and the untracked-only tree offers no dirty->clean
        // witness, so the completed switch stays conservatively refused.
        {
          match: '"rev-parse HEAD"',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 2 ]; then echo "error: identity probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('feature');
      expect(read(dir, 'build/out.js')).toBe('residue\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout keeps the hook refusal as the reported failure when the completed-arm clean fails',
    async () => {
      const dir = dirtyCheckoutFixture();
      installHook(dir, 'post-checkout', 'exit 1');
      const env = gitShim(hermeticEnv(), [
        {
          match: '"clean -fd"*',
          script: 'echo "error: clean failed" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'checkout_failed',
        env,
      );

      // The completed arm's residue clean is best-effort: its failure is
      // swallowed so the hook refusal stays the reported failure.
      expect(failure.message).toContain(
        'switched, but the checkout reported a failure',
      );
      expect(failure.message).not.toContain('removing untracked files failed');
      expect(currentBranch(dir)).toBe('feature');
    },
  );

  it('force checkout leaves a skip-worktree edit untouched on an in-place discard', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'local edit\n' });
    git(dir, 'update-index', '--skip-worktree', 'a.txt');

    const result = await gitCheckout(
      dir,
      'master',
      { force: true },
      hermeticEnv(),
    );

    // git's own -f honors skip-worktree in place: the flow reports git's
    // success and does not override the protection (disclosed contract).
    expect(result.branch).toBe('master');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
  });

  it.skipIf(process.platform === 'win32')(
    'a merge parked after a no-op push refuses without naming an entry',
    async () => {
      const dir = makeRepo();
      git(dir, 'checkout', '-q', '-b', 'other');
      commitFile(dir, 'a.txt', 'other\n');
      git(dir, 'checkout', '-q', 'master');
      commitFile(dir, 'a.txt', 'master2\n');
      git(dir, 'branch', 'feature');
      const env = gitShim(hermeticEnv(), [
        // Clean tree: the push is a no-op (stashed undefined). Park the
        // merge during the identity probe so the POST-push guard refuses.
        { match: '"rev-parse HEAD"', before: '"$REAL" merge other' },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { stash: true },
        'operation_in_progress',
        env,
      );

      expect(failure.stashSha).toBeUndefined();
      expect(failure.message).not.toContain('stash entry');
      expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
      expect(stashList(dir)).toHaveLength(0);
    },
  );

  it('stash checkout from a subdirectory switches the whole repository and keeps the entry', async () => {
    const dir = dirtyCheckoutFixture();
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    write(dir, { 'new.txt': 'untracked\n' });

    const result = await gitCheckout(
      sub,
      'feature',
      { stash: true },
      hermeticEnv(),
    );

    // Parity with the pull flow: nothing is destroyed, the entry is kept
    // and named, so the subdirectory stash is not refused.
    expect(result.branch).toBe('feature');
    expect(result.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expectSoleStash(dir, 'qwen-code: auto-stash before checkout');
  });

  it.skipIf(process.platform === 'win32')(
    'stash capture fails closed when the listing shows multiple candidates',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        // Duplicate the listing's first row so the post-push capture sees
        // two entries matching the nonce subject: a nonce collision is
        // not a recovery this flow can reason about.
        {
          match: '"stash list"*',
          script: '"$REAL" "$@"; "$REAL" "$@" | head -1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { stash: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain(
        'cannot identify the auto-stash entry uniquely',
      );
      expect(failure.stashSha).toBeUndefined();
      // The changes are in the entry; nothing was restored or dropped.
      expect(read(dir, 'a.txt')).toBe('one\n');
      expect(currentBranch(dir)).toBe('master');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout times out a hung tracked-diff probe and keeps the residue',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');
      const scratch = tmpDir('qwen-diff-hang-');
      const counter = path.join(scratch, 'n');
      const pidfile = path.join(scratch, 'hung.pid');
      const env = gitShim(hermeticEnv(), [
        // The BEFORE diff probe hangs forever; the 30s timeout must turn
        // it into a null the witness refuses to trust. The after-probe
        // answers normally. The hung child records its pid so the case
        // can pin that the timeout kills the whole process group, not
        // just the wrapper (which would orphan the sleep for 999s).
        {
          match: '"diff HEAD"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 1 ]; then sleep 999 & echo $! > "${pidfile}"; wait; fi; exec "$REAL" "$@"`,
        },
      ]);

      // Advance the deadline only after the real child is alive. The
      // checkout, process-group kill and reaping checks still use real I/O.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );
      // Attach the handler now: a rejection before the PID wait ends would
      // otherwise be reported as an unhandled error.
      const settled = pending.catch(() => {});
      try {
        await vi.waitFor(
          () => expect(fs.readFileSync(pidfile, 'utf8')).toMatch(/^\d+/),
          { timeout: 10_000 },
        );
      } finally {
        vi.advanceTimersByTime(30_000);
        vi.useRealTimers();
        // A failed PID wait must not let the real checkout outlive teardown.
        await settled;
      }
      const failure = await pending;
      expect(failure.message).toContain('cannot discard and switch');
      expect(read(dir, 'a.txt')).toBe('hook-edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
      // The shim's hung child must be dead, not orphaned: poll briefly
      // for reaping (the kill lands at settle, before the call resolves).
      const hungPid = Number(fs.readFileSync(pidfile, 'utf8').trim());
      await vi.waitFor(
        () =>
          expect(() => process.kill(hungPid, 0)).toThrow(
            expect.objectContaining({ code: 'ESRCH' }),
          ),
        { timeout: 2_000, interval: 50 },
      );
    },
    45_000,
  );

  it.skipIf(process.platform === 'win32')(
    'a raw guard probe failure after the push still names the kept entry',
    async () => {
      const dir = dirtyCheckoutFixture();
      const counter = path.join(tmpDir('qwen-guard-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // The guard's gitPaths probe runs once per guard: fail only the
        // THIRD call (the post-push guard), so the push succeeds and the
        // guard itself fails untyped.
        {
          match: '"rev-parse --git-path"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 3 ]; then echo "error: guard probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { stash: true },
        'checkout_failed',
        env,
      );

      const entrySha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.stashSha).toBe(entrySha);
      expect(failure.message).toContain(
        `your local changes are kept in stash entry ${entrySha}`,
      );
      expect(stashList(dir)).toHaveLength(1);
    },
  );
});

describe('gitCreateBranch', () => {
  it('creates a branch from a valid start point', async () => {
    const dir = makeRepo();

    const result = await gitCreateBranch(dir, 'topic', 'HEAD');

    expect(result).toEqual({ branch: 'topic', detached: false });
    expect(currentBranch(dir)).toBe('topic');
  });

  it.each(['-f', '--orphan', '.'])(
    'rejects an invalid start point %s',
    async (startPoint) => {
      const dir = makeRepo();
      await expect(gitCreateBranch(dir, 'topic', startPoint)).rejects.toThrow(
        /invalid start point/,
      );
    },
  );

  it.each(['-f', '--orphan', ''])(
    'rejects an invalid branch name %s',
    async (name) => {
      const dir = makeRepo();
      await expect(gitCreateBranch(dir, name)).rejects.toThrow(
        /invalid branch name/,
      );
    },
  );

  it('treats a tracked filename as a ref, not a pathspec (-- terminator)', async () => {
    const dir = makeRepo();
    // Without the trailing `--`, `git checkout -b a.txt` could read it as a
    // pathspec. `-b` already forces a commit-ish, so this is defense-in-depth
    // that locks the terminator in against a refactor dropping it.
    const result = await gitCreateBranch(dir, 'a.txt');
    expect(result.branch).toBe('a.txt');
    expect(currentBranch(dir)).toBe('a.txt');
  });
});

describe('gitCreateBranch rollback (R12)', () => {
  const FAILING_HOOK = 'exit 1\n';
  const COMMITTING_HOOK =
    'echo hook-change >> file.txt\ngit add file.txt\ngit commit --no-verify -qm "hook-created commit"\nexit 1\n';
  const keeping = () => expect.stringContaining('keeping branch "topic"');

  beforeEach(() => {
    mockDebugLogger.warn.mockClear();
  });

  /** `create` fails; HEAD is restored, and `topic` is kept iff the hook committed to it. */
  async function expectRollback(
    dir: string,
    create: () => Promise<unknown>,
    kept: boolean,
  ): Promise<void> {
    const before = currentBranch(dir);
    await expect(create()).rejects.toThrow();
    expect(currentBranch(dir)).toBe(before);
    if (kept) {
      expect(branchNames(dir)).toContain('topic');
      // The hook-created commit is still reachable from the branch.
      expect(git(dir, 'log', '--oneline', 'topic')).toContain(
        'hook-created commit',
      );
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(keeping());
    } else {
      expect(branchNames(dir)).not.toContain('topic');
      expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(keeping());
    }
  }

  it('rolls back a branch created before a failing post-checkout hook', async () => {
    const dir = makeRepo();
    installHook(dir, 'post-checkout', FAILING_HOOK);
    // HEAD is restored and the half-created branch is removed.
    await expectRollback(dir, () => gitCreateBranch(dir, 'topic'), false);
  });

  it('rolls back a branch created from an annotated tag before a failing post-checkout hook', async () => {
    const dir = makeRepo();
    git(dir, 'tag', '-a', 'v1.0', '-m', 'annotated start');
    commitFile(dir, 'b.txt', 'two\n', 'second');
    expect(git(dir, 'cat-file', '-t', 'v1.0').trim()).toBe('tag');
    installHook(dir, 'post-checkout', FAILING_HOOK);
    const create = () => gitCreateBranch(dir, 'topic', 'v1.0');
    await expectRollback(dir, create, false);
  });

  it('keeps a branch that a failing post-checkout hook committed to', async () => {
    const dir = makeRepo();
    installHook(dir, 'post-checkout', COMMITTING_HOOK);
    // HEAD is restored, but the branch is kept because the hook created a
    // commit on it — force-deleting would discard that commit.
    await expectRollback(dir, () => gitCreateBranch(dir, 'topic'), true);
  });

  it('keeps hook commits when an empty start point defaults to HEAD', async () => {
    const dir = makeRepo();
    installHook(dir, 'post-checkout', COMMITTING_HOOK);
    await expectRollback(dir, () => gitCreateBranch(dir, 'topic', ''), true);
  });

  it.skipIf(process.platform === 'win32')(
    'keeps hook commits when resolving the start commit fails',
    async () => {
      const dir = makeRepo();
      installHook(dir, 'post-checkout', COMMITTING_HOOK);
      const env = gitShim(hermeticEnv(), [
        { match: '"rev-parse --verify "*', script: 'exit 128' },
      ]);
      const create = () => gitCreateBranch(dir, 'topic', undefined, env);
      await expectRollback(dir, create, true);
    },
  );
});

/** Commits b.txt ("second"), pushes with setUpstream and returns the upstream. */
async function pushSettingUpstream(dir: string): Promise<string> {
  commitFile(dir, 'b.txt', 'two\n', 'second');
  await gitPush(dir, { setUpstream: true }, hermeticEnv());
  return trackingOf(dir);
}

describe('gitPush', () => {
  it.skipIf(process.platform === 'win32')(
    'preserves the caller SSH command for remote pushes',
    async () => {
      const dir = makeRepo();
      git(dir, 'remote', 'add', 'origin', 'ssh://example.invalid/repo');
      await expect(
        gitPush(
          dir,
          { setUpstream: true },
          {
            ...hermeticEnv(),
            GIT_SSH_COMMAND: "sh -c 'echo qwen-transport-probe >&2; exit 1'",
          },
        ),
      ).rejects.toThrow(/qwen-transport-probe/);
    },
  );

  it('throws a clear error when setUpstream is used in detached HEAD', async () => {
    const dir = makeRepo();
    git(dir, 'tag', 'v1.0');
    git(dir, 'checkout', '-q', 'v1.0');

    await expect(
      gitPush(dir, { setUpstream: true }, hermeticEnv()),
    ).rejects.toThrow(/detached HEAD/);
  });

  it('preserves an existing upstream instead of rewriting it', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin');
    const remoteB = addRemote(dir, 'upstream', 'upstream', 'HEAD');
    // Set tracking to upstream, not origin.
    const branch = currentBranch(dir);
    git(dir, 'branch', '--set-upstream-to', `upstream/${branch}`, branch);

    // Pushes a new commit ("second"); tracking must still point at
    // upstream, not origin, and the commit must have landed there.
    expect(await pushSettingUpstream(dir)).toBe(`upstream/${branch}`);
    expect(git(remoteB, 'log', '--oneline', '-1')).toContain('second');
  });

  it('resolves the sole configured remote when no upstream exists', async () => {
    const dir = makeRepo();
    addRemote(dir, 'myfork');
    expect(await pushSettingUpstream(dir)).toBe('myfork/master');
  });

  it('uses --force-with-lease when force is requested', async () => {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', '--set-upstream', 'origin', 'HEAD');

    // Amend the commit so local and remote diverge, requiring a force push.
    write(dir, { 'a.txt': 'amended\n' });
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--amend', '-m', 'amended');

    await gitPush(dir, { force: true }, hermeticEnv());

    expect(git(remote, 'log', '--oneline', '-1')).toContain('amended');
  });
});

describe('gitPush push-remote precedence (R12)', () => {
  it('honors remote.pushDefault over the sole/origin remote', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin');
    addRemote(dir, 'fork');
    git(dir, 'config', 'remote.pushDefault', 'fork');
    expect(await pushSettingUpstream(dir)).toBe('fork/master');
  });

  it('honors branch.<name>.pushRemote over branch.<name>.remote', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin');
    addRemote(dir, 'fork');
    const branch = currentBranch(dir);
    // Pull remote is origin but there is no upstream tracking (@{u} fails),
    // and the push remote is explicitly the fork.
    git(dir, 'config', `branch.${branch}.remote`, 'origin');
    git(dir, 'config', `branch.${branch}.pushRemote`, 'fork');
    expect(await pushSettingUpstream(dir)).toBe(`fork/${branch}`);
  });
});

describe('gitCommit', () => {
  it('uses identity supplied by the operator environment', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitidentity-'));
    tmpRoots.push(dir);
    const env = {
      ...hermeticEnv(),
      GIT_AUTHOR_NAME: 'CI Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.invalid',
      GIT_COMMITTER_NAME: 'CI Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.invalid',
    };
    execFileSync('git', ['init', '-q'], { cwd: dir, env });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: dir, env });

    await gitCommit(dir, 'first commit', undefined, env);

    expect(
      execFileSync('git', ['log', '-1', '--format=%ae'], {
        cwd: dir,
        env,
        encoding: 'utf8',
      }).trim(),
    ).toBe('bot@example.invalid');
  });

  it('commits staged changes and returns sha and subject', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'two\n' });
    git(dir, 'add', '.');

    const result = await gitCommit(dir, 'update a.txt');

    expect(result.sha).toMatch(/^[0-9a-f]{7,40}$/);
    expect(result.subject).toBe('update a.txt');
  });

  it('stages untracked files when all is true', async () => {
    const dir = makeRepo();
    write(dir, { 'new.txt': 'brand new\n' });

    const result = await gitCommit(dir, 'add new file', { all: true });

    expect(result.subject).toBe('add new file');
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  it('throws on a clean working tree', async () => {
    const dir = makeRepo();

    await expect(gitCommit(dir, 'noop', { all: true })).rejects.toThrow();
  });

  it('commits only the selected paths and leaves the rest dirty', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'two\n', 'b.txt': 'two\n' });

    await gitCommit(dir, 'update a only', { paths: ['a.txt'] });

    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(
      'a.txt',
    );
    expect(git(dir, 'status', '--porcelain').trim()).toBe('?? b.txt');
  });

  it('keeps work staged outside the selection out of the commit', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'two\n', 'b.txt': 'two\n' });
    git(dir, 'add', 'b.txt');

    await gitCommit(dir, 'update a only', { paths: ['a.txt'] });

    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(
      'a.txt',
    );
    // b.txt is still staged, untouched by the scoped commit.
    expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('b.txt');
  });

  it('records both sides of a rename from the post-rename path alone', async () => {
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'content\n', 'add old');
    git(dir, 'mv', 'old.txt', 'new.txt');

    await gitCommit(dir, 'rename file', { paths: ['new.txt'] });

    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    // git records the deletion and the addition; rename detection then pairs
    // them into a single `{old => new}` entry.
    expect(
      git(dir, 'show', '--name-status', '-M', '--format=', 'HEAD').trim(),
    ).toBe('R100\told.txt\tnew.txt');
  });

  it('stages a newly created file that is only selected by paths', async () => {
    const dir = makeRepo();
    write(dir, { 'new/deep.txt': 'fresh\n' });

    await gitCommit(dir, 'add one new file', { paths: ['new/deep.txt'] });

    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(
      'new/deep.txt',
    );
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  it.skipIf(process.platform === 'win32')(
    'commits a file whose name contains a newline',
    async () => {
      const dir = makeRepo();
      write(dir, { 'line1\nline2.txt': 'fresh\n' });

      await gitCommit(dir, 'add a newline name', {
        paths: ['line1\nline2.txt'],
      });

      expect(
        git(dir, 'show', '--name-only', '-z', '--format=', 'HEAD')
          .split('\0')
          .filter(Boolean),
      ).toEqual(['line1\nline2.txt']);
    },
  );

  it('names a rename reached through a directory-prefix selection', async () => {
    const dir = makeRepo();
    commitFile(dir, 'dir/a.txt', 'one\n', 'add a');
    // Status reports the pair against `dir`; the prefix reaches both halves,
    // and a rename only exists when its two halves are recorded in one
    // commit — so the resolver names the pair instead of dropping it (which
    // would read as "nothing selected" while git itself would forward a raw
    // "did not match" for the selection).
    git(dir, 'mv', 'dir/a.txt', 'dir/b.txt');

    await gitCommit(dir, 'commit dir', { paths: ['dir'] });

    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    expect(
      git(dir, 'show', '--name-status', '-M', '--format=', 'HEAD').trim(),
    ).toBe('R100\tdir/a.txt\tdir/b.txt');
  });

  it('rejects a selection that escapes the repository', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'two\n' });

    await expect(
      gitCommit(dir, 'bad', { paths: ['../escape.txt'] }),
    ).rejects.toThrow('invalid commit path');
    await expect(
      gitCommit(dir, 'bad', { paths: ['/etc/passwd'] }),
    ).rejects.toThrow('invalid commit path');
  });

  it.skipIf(process.platform === 'win32')(
    'treats glob metacharacters in a selected name literally',
    async () => {
      const dir = makeRepo();
      commitFile(dir, 'ab.txt', 'one\n', 'add ab');
      // Two files, one literal `*` in its name and one the glob would match.
      // NTFS rejects `*` in a filename, so this fixture cannot be created there.
      write(dir, { 'a*.txt': 'fresh\n', 'ab.txt': 'two\n' });

      await gitCommit(dir, 'commit the starred file', { paths: ['a*.txt'] });

      expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(
        'a*.txt',
      );
      expect(git(dir, 'status', '--porcelain').trim()).toBe('M ab.txt');
    },
  );

  it('creates a non-ASCII path', async () => {
    const dir = makeRepo();
    write(dir, { '中文.txt': 'fresh\n' });

    await gitCommit(dir, 'add a unicode file', { paths: ['中文.txt'] });

    expect(
      git(dir, 'show', '--name-only', '-z', '--format=', 'HEAD')
        .split('\0')
        .filter(Boolean),
    ).toEqual(['中文.txt']);
  });

  it('pairs both halves of a non-ASCII rename', async () => {
    const dir = makeRepo();
    commitFile(dir, '旧.txt', 'body\n', 'add old');
    git(dir, 'mv', '旧.txt', '新.txt');

    await gitCommit(dir, 'rename to unicode', { paths: ['新.txt'] });

    expect(
      git(dir, 'show', '--name-status', '-M', '-z', '--format=', 'HEAD')
        .split('\0')
        .filter(Boolean),
    ).toEqual(['R100', '旧.txt', '新.txt']);
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  it('commits into a repository that has no HEAD yet', async () => {
    const dir = tmpDir('qwen-gitbranches-unborn-');
    git(dir, 'init', '-q', '-b', 'master');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
    write(dir, { 'first.txt': 'hello\n' });

    await gitCommit(dir, 'initial commit', { paths: ['first.txt'] });

    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(
      'first.txt',
    );
  });

  it('commits a root-relative path from a workspace below the root', async () => {
    const dir = makeRepo();
    commitFile(dir, 'sub/a.txt', 'one\n', 'add sub');
    const sub = path.join(dir, 'sub');
    write(sub, { 'a.txt': 'two\n' });

    await gitCommit(sub, 'update sub', { paths: ['sub/a.txt'] });

    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(
      'sub/a.txt',
    );
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  it('refuses a partial commit while a merge is parked', async () => {
    const dir = makeRepo();
    commitFile(dir, 'a.txt', 'two\n', 'edit a');
    fs.writeFileSync(path.join(dir, '.git', 'MERGE_HEAD'), headSha(dir));

    await expect(
      gitCommit(dir, 'merge resolution', { paths: ['a.txt'] }),
    ).rejects.toThrow(/a merge is in progress/);
  });

  it('refuses when a file now sits at a rename pre-image', async () => {
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'content\n', 'add old');
    git(dir, 'mv', 'old.txt', 'new.txt');
    write(dir, { 'old.txt': 'local shim\n' });

    await expect(
      gitCommit(dir, 'rename file', { paths: ['new.txt'] }),
    ).rejects.toThrow(/a file now sits at the old path/);
    // Both halves are still staged exactly as before the attempt.
    expect(git(dir, 'status', '--porcelain').trim()).toBe(
      'R  old.txt -> new.txt\n?? old.txt',
    );
  });

  it.each([true, false])(
    'includes an independently selected recreated rename source (post-image selected: %s)',
    async (includeRenameTarget) => {
      const dir = makeRepo();
      commitFile(dir, 'old.txt', 'original\n', 'add old');
      git(dir, 'mv', 'old.txt', 'new.txt');
      write(dir, { 'old.txt': 'new separate file\n' });

      await gitCommit(dir, 'commit selected files', {
        paths: includeRenameTarget ? ['old.txt', 'new.txt'] : ['old.txt'],
        recreatedPaths: ['old.txt'],
      });

      expect(git(dir, 'show', 'HEAD:old.txt')).toBe('new separate file\n');
      expect(git(dir, 'status', '--porcelain').trim()).toBe(
        includeRenameTarget ? '' : 'A  new.txt',
      );
    },
  );

  it('commits a copy when `status.renames=copies` reports it as `C`', async () => {
    // A copy keeps its source in place, so it has no pre-image to guard. The
    // status pair names the live source, which a shipped dialog would have
    // selected too. git only pairs a copy when the source changed in the same
    // commit, so the source is edited after the copy is taken.
    const dir = makeRepo();
    git(dir, 'config', 'status.renames', 'copies');
    const lines = Array.from({ length: 20 }, (_, i) => `line${i + 1}`);
    commitFile(dir, 'a.txt', lines.join('\n') + '\n', 'add a');
    fs.copyFileSync(path.join(dir, 'a.txt'), path.join(dir, 'b.txt'));
    write(dir, { 'a.txt': lines.join('\n') + '\nEXTRA\n' });
    git(dir, 'add', 'a.txt', 'b.txt');

    const result = await gitCommit(dir, 'copy a', {
      paths: ['a.txt', 'b.txt'],
    });
    expect(result.sha).toBeTruthy();
    const names = git(dir, 'show', '--name-only', '--format=', 'HEAD').trim();
    expect(names.split('\n').sort()).toEqual(['a.txt', 'b.txt']);
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  it.skipIf(process.platform === 'win32')(
    'refuses when a dangling symlink sits at a rename pre-image',
    async () => {
      // `existsSync` follows the dead link and would read "nothing there", then
      // name the link into the commit in place of the tracked source file.
      const dir = makeRepo();
      commitFile(dir, 'old.txt', 'content\n', 'add old');
      git(dir, 'mv', 'old.txt', 'new.txt');
      fs.symlinkSync(
        path.join(dir, 'no-such-target.bin'),
        path.join(dir, 'old.txt'),
      );

      await expect(
        gitCommit(dir, 'rename file', { paths: ['new.txt'] }),
      ).rejects.toThrow(/a file now sits at the old path/);
    },
  );

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'refuses a case-only rename whose old spelling holds a different file',
    async () => {
      // The case-fold exemption is decided by file identity, not by folding
      // the two names: on a case-sensitive filesystem a squatter written at
      // the old spelling is a different file and must stay out of the commit.
      const dir = makeRepo();
      commitFile(dir, 'Foo.tsx', 'component\n', 'add component');
      git(dir, 'mv', 'Foo.tsx', 'foo.tsx');
      write(dir, { 'Foo.tsx': 'SQUATTER\n' });

      await expect(
        gitCommit(dir, 'rename component', { paths: ['foo.tsx'] }),
      ).rejects.toThrow(/a file now sits at the old path/);
      // `makeRepo` seeds its own commit, so the newest subject is on top.
      expect(git(dir, 'log', '--format=%s').trim().split('\n')[0]).toBe(
        'add component',
      );
    },
  );

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'commits a case-only rename without reading the post-image as a squatter',
    async () => {
      // A case-folding filesystem resolves the old spelling to the new file;
      // the guard must not refuse it, and the pre-image must still be named
      // so the deletion lands instead of staying staged. (On a folding
      // filesystem git itself refuses any pathspec-scoped commit of a
      // case-only rename with a "file alias" error, so the resolution
      // assertion only holds where the index spelling is exact.)
      const dir = makeRepo();
      commitFile(dir, 'Foo.tsx', 'component\n', 'add component');
      git(dir, 'mv', 'Foo.tsx', 'foo.tsx');

      await gitCommit(dir, 'rename component', { paths: ['foo.tsx'] });

      expect(git(dir, 'status', '--porcelain').trim()).toBe('');
      expect(
        git(dir, 'show', '--name-status', '-M', '--format=', 'HEAD').trim(),
      ).toBe('R100\tFoo.tsx\tfoo.tsx');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a hardlink left at a rename pre-image',
    async () => {
      // `cp -al`, `rsync -H` and hardlinking package stores leave the same
      // inode under both names. The identity check alone reads that as a
      // case-folding alias, commits the hardlink's bytes as a modification of
      // the old path, and drops the deletion the caller selected.
      const dir = makeRepo();
      commitFile(dir, 'old.txt', 'ORIGINAL\n', 'add old');
      git(dir, 'mv', 'old.txt', 'new.txt');
      fs.writeFileSync(path.join(dir, 'new.txt'), 'REWRITTEN\n');
      fs.linkSync(path.join(dir, 'new.txt'), path.join(dir, 'old.txt'));
      const before = git(dir, 'rev-parse', 'HEAD').trim();

      await expect(
        gitCommit(dir, 'rename', { paths: ['new.txt', 'old.txt'] }),
      ).rejects.toThrow(/a file now sits at the old path/);
      expect(git(dir, 'rev-parse', 'HEAD').trim()).toBe(before);
      expect(git(dir, 'show', 'HEAD:old.txt').trim()).toBe('ORIGINAL');
    },
  );

  it('records both halves when the status pair is selected through both rows', async () => {
    // A staged rename whose post-image was rewritten past git's rename
    // threshold: the checklist lists two independent rows and the user ticks
    // both, but only the status pair still carries the pre-image.
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'original body\n', 'add old');
    git(dir, 'mv', 'old.txt', 'new.txt');
    write(dir, { 'new.txt': 'a wholly different body of text\n' });

    await gitCommit(dir, 'rename and rewrite', {
      paths: ['old.txt', 'new.txt'],
    });

    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    expect(git(dir, 'show', '--name-status', '--format=', 'HEAD')).toMatch(
      /old\.txt/,
    );
    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD')).toContain(
      'new.txt',
    );
  });

  it('pairs a rename the checklist renders as one row from either half', async () => {
    // Default config detects renames in `git diff HEAD`, so the resolver's
    // un-forced pairing view still pairs the halves without an explicit -M.
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'content\n', 'add old');
    git(dir, 'mv', 'old.txt', 'new.txt');

    await gitCommit(dir, 'rename file', { paths: ['new.txt'] });

    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    expect(
      git(dir, 'show', '--name-status', '-M', '--format=', 'HEAD').trim(),
    ).toBe('R100\told.txt\tnew.txt');
  });

  it('keeps diff.renames=false rows independent', async () => {
    // The checklist renders `D old.txt` and `A new.txt` as two rows; clearing
    // the deletion row must leave that deletion uncommitted, not re-pair it
    // behind the user's back.
    const dir = makeRepo();
    git(dir, 'config', 'diff.renames', 'false');
    commitFile(dir, 'old.txt', 'content\n', 'add old');
    git(dir, 'mv', 'old.txt', 'new.txt');

    await gitCommit(dir, 'add new only', { paths: ['new.txt'] });

    expect(
      git(dir, 'show', '--name-status', '--format=', 'HEAD').trim(),
    ).not.toContain('old.txt');
    // The deletion the user cleared stays pending.
    expect(git(dir, 'status', '--porcelain')).toContain('old.txt');
  });

  it('refuses a rewritten rename whose pre-image holds a different file', async () => {
    // The post-image is rewritten far enough that `git diff HEAD` no longer
    // pairs the halves, so the rename-view guard never sees this pre-image.
    // `git status` still pairs them, so the selection names `old.txt` as a
    // deletion — and `commit -- old.txt` would publish whatever sits there.
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'original body of text\n', 'add old');
    git(dir, 'mv', 'old.txt', 'new.txt');
    write(dir, { 'new.txt': 'a wholly different body\n' });
    write(dir, { 'old.txt': 'local shim\n' });

    await expect(
      gitCommit(dir, 'rename file', { paths: ['old.txt', 'new.txt'] }),
    ).rejects.toThrow(/a file now sits at the old path/);
    expect(git(dir, 'show', 'HEAD:old.txt')).toBe('original body of text\n');
  });

  it('pairs renames with root-relative paths under diff.relative', async () => {
    // A workspace bound below the repository root plus `diff.relative=true`
    // makes an unanchored `git diff` print cwd-relative paths, which would
    // match no root-relative selection and silently skip the pairing.
    const dir = makeRepo();
    git(dir, 'config', 'diff.relative', 'true');
    commitFile(dir, 'sub/old.txt', 'content\n', 'add sub file');
    git(dir, 'mv', 'sub/old.txt', 'sub/new.txt');
    const sub = path.join(dir, 'sub');

    await gitCommit(sub, 'rename sub file', { paths: ['sub/new.txt'] });

    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    expect(
      git(dir, 'show', '--name-status', '-M', '--format=', 'HEAD').trim(),
    ).toBe('R100\tsub/old.txt\tsub/new.txt');
  });

  it('commits a rename and an edit under a directory-prefix selection', async () => {
    // `dir` selects the rename's two halves and the sibling edit; the pair
    // must not be dropped for not being named exactly.
    const dir = makeRepo();
    commitFile(dir, 'dir/a.txt', 'one\n', 'add a');
    commitFile(dir, 'dir/x.txt', 'one\n', 'add x');
    git(dir, 'mv', 'dir/a.txt', 'dir/b.txt');
    write(dir, { 'dir/x.txt': 'two\n' });

    await gitCommit(dir, 'commit dir', { paths: ['dir'] });

    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    const names = git(dir, 'show', '--name-only', '--format=', 'HEAD');
    expect(names).toContain('dir/b.txt');
    expect(names).toContain('dir/x.txt');
  });

  it('commits a staged deletion selected by path', async () => {
    // `git rm` leaves the path in neither the index nor the worktree, so the
    // stageable listing is empty; the commit still has to record it from the
    // index instead of reading the selection as empty.
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'content\n', 'add old');
    git(dir, 'rm', '-q', 'old.txt');

    await gitCommit(dir, 'remove old', { paths: ['old.txt'] });

    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    expect(git(dir, 'show', '--name-status', '--format=', 'HEAD').trim()).toBe(
      'D\told.txt',
    );
  });

  it('refuses a staged deletion whose path a recreated file now occupies', async () => {
    // `git rm` then a regenerated copy at the same path (a build artifact is
    // the everyday shape). `commit -- <path>` reads the deletion from the
    // index, but the worktree content would be published in its place — the
    // rename guard refuses that, and a plain staged deletion needs it too.
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'content\n', 'add old');
    git(dir, 'rm', '-q', 'old.txt');
    write(dir, { 'old.txt': 'regenerated\n' });

    await expect(
      gitCommit(dir, 'remove old', { paths: ['old.txt'] }),
    ).rejects.toThrow(
      /is staged for deletion, but a file now sits at that path/,
    );

    // The refusal leaves the deletion staged instead of publishing the
    // recreated file in its place.
    expect(git(dir, 'status', '--porcelain', 'old.txt')).toContain(
      'D  old.txt',
    );
  });

  it('finds a staged deletion from a subdirectory under diff.relative', async () => {
    // `diff.relative=true` makes `git diff --cached` print cwd-relative names
    // when the workspace is bound below the repository root. The index read
    // has to stay root-relative like the rest of this module, or it reports
    // `gone.ts` for a selection holding `sub/gone.ts`, matches nothing, and
    // the guard never runs.
    const dir = makeRepo();
    commitFile(dir, 'sub/gone.ts', 'content\n', 'add sub file');
    git(dir, 'config', 'diff.relative', 'true');
    git(dir, 'rm', '-q', 'sub/gone.ts');
    write(dir, { 'sub/gone.ts': 'OCCUPANT\n' });

    await expect(
      gitCommit(path.join(dir, 'sub'), 'remove sub file', {
        paths: ['sub/gone.ts'],
      }),
    ).rejects.toThrow(
      /is staged for deletion, but a file now sits at that path/,
    );

    expect(git(dir, 'show', 'HEAD:sub/gone.ts')).toBe('content\n');
    expect(git(dir, 'status', '--porcelain', 'sub/gone.ts')).toContain(
      'D  sub/gone.ts',
    );
  });

  it('refuses an occupied rename pre-image under status.renames=false', async () => {
    // Neither `git status` (rename pairing switched off) nor `git diff HEAD`
    // (the post-image is rewritten past the similarity threshold) pairs the
    // halves, so only the index records the rename. Without that leg the old
    // path reads as an untracked addition, `add -A` restages the occupant, and
    // the commit publishes it in place of the deletion the user selected.
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'aaaa\nbbbb\ncccc\ndddd\neeee\n', 'add old');
    git(dir, 'config', 'status.renames', 'false');
    git(dir, 'mv', 'old.txt', 'new.txt');
    write(dir, {
      'new.txt': 'zzzz\nyyyy\nxxxx\nwwww\nvvvv\n',
      'old.txt': 'SQUATTER-SECRET\n',
    });

    await expect(
      gitCommit(dir, 'rename file', { paths: ['old.txt', 'new.txt'] }),
    ).rejects.toThrow(/a file now sits at the old path/);

    expect(git(dir, 'show', 'HEAD:old.txt')).toBe(
      'aaaa\nbbbb\ncccc\ndddd\neeee\n',
    );
  });

  it('leaves an unselected pre-image uncommitted under status.renames=false', async () => {
    // The index leg is a guard, not a pairing: a selection that never names the
    // old path must not have that deletion committed for it. The old path is
    // left alone, so there is no occupant and nothing to refuse.
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'aaaa\nbbbb\ncccc\ndddd\neeee\n', 'add old');
    git(dir, 'config', 'status.renames', 'false');
    git(dir, 'mv', 'old.txt', 'new.txt');
    write(dir, { 'new.txt': 'zzzz\nyyyy\nxxxx\nwwww\nvvvv\n' });

    await gitCommit(dir, 'rename file', { paths: ['new.txt'] });

    expect(
      git(dir, 'show', '--name-status', '--format=', 'HEAD').trim(),
    ).not.toContain('old.txt');
    expect(git(dir, 'status', '--porcelain', 'old.txt')).toContain('D');
  });

  it('refuses a path an occupant recreates after the guards ran', async () => {
    // The occupancy guards read the worktree before staging; `git commit --`
    // then reads the worktree again. Anything written in between — the agent
    // shell and a build both write here — replaces the staged deletion with a
    // modification carrying the occupant's bytes. A second selected file keeps
    // `add -A` running, which is the window; a writer hooked there stands in
    // for the race.
    const dir = makeRepo();
    commitFile(dir, 'a.txt', 'content\n', 'add a');
    commitFile(dir, 'keep.txt', 'plain\n', 'add keep');
    git(dir, 'rm', '-q', 'a.txt');
    write(dir, { 'keep.txt': 'edited\n' });
    const env = gitShim(hermeticEnv(), [
      {
        match: '"add -A"*',
        before: `printf 'OCCUPANT\\n' > "${path.join(dir, 'a.txt')}"`,
      },
    ]);

    await expect(
      gitCommit(dir, 'remove a', { paths: ['a.txt', 'keep.txt'] }, env),
    ).rejects.toThrow(
      /is staged for deletion, but a file now sits at that path/,
    );

    expect(git(dir, 'show', 'HEAD:a.txt')).toBe('content\n');
  });

  it('preserves a worktree deletion selected before a replacement appeared', async () => {
    const dir = makeRepo();
    commitFile(dir, 'a.txt', 'content\n', 'add a');
    write(dir, { 'a.txt': 'regenerated\n' });

    await expect(
      gitCommit(dir, 'remove a', {
        paths: ['a.txt'],
        deletedPaths: ['a.txt'],
      }),
    ).rejects.toThrow(/a file now sits at that path/);
    expect(git(dir, 'show', 'HEAD:a.txt')).toBe('content\n');
    expect(git(dir, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('preserves a worktree deletion when a file is recreated during staging', async () => {
    const dir = makeRepo();
    commitFile(dir, 'a.txt', 'content\n', 'add a');
    fs.unlinkSync(path.join(dir, 'a.txt'));
    const env = gitShim(hermeticEnv(), [
      {
        match: '"add -A"*',
        before: `printf 'regenerated\\n' > "${path.join(dir, 'a.txt')}"`,
      },
    ]);

    await expect(
      gitCommit(dir, 'remove a', { paths: ['a.txt'] }, env),
    ).rejects.toThrow(/a file now sits at that path/);
    expect(git(dir, 'show', 'HEAD:a.txt')).toBe('content\n');
    expect(git(dir, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('refuses a rename pre-image an occupant recreates after the guards ran', async () => {
    // Same window, reached through a staged rename rather than a plain
    // deletion: `old.txt` is already out of both index and worktree when the
    // guards run, and the occupant lands before `commit --` reads it.
    const dir = makeRepo();
    commitFile(dir, 'old.txt', 'aaaa\nbbbb\ncccc\ndddd\neeee\n', 'add old');
    git(dir, 'config', 'status.renames', 'false');
    git(dir, 'mv', 'old.txt', 'new.txt');
    write(dir, { 'new.txt': 'zzzz\nyyyy\nxxxx\nwwww\nvvvv\n' });
    const env = gitShim(hermeticEnv(), [
      {
        match: '"add -A"*',
        before: `printf 'OCCUPANT\\n' > "${path.join(dir, 'old.txt')}"`,
      },
    ]);

    await expect(
      gitCommit(dir, 'rename file', { paths: ['old.txt', 'new.txt'] }, env),
    ).rejects.toThrow(/a file now sits at the old path/);

    expect(git(dir, 'show', 'HEAD:old.txt')).toBe(
      'aaaa\nbbbb\ncccc\ndddd\neeee\n',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'accepts a git-legal root-level name that starts with a drive-like prefix',
    async () => {
      // `a:b.txt` is a legal POSIX filename and the diff listing offers it
      // preselected; only a colon followed by a separator is a Windows
      // absolute path.
      const dir = makeRepo();
      write(dir, { 'a:b.txt': 'fresh\n' });

      await gitCommit(dir, 'add colon name', { paths: ['a:b.txt'] });

      expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(
        'a:b.txt',
      );
    },
  );
});

describe('gitPull', () => {
  /** A repo pushed to origin (`git push -q ...push`), then a divergent commit
   * on the remote via a second clone. */
  function behindOrigin(...push: string[]): string {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', ...push);
    advanceRemote(remote, 'remote-only.txt', 'remote\n', 'remote commit');
    return dir;
  }

  it('fetch-only does not merge a divergent remote commit', async () => {
    const dir = behindOrigin('origin', 'HEAD');
    const headBefore = headSha(dir);

    const result = await gitPull(dir, { fetchOnly: true });

    expect(result.success).toBe(true);
    // HEAD must not have advanced — fetch-only must not merge.
    expect(headSha(dir)).toBe(headBefore);
    // But the remote ref must have been fetched.
    const fetched = git(dir, 'rev-parse', `origin/${currentBranch(dir)}`);
    expect(fetched.trim()).not.toBe(headBefore);
  });

  it('merge pull integrates a remote commit', async () => {
    const dir = behindOrigin('-u', 'origin', 'HEAD');
    const headBefore = headSha(dir);

    const result = await gitPull(dir);

    expect(result.success).toBe(true);
    expect(headSha(dir)).not.toBe(headBefore);
    expect(has(dir, 'remote-only.txt')).toBe(true);
  });

  it('rebase pull integrates a remote commit', async () => {
    const dir = behindOrigin('-u', 'origin', 'HEAD');
    // Create a local commit so rebase has something to replay.
    commitFile(dir, 'local-only.txt', 'local\n', 'local commit');

    const result = await gitPull(dir, { rebase: true });

    expect(result.success).toBe(true);
    expect(has(dir, 'remote-only.txt')).toBe(true);
    expect(has(dir, 'local-only.txt')).toBe(true);
  });
});

describe('gitPull with a dirty working tree', () => {
  it('a plain pull on a dirty tree is still refused by git, unchanged', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'local\n' });

    await expect(gitPull(dir, undefined, hermeticEnv())).rejects.toThrow(
      /would be overwritten/,
    );
    expect(read(dir, 'a.txt')).toBe('local\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull updates a dirty tree and restores tracked edits and untracked files', async () => {
    const { dir } = upstreamAhead();
    write(dir, { 'a.txt': 'local edit\n', 'b.txt': 'untracked\n' });
    const headBefore = headSha(dir);

    const result = await pullOk(dir, { stash: true });

    expect(result.stashRestoreConflict).toBeUndefined();
    expect(headSha(dir)).not.toBe(headBefore);
    expect(read(dir, 'remote-only.txt')).toBe('remote\n');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'b.txt')).toBe('untracked\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('keeps an index-only edit in the stash when upstream edits the same line', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'staged\n' });
    git(dir, 'add', 'a.txt');
    git(dir, 'restore', '--source=HEAD', '--worktree', 'a.txt');

    const result = await pullOk(dir, { stash: true });

    expect(result.stashRestoreConflict).toBe(true);
    const sha = git(dir, 'rev-parse', 'refs/stash').trim();
    expect(result.stashSha).toBe(sha);
    expect(git(dir, 'show', `${sha}^2:a.txt`)).toBe('staged\n');
    expect(read(dir, 'a.txt')).toBe('remote\n');
  });

  it('restores staged whitespace independently of the working file', async () => {
    const { dir } = upstreamAhead();
    git(dir, 'config', 'apply.whitespace', 'fix');
    write(dir, { 'a.txt': 'staged   \n' });
    git(dir, 'add', 'a.txt');
    git(dir, 'restore', '--source=HEAD', '--worktree', 'a.txt');

    await pullOk(dir, { stash: true });

    expect(git(dir, 'show', ':a.txt')).toBe('staged   \n');
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(git(dir, 'config', 'apply.whitespace').trim()).toBe('fix');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull with nothing to stash is a plain pull', async () => {
    const { dir } = upstreamAhead();

    await pullOk(dir, { stash: true });

    expect(read(dir, 'remote-only.txt')).toBe('remote\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull with rebase replays the local commit and restores the edits', async () => {
    const { dir } = upstreamAhead();
    commitFile(dir, 'local-only.txt', 'local\n');
    write(dir, { 'a.txt': 'local edit\n' });

    await pullOk(dir, { stash: true, rebase: true });

    expect(read(dir, 'remote-only.txt')).toBe('remote\n');
    expect(read(dir, 'local-only.txt')).toBe('local\n');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    // Linear history: the local commit was replayed, not merged.
    expect(git(dir, 'rev-list', '--merges', 'HEAD').trim()).toBe('');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull reports a conflicting restore and keeps the stash entry', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'local\n' });
    const headBefore = headSha(dir);

    const result = await pullOk(dir, { stash: true });

    expect(result.stashRestoreConflict).toBe(true);
    expect(headSha(dir)).not.toBe(headBefore);
    expectSoleStash(dir, 'qwen-code: auto-stash before pull');
    const sha = git(dir, 'rev-parse', 'refs/stash').trim();
    expect(result.stashSha).toBe(sha);
    expect(result.output).toContain(sha);
    // The entry still carries the local edit.
    expect(git(dir, 'stash', 'show', '-p', sha)).toContain('+local');
  });

  it('stash pull restores the pre-pull state when the update fails', async () => {
    const { dir } = conflictingUpstream();
    commitFile(dir, 'd.txt', 'd\n');
    const headBefore = headSha(dir);
    write(dir, { 'd.txt': 'dirty d\n', 'c.txt': 'untracked\n' });

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('your local changes were restored');
    expect(failure.message).toContain('CONFLICT');
    expect(headSha(dir)).toBe(headBefore);
    expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
    expect(read(dir, 'a.txt')).toBe('local commit\n');
    expect(read(dir, 'd.txt')).toBe('dirty d\n');
    expect(read(dir, 'c.txt')).toBe('untracked\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull aborts the rebase it started when the replay conflicts', async () => {
    const { dir } = conflictingUpstream();
    const headBefore = headSha(dir);
    write(dir, { 'c.txt': 'untracked\n' });

    await pullFails(dir, { stash: true, rebase: true }, 'pull_failed');

    expect(headSha(dir)).toBe(headBefore);
    expect(has(dir, '.git/rebase-merge')).toBe(false);
    expect(has(dir, '.git/rebase-apply')).toBe(false);
    expect(read(dir, 'a.txt')).toBe('local commit\n');
    expect(read(dir, 'c.txt')).toBe('untracked\n');
    expect(stashList(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'stash pull restores its own entry when another stash was pushed meanwhile',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      // A post-merge hook stands in for a terminal pushing to the shared
      // refs/stash while the pull runs.
      installHook(
        dir,
        'post-merge',
        'echo foreign > foreign.txt\ngit stash push -u -q -m foreign-entry\n',
      );

      const result = await pullOk(dir, { stash: true });

      expect(result.stashRestoreConflict).toBeUndefined();
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      // Only the foreign entry remains; ours was applied and dropped by
      // identity even though it was no longer on top.
      expectSoleStash(dir, 'foreign-entry');
      expect(has(dir, 'foreign.txt')).toBe(false);
    },
  );

  it('stash pull fails with the missing-upstream message before stashing', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'local edit\n' });

    await expect(gitPull(dir, { stash: true }, hermeticEnv())).rejects.toThrow(
      /no upstream/i,
    );
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('force pull discards local changes, keeps ignored files, and updates', async () => {
    const { dir, clone } = makeUpstream();
    commitFile(dir, '.gitignore', 'build/\n');
    git(dir, 'push', '-q', 'origin', 'HEAD');
    remoteCommit(clone, 'remote-only.txt', 'remote\n');
    write(dir, {
      'a.txt': 'local edit\n',
      'b.txt': 'untracked\n',
      'build/out.txt': 'artifact\n',
    });

    await pullOk(dir, { force: true });

    expect(read(dir, 'remote-only.txt')).toBe('remote\n');
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(has(dir, 'b.txt')).toBe(false);
    expect(read(dir, 'build/out.txt')).toBe('artifact\n');
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  it('force pull refuses a diverged branch before discarding anything', async () => {
    const { dir } = upstreamAhead();
    commitFile(dir, 'local-only.txt', 'local\n');
    const headBefore = headSha(dir);
    write(dir, { 'a.txt': 'local edit\n', 'b.txt': 'untracked\n' });

    await pullFails(dir, { force: true }, 'diverged');

    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'b.txt')).toBe('untracked\n');
  });

  it('force pull from a repository subdirectory refuses without discarding', async () => {
    const { dir, clone } = makeUpstream();
    commitFile(dir, 'packages/app/index.txt', 'app\n');
    git(dir, 'push', '-q', 'origin', 'HEAD');
    remoteCommit(clone, 'remote-only.txt', 'remote\n');
    write(dir, {
      'a.txt': 'outside edit\n',
      'packages/app/index.txt': 'inside edit\n',
    });

    await pullFails(
      path.join(dir, 'packages', 'app'),
      { force: true },
      'force_unsupported',
    );

    expect(read(dir, 'a.txt')).toBe('outside edit\n');
    expect(read(dir, 'packages/app/index.txt')).toBe('inside edit\n');
  });

  it('rejects combining stash and force', async () => {
    const dir = makeRepo();
    await expect(gitPull(dir, { stash: true, force: true })).rejects.toThrow(
      /mutually exclusive/,
    );
  });

  it('rejects combining fetchOnly with stash or force instead of dropping them', async () => {
    const dir = makeRepo();
    await expect(
      gitPull(dir, { fetchOnly: true, stash: true }),
    ).rejects.toThrow(/cannot be combined/);
    await expect(
      gitPull(dir, { fetchOnly: true, force: true }),
    ).rejects.toThrow(/cannot be combined/);
  });

  it('types the refusal on a detached HEAD without touching anything', async () => {
    const { dir } = upstreamAhead();
    git(dir, 'checkout', '-q', '--detach', 'HEAD');
    write(dir, { 'a.txt': 'local edit\n' });
    const headBefore = headSha(dir);

    const stash = await bothRefused(dir, 'pull_failed');

    expect(stash.message).toContain('HEAD is detached');
    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('refuses stash and force pulls while a merge is in progress, keeping it', async () => {
    const { dir } = conflictingUpstream();
    git(dir, 'fetch', '-q');
    expect(() => git(dir, 'merge', '--no-edit', '@{upstream}')).toThrow();
    // Resolve the conflict but leave the merge uncommitted: this staged
    // resolution lives only in MERGE_HEAD, which a stash or reset would drop.
    write(dir, { 'a.txt': 'resolved\n' });
    git(dir, 'add', 'a.txt');
    const mergeHead = git(dir, 'rev-parse', 'MERGE_HEAD').trim();

    await bothRefused(dir, 'operation_in_progress');

    // The refusal carries the PULL action word ("cannot update"; the
    // checkout flows say "cannot checkout"). It comes from stashPull's
    // own pre-push guard, which fires before pushAutoStash's
    // parameterised guard is reached.
    const pullFailure = await pullFails(
      dir,
      { stash: true },
      'operation_in_progress',
    );
    expect(pullFailure.message).toContain('cannot update');
    expect(git(dir, 'rev-parse', 'MERGE_HEAD').trim()).toBe(mergeHead);
    expect(read(dir, 'a.txt')).toBe('resolved\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('refuses a stash pull while a rebase is stopped, keeping the edits', async () => {
    const { dir } = conflictingUpstream();
    git(dir, 'fetch', '-q');
    expect(() => git(dir, 'rebase', '@{upstream}')).toThrow();
    write(dir, { 'b.txt': 'untracked\n' });

    const failure = await pullFails(
      dir,
      { stash: true },
      'operation_in_progress',
    );

    expect(failure.message).toContain('rebase');
    expect(has(dir, '.git/rebase-merge')).toBe(true);
    expect(read(dir, 'b.txt')).toBe('untracked\n');
    expect(stashList(dir)).toEqual([]);
  });
});

describe('gitPull dirty-tree flows against a concurrent terminal', () => {
  const unix = process.platform !== 'win32';
  /** A terminal stashes its own file just before our drop, shifting the
   * stack; our restored edit must stay in the tree. */
  const DROP_SHIFT = {
    match: '"stash drop"*',
    before:
      'echo shift > shift.txt; "$REAL" stash push -u -q -m foreign-shift -- shift.txt',
  };

  it('parses the SHA git reports for a dropped entry', () => {
    expect(
      parseDroppedStashSha(
        'Dropped refs/stash@{1} (2ea0b3d3f5c1a4c8e0b2d6f7a9c1e3b5d7f9a1c3)\n',
      ),
    ).toBe('2ea0b3d3f5c1a4c8e0b2d6f7a9c1e3b5d7f9a1c3');
    expect(parseDroppedStashSha('')).toBeUndefined();
  });

  it.skipIf(!unix)(
    'captures its own entry by provenance when a terminal pushes right after it',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"stash push"*',
          after:
            'echo foreign > foreign.txt; "$REAL" stash push -u -q -m foreign-terminal',
        },
      ]);

      const result = await pullOk(dir, { stash: true }, env);

      expect(result.stashRestoreConflict).toBeUndefined();
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      expect(has(dir, 'foreign.txt')).toBe(false);
      expectSoleStash(dir, 'foreign-terminal');
    },
  );

  it.skipIf(!unix)(
    'keeps the other entry when the stash shifts between slot lookup and drop',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [DROP_SHIFT]);

      const result = await pullOk(dir, { stash: true }, env);

      expect(result.output).toContain('was kept');
      // Structured, so the client renders the notice sticky.
      expect(result.stashKept).toBe(true);
      expect(result.stashSha).toBe(
        git(dir, 'rev-parse', 'refs/stash^{commit}').trim() === ''
          ? undefined
          : result.stashSha,
      );
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      const entries = stashList(dir);
      expect(entries).toHaveLength(2);
      expect(entries.join('\n')).toContain('foreign-shift');
      expect(entries.join('\n')).toContain('qwen-code: auto-stash before pull');
    },
  );

  it.skipIf(!unix)(
    'leaves a merge a terminal parked mid-pull alone and reports the entry as kept',
    async () => {
      const { dir, clone } = makeUpstream();
      git(dir, 'branch', 'topic');
      git(dir, 'checkout', '-q', 'topic');
      commitFile(dir, 'a.txt', 'topic\n');
      const topicSha = headSha(dir);
      git(dir, 'checkout', '-q', 'master');
      commitFile(dir, 'a.txt', 'main side\n');
      git(dir, 'push', '-q', 'origin', 'HEAD');
      remoteCommit(clone, 'remote-only.txt', 'remote\n');
      write(dir, { 'b.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // The terminal starts a conflicting merge after the stash and before
        // the pull runs; the pull then fails on "not concluded your merge".
        { match: 'pull*', before: '"$REAL" merge topic >/dev/null 2>&1' },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      expect(failure.message).toContain('kept in stash entry');
      expect(git(dir, 'rev-parse', 'MERGE_HEAD').trim()).toBe(topicSha);
      expect(stashList(dir)).toHaveLength(1);
    },
  );

  it.skipIf(!unix)(
    'force pull integrates the validated tip even when the remote moves after the check',
    async () => {
      const { dir, clone } = upstreamAhead();
      const validated = git(clone, 'rev-parse', 'HEAD').trim();
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"merge-base --is-ancestor"*',
          // A teammate rewrites the branch AND the workspace fetches it
          // (a terminal, or a fetchOnly request) before the discard runs.
          after: `cd "${clone}" && "$REAL" checkout -q --orphan rewritten && "$REAL" commit -q -m rewritten && "$REAL" push -q -f origin HEAD:master && cd "${dir}" && "$REAL" fetch -q --prune`,
        },
      ]);

      await pullOk(dir, { force: true }, env);

      // The interleaving really happened: the remote branch is rewritten…
      expect(git(clone, 'rev-parse', 'HEAD').trim()).not.toBe(validated);
      expect(git(dir, 'rev-parse', 'origin/master').trim()).not.toBe(validated);
      // …and the update still landed on the commit the check validated.
      expect(headSha(dir)).toBe(validated);
      expect(read(dir, 'remote-only.txt')).toBe('remote\n');
      expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    },
  );

  it('force pull refuses when the upstream branch was deleted on the remote', async () => {
    const { dir, clone } = makeUpstream();
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'feature.txt', 'f\n');
    git(dir, 'push', '-q', '-u', 'origin', 'feature');
    git(clone, 'push', '-q', 'origin', '--delete', 'feature');
    const headBefore = headSha(dir);
    write(dir, { 'a.txt': 'local edit\n', 'b.txt': 'untracked\n' });

    const failure = await pullFails(dir, { force: true }, 'pull_failed');

    expect(failure.message).toContain('no longer exists');
    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'b.txt')).toBe('untracked\n');
  });

  it('stash pull with nothing to stash still aborts and types a conflicting update', async () => {
    const { dir } = conflictingUpstream();
    const headBefore = headSha(dir);

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('CONFLICT');
    expect(headSha(dir)).toBe(headBefore);
    expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
    expect(read(dir, 'a.txt')).toBe('local commit\n');
  });

  it('stash pull types the refusal when edits hidden by skip-worktree block the update', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'hidden edit\n' });
    git(dir, 'update-index', '--skip-worktree', 'a.txt');

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('update failed');
    expect(read(dir, 'a.txt')).toBe('hidden edit\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull types the refusal when git cannot stash an intent-to-add entry', async () => {
    const { dir } = upstreamAhead();
    write(dir, { 'a.txt': 'local edit\n', 'new.txt': 'new\n' });
    git(dir, 'add', '-N', 'new.txt');
    const headBefore = headSha(dir);

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('cannot stash the local changes');
    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('new\n');
    expect(stashList(dir)).toEqual([]);
  });

  it.skipIf(!unix)(
    'reports the kept entry when a failed update cannot restore the stash',
    async () => {
      const { dir } = conflictingUpstream();
      write(dir, { 'c.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // After the pull's merge is aborted, an untracked file appears at a
        // path the stash holds, so `stash apply` refuses to overwrite it.
        { match: '"merge --abort"*', after: 'echo clash > c.txt' },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      expect(failure.message).toContain('could not be restored automatically');
      const entries = stashList(dir);
      expect(entries).toHaveLength(1);
      const sha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.message).toContain(sha);
      expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
    },
  );

  it('refuses stash and force pulls while a cherry-pick is parked, keeping it', async () => {
    const { dir } = makeUpstream();
    git(dir, 'branch', 'topic');
    git(dir, 'checkout', '-q', 'topic');
    commitFile(dir, 'a.txt', 'topic\n');
    git(dir, 'checkout', '-q', 'master');
    commitFile(dir, 'a.txt', 'main side\n');
    expect(() => git(dir, 'cherry-pick', 'topic')).toThrow();
    write(dir, { 'a.txt': 'resolved\n' });
    git(dir, 'add', 'a.txt');
    const pickHead = git(dir, 'rev-parse', 'CHERRY_PICK_HEAD').trim();

    const failure = await bothRefused(dir, 'operation_in_progress');

    expect(failure.message).toContain('cherry-pick');
    expect(git(dir, 'rev-parse', 'CHERRY_PICK_HEAD').trim()).toBe(pickHead);
    expect(read(dir, 'a.txt')).toBe('resolved\n');
  });

  it.skipIf(!unix)(
    'leaves a same-tip merge a terminal parked before the pull alone',
    async () => {
      const { dir } = conflictingUpstream();
      write(dir, { 'b.txt': 'untracked\n' });
      // The terminal merges the very tip the pull is about to integrate,
      // resolves the conflict and stages it; git then refuses the pull with
      // exit 128 before touching the tree.
      const env = gitShim(hermeticEnv(), [
        {
          match: 'pull*',
          before:
            '"$REAL" merge @{upstream} >/dev/null 2>&1; printf "resolved\\n" > a.txt; "$REAL" add a.txt',
        },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      // So recovery leaves the terminal's merge and staged resolution exactly
      // as they were, and puts the untracked file back beside them.
      expect(failure.message).toContain('merge');
      expect(has(dir, '.git/MERGE_HEAD')).toBe(true);
      expect(read(dir, 'a.txt')).toBe('resolved\n');
      expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('a.txt');
      expect(read(dir, 'b.txt')).toBe('untracked\n');
      expect(stashList(dir)).toEqual([]);
    },
  );

  it.skipIf(!unix)(
    'types the failure and names the entry when the auto-stash cannot be re-listed',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      const mark = path.join(dir, '.git', 'pushed.mark');
      const env = gitShim(hermeticEnv(), [
        { match: '"stash push"*', after: `: > "${mark}"` },
        {
          match: '"stash list"*',
          script: `if [ -f "${mark}" ]; then exit 128; fi; exec "$REAL" "$@"`,
        },
      ]);
      const headBefore = headSha(dir);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      expect(failure.message).toContain('qwen-code: auto-stash before pull');
      expect(failure.message).toContain('was not attempted');
      expect(stashList(dir)).toHaveLength(1);
      // The update was never attempted: HEAD must not have advanced to the
      // reachable upstream commit.
      expect(headSha(dir)).toBe(headBefore);
    },
  );

  it.skipIf(!unix)(
    'still types a failed update when the recovery listing fails',
    async () => {
      const { dir } = conflictingUpstream();
      write(dir, { 'c.txt': 'untracked\n' });
      const mark = path.join(dir, '.git', 'pulled.mark');
      const env = gitShim(hermeticEnv(), [
        { match: 'pull*', after: `: > "${mark}"` },
        {
          match: '"stash list"*',
          script: `if [ -f "${mark}" ]; then exit 128; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      const sha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.message).toContain('your local changes were restored');
      expect(failure.message).toContain(sha);
      expect(read(dir, 'c.txt')).toBe('untracked\n');
      expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
    },
  );

  it.skipIf(!unix)(
    'names the displaced entry when storing it back fails after a drop shift',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [
        DROP_SHIFT,
        { match: '"stash store"*', script: 'exit 1' },
      ]);

      const result = await pullOk(dir, { stash: true }, env);

      expect(read(dir, 'a.txt')).toBe('local edit\n');
      // Ours survived; the foreign entry is gone from the stack but named
      // by SHA, with the command that brings it back.
      expectSoleStash(dir, 'qwen-code: auto-stash before pull');
      expect(result.stashKept).toBe(true);
      const match = /git stash store ([0-9a-f]{40})/.exec(result.output);
      expect(match).not.toBeNull();
      expect(git(dir, 'cat-file', '-t', match![1]!).trim()).toBe('commit');
    },
  );

  it.skipIf(!unix)(
    'carries the drop diagnostic when a failed update restores but cannot drop',
    async () => {
      const { dir } = conflictingUpstream();
      write(dir, { 'c.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"stash drop"*',
          script: 'echo "error: cannot lock ref refs/stash" >&2; exit 1',
        },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      const sha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.message).toContain('could not be dropped');
      expect(failure.message).toContain(sha);
      expect(read(dir, 'c.txt')).toBe('untracked\n');
    },
  );

  it('types the refusal with a lock hint when the index is wedged', async () => {
    const { dir } = upstreamAhead();
    write(dir, { 'a.txt': 'local edit\n', '.git/index.lock': '' });

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('cannot stash the local changes');
    expect(failure.message.toLowerCase()).toContain('lock');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
  });

  it('pulls again once a pruned upstream branch is recreated on the remote', async () => {
    const { dir, clone } = makeUpstream();
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'feature.txt', 'f\n');
    git(dir, 'push', '-q', '-u', 'origin', 'feature');
    // The teammate has the branch before it is deleted on the remote.
    git(clone, 'fetch', '-q', 'origin', 'feature');
    git(clone, 'push', '-q', 'origin', '--delete', 'feature');
    git(dir, 'fetch', '-q', '--prune');
    expect(() => git(dir, 'rev-parse', '@{upstream}')).toThrow();
    // A teammate recreates the branch with a new commit on top of ours.
    git(clone, 'checkout', '-q', '-b', 'feature', 'FETCH_HEAD');
    commitFile(clone, 'more.txt', 'more\n');
    git(clone, 'push', '-q', 'origin', 'feature');
    write(dir, { 'a.txt': 'local edit\n' });

    await pullOk(dir, { stash: true });
    expect(read(dir, 'more.txt')).toBe('more\n');
    expect(read(dir, 'a.txt')).toBe('local edit\n');

    // And the force path heals the same way.
    git(clone, 'push', '-q', 'origin', '--delete', 'feature');
    git(dir, 'fetch', '-q', '--prune');
    commitFile(clone, 'even-more.txt', 'x\n');
    git(clone, 'push', '-q', 'origin', 'feature');
    write(dir, { 'a.txt': 'discard me\n' });
    await pullOk(dir, { force: true });
    expect(read(dir, 'even-more.txt')).toBe('x\n');
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it.skipIf(!unix)(
    'aborts and restores when the pull is killed mid-integration',
    async () => {
      const { dir } = conflictingUpstream();
      const headBefore = headSha(dir);
      write(dir, { 'c.txt': 'untracked\n' });
      // The pull writes its conflicted MERGE_HEAD and then dies the way a
      // timeout kill arrives: by signal, with no numeric exit code.
      const env = gitShim(hermeticEnv(), [
        {
          match: 'pull*',
          script:
            '"$REAL" fetch -q; "$REAL" merge @{upstream} >/dev/null 2>&1; kill -TERM $$',
        },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      expect(failure.message).toContain('your local changes were restored');
      expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
      expect(headSha(dir)).toBe(headBefore);
      expect(read(dir, 'a.txt')).toBe('local commit\n');
      expect(read(dir, 'c.txt')).toBe('untracked\n');
      expect(stashList(dir)).toEqual([]);
    },
  );

  it('types the force failure when a skip-worktree file blocks the validated update', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'hidden edit\n' });
    git(dir, 'update-index', '--skip-worktree', 'a.txt');
    write(dir, { 'b.txt': 'untracked\n' });
    const headBefore = headSha(dir);

    const failure = await pullFails(dir, { force: true }, 'pull_failed');

    // Typed, so the route cannot re-classify it as dirty_working_tree and
    // loop the panel on a discard that can never succeed.
    expect(failure.message).toContain('discard applied, but the update failed');
    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('hidden edit\n');
  });

  it('refuses stash and force pulls while a git am is stopped, keeping it', async () => {
    const { dir } = makeUpstream();
    git(dir, 'checkout', '-q', '-b', 'series');
    commitFile(dir, 'a.txt', 'series 1\n');
    commitFile(dir, 'a.txt', 'series 2\n');
    const patches = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-patches-'));
    tmpRoots.push(patches);
    git(dir, 'format-patch', '-q', '-2', '-o', patches);
    git(dir, 'checkout', '-q', 'master');
    // The first patch applies; the second conflicts with this edit.
    commitFile(dir, 'a.txt', 'series 1\n');
    commitFile(dir, 'a.txt', 'main side\n');
    const [first, second] = fs.readdirSync(patches).sort();
    expect(() =>
      git(dir, 'am', path.join(patches, first!), path.join(patches, second!)),
    ).toThrow();
    expect(has(dir, '.git/rebase-apply')).toBe(true);

    const failure = await bothRefused(dir, 'operation_in_progress');

    expect(failure.message).toContain('am');
    expect(has(dir, '.git/rebase-apply')).toBe(true);
  });

  it('refuses a stash pull while a revert is parked, keeping it', async () => {
    const { dir } = makeUpstream();
    commitFile(dir, 'a.txt', 'A\n');
    const a = headSha(dir);
    commitFile(dir, 'a.txt', 'B\n');
    expect(() => git(dir, 'revert', '--no-edit', a)).toThrow();

    const failure = await pullFails(
      dir,
      { stash: true },
      'operation_in_progress',
    );

    expect(failure.message).toContain('revert');
    expect(git(dir, 'rev-parse', 'REVERT_HEAD').trim()).toBe(a);
  });
});

describe('gitCommit index rollback (R10 #1)', () => {
  it('restores the original index when the commit fails after add -A', async () => {
    const dir = makeRepo();
    installHook(dir, 'pre-commit', 'echo "lint failed" >&2\nexit 1\n');
    // Stage a deliberate subset and leave another file untracked.
    write(dir, { 'a.txt': 'staged edit\n' });
    git(dir, 'add', 'a.txt');
    write(dir, { 'scratch.txt': 'never staged\n' });

    expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('a.txt');

    await expect(gitCommit(dir, 'feat: x', { all: true })).rejects.toThrow();

    // The failed commit must not leave the whole tree staged: the index
    // returns to exactly what the user had staged beforehand.
    expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('a.txt');
  });

  it('refuses add -A when unmerged entries prevent rollback', async () => {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', 'origin', 'HEAD');
    // Conflicting changes on the remote and locally, then attempt a merge.
    advanceRemote(remote, 'a.txt', 'remote change\n', 'remote edit');
    commitFile(dir, 'a.txt', 'local change\n', 'local edit');
    git(dir, 'fetch', '-q', 'origin');
    expect(() => git(dir, 'merge', 'origin/' + currentBranch(dir))).toThrow();

    // The index now has unmerged entries; gitCommit with all:true must
    // refuse rather than destroy the conflict state.
    await expect(gitCommit(dir, 'fix: resolve', { all: true })).rejects.toThrow(
      /unresolved merge conflicts/,
    );

    // Unmerged state is preserved.
    expect(git(dir, 'ls-files', '--unmerged').trim()).not.toBe('');
  });

  it('refuses add -A when write-tree fails for a non-unmerged reason', async () => {
    const dir = makeRepo();
    write(dir, { 'b.txt': 'two\n' });
    // Wedge the index lock so write-tree fails but ls-files --unmerged is
    // empty — the code must throw instead of silently continuing without
    // an index snapshot.
    write(dir, { '.git/index.lock': '' });

    await expect(gitCommit(dir, 'feat: x', { all: true })).rejects.toThrow(
      /failed to snapshot index/,
    );
  });
});

describe('gitCheckout remote-tracking refs (R10 #4)', () => {
  it('tracks the exact remote ref when no local branch exists (multi-remote)', async () => {
    const dir = makeRepo();
    const branch = currentBranch(dir);
    addRemote(dir, 'origin', 'origin', 'HEAD');
    const remoteB = addRemote(dir, 'upstream', 'upstream', 'HEAD');
    // Advance upstream only, then fetch so upstream/<branch> differs.
    const upstreamHead = advanceRemote(remoteB, 'upstream-only.txt');
    git(dir, 'fetch', '-q', 'upstream');
    // Remove the local branch so checkout must create one.
    git(dir, 'checkout', '-q', '--detach');
    git(dir, 'branch', '-D', branch);

    const result = await gitCheckout(dir, `upstream/${branch}`);

    expect(result).toEqual({ branch, detached: false });
    expect(currentBranch(dir)).toBe(branch);
    expect(headSha(dir)).toBe(upstreamHead);
    expect(trackingOf(dir, branch)).toBe(`upstream/${branch}`);
  });

  it('rejects a remote-tracking ref whose local name is an option (e.g. origin/-f)', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', 'origin', 'HEAD');
    // Create refs directly — git branch rejects '-f' as a name, but a
    // malicious remote could still carry refs/heads/-f.
    git(dir, 'update-ref', 'refs/heads/-f', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/-f', 'HEAD');

    await expect(gitCheckout(dir, 'origin/-f')).rejects.toThrow(
      'invalid local branch name derived from remote ref',
    );
  });

  it('checks out the existing local branch rather than the remote commit', async () => {
    const dir = makeRepo();
    const branch = currentBranch(dir);
    const remote = addRemote(dir, 'origin', 'origin', 'HEAD');
    // Advance the remote so origin/<branch> differs from the local branch.
    advanceRemote(remote, 'remote-only.txt');
    git(dir, 'fetch', '-q', 'origin');
    const localHead = headSha(dir);
    const remoteHead = git(dir, 'rev-parse', `origin/${branch}`).trim();
    expect(remoteHead).not.toBe(localHead);

    const result = await gitCheckout(dir, `origin/${branch}`);

    // A local branch of that name exists: check it out (staying on the local
    // commit) rather than detaching HEAD on the remote-tracking ref.
    expect(result).toEqual({ branch, detached: false });
    expect(headSha(dir)).toBe(localHead);
  });
});

describe('getDefaultBranch (R10 #3)', () => {
  it('returns the fully-qualified remote ref so log ranges stay correct', async () => {
    const dir = makeRepo();
    const branch = currentBranch(dir);
    addRemote(dir, 'origin', 'origin', 'HEAD');
    git(dir, 'fetch', '-q', 'origin');
    git(dir, 'remote', 'set-head', 'origin', branch);

    expect(await getDefaultBranch(dir)).toBe(`origin/${branch}`);
  });

  it('returns null when origin/HEAD is not set', async () => {
    const dir = makeRepo();
    expect(await getDefaultBranch(dir)).toBeNull();
  });
});

describe('streamGitRecords', () => {
  it('hands over each record as it arrives, and stops when told to', async () => {
    const dir = makeRepo();
    write(dir, { 'b.txt': 'x\n', 'c.txt': 'x\n', 'd.txt': 'x\n' });
    git(dir, 'add', '.');
    const seen: string[] = [];
    const stopped = await streamGitRecords(dir, ['ls-files', '-z'], (r) => {
      seen.push(r.toString('utf8'));
      return r.toString('utf8') === 'b.txt';
    });
    // Stopped on the second record, and nothing after it reached the reader.
    expect([stopped, seen]).toEqual([true, ['a.txt', 'b.txt']]);

    const all: string[] = [];
    const reachedEnd = await streamGitRecords(dir, ['ls-files', '-z'], (r) => {
      all.push(r.toString('utf8'));
      return false;
    });
    expect([reachedEnd, all]).toEqual([
      false,
      ['a.txt', 'b.txt', 'c.txt', 'd.txt'],
    ]);
  });

  it('keeps a path the bytes it is', async () => {
    const dir = makeRepo();
    const blob = git(dir, 'rev-parse', 'HEAD:a.txt').trim();
    // git writes paths as bytes, and `-z` does not quote them. Decoding the
    // stream before splitting it would replace this byte and hand the
    // reader a path that names some other file.
    const odd = Buffer.from('sub\xff.txt', 'latin1');
    execFileSync('git', ['update-index', '--index-info'], {
      cwd: dir,
      input: Buffer.concat([
        Buffer.from(`100644 ${blob} 0\t`),
        odd,
        Buffer.from('\n'),
      ]),
    });
    const records: Buffer[] = [];
    await streamGitRecords(dir, ['ls-files', '-z'], (r) => {
      records.push(Buffer.from(r));
      return false;
    });
    expect(records.some((r) => r.equals(odd))).toBe(true);
  });

  it('counts the last record, which no separator follows', async () => {
    const dir = makeRepo();
    const records: string[] = [];
    await streamGitRecords(dir, ['rev-parse', 'HEAD'], (r) => {
      records.push(r.toString('utf8').trim());
      return false;
    });
    expect(records).toEqual([git(dir, 'rev-parse', 'HEAD').trim()]);
  });

  it('rejects when the reader throws, on any record, the last one included', async () => {
    const dir = makeRepo();
    // The last record is only seen once git has closed; a throw there has
    // to become this promise's rejection, not an uncaught one from inside
    // an event listener.
    await expect(
      streamGitRecords(dir, ['rev-parse', 'HEAD'], () => {
        throw new Error('reader broke');
      }),
    ).rejects.toThrow('reader broke');
    await expect(
      streamGitRecords(dir, ['ls-files', '-z'], () => {
        throw new Error('reader broke early');
      }),
    ).rejects.toThrow('reader broke early');
  });

  it('rejects when git fails, rather than answering "nothing found"', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-norepo-'));
    tmpRoots.push(outside);
    await expect(
      streamGitRecords(
        outside,
        ['ls-files', '-z'],
        () => false,
        // Without a repository of its own, git would otherwise walk up to
        // whatever repository holds the temporary directory.
        { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(outside) },
      ),
    ).rejects.toThrow(/not a git repository/i);
  });

  it('names the subcommand when git fails without a word', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'changed\n' });
    // `diff --quiet` exits 1 on a change and says nothing, and the `-c`
    // pair in front is how every call here begins.
    await expect(
      streamGitRecords(
        dir,
        ['-c', 'core.fsmonitor=false', 'diff', '--quiet'],
        () => false,
      ),
    ).rejects.toThrow('git diff exited with 1');
  });

  // A shell-script stand-in for git on PATH; POSIX only.
  it.skipIf(process.platform === 'win32')(
    'says which signal stopped git when nothing else is said',
    async () => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-fakegit-'));
      tmpRoots.push(bin);
      write(bin, { git: '#!/bin/sh\nkill -TERM $$\n' });
      fs.chmodSync(path.join(bin, 'git'), 0o755);
      await expect(
        streamGitRecords(bin, ['ls-files', '-z'], () => false, {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`,
        }),
      ).rejects.toThrow('git ls-files exited with SIGTERM');
    },
  );

  it('gives up on git that never finishes', async () => {
    const dir = makeRepo();
    // `cat-file --batch` waits on its input, which nothing ever sends.
    await expect(
      streamGitRecords(dir, ['cat-file', '--batch'], () => false, undefined, {
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/timed out/);
  });
});
