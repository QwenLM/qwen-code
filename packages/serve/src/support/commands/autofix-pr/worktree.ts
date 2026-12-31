/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The checks every helper that writes from the autofix worktree makes first.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  GIT_TIMEOUT_MS,
  gitOpt as reviewGitOpt,
  gitProbe as reviewGitProbe,
  gitRaw as reviewGitRaw,
} from '../review/lib/git.js';

const HARDENED_WORKTREE_GIT_ARGS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
] as const;

const gitOpt = (...args: string[]) =>
  reviewGitOpt(...HARDENED_WORKTREE_GIT_ARGS, ...args);
const gitRaw = (...args: string[]) =>
  reviewGitRaw(...HARDENED_WORKTREE_GIT_ARGS, ...args);
const gitProbe = (...args: string[]) =>
  reviewGitProbe(...HARDENED_WORKTREE_GIT_ARGS, ...args);
import { shellQuotePath } from '../review/lib/shell-quote.js';
import { redirectedAncestor } from '../review/lib/review-mount.js';
import { sanitizedGitEnv } from '../review/lib/sanitized-git-env.js';
import {
  trustAnchor,
  type AutofixPrPaths,
  type AutofixPrState,
} from './state.js';
import { AutofixPrRefusal } from './refusal.js';

/**
 * Why the worktree's `.git` is not to be trusted, or null. It is a file a
 * round's code can rewrite: pointed at a git directory that code built,
 * every git command in the worktree would read that directory's config, and
 * a `core.fsmonitor` command there runs on the next `git status`. So before
 * any git command in the worktree, the file must name this clone's own
 * admin entry for a worktree, and that entry must point back at it. Read
 * from the files, not asked of git, which would read the config in
 * question; `root` is the genuine clone (its main worktree), whose git is the
 * user's — never a linked worktree the calling round could repoint at a
 * replacement repository, which would vouch for itself.
 */
export function untrustedGitfile(
  worktreePath: string,
  root: string,
): string | null {
  const dotGit = join(worktreePath, '.git');
  let text: string;
  try {
    if (!lstatSync(dotGit).isFile()) {
      return `${dotGit} is not the gitfile of a linked worktree`;
    }
    text = readFileSync(dotGit, 'utf8');
  } catch {
    // None: git walks up, and finds a git directory a round's code may have
    // planted beside the worktree, naming it as its `core.worktree`.
    return `${worktreePath} is not a git worktree: it has no gitfile of its own`;
  }
  const pointer = gitfilePointer(text);
  if (typeof pointer !== 'string') return `${dotGit} ${pointer.refused}`;
  const common = gitOpt(
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    root,
    'rev-parse',
    '--git-common-dir',
  );
  if (common === null) return `git cannot find the git directory of ${root}`;
  try {
    const entry = asGitNames(worktreePath, pointer);
    const entries = realpathSync.native(
      join(resolve(root, common), 'worktrees'),
    );
    if (dirname(entry) !== entries) {
      return `${dotGit} points to ${pointer}, not to this clone's own entry for a worktree`;
    }
    const back = readFileSync(join(entry, 'gitdir'), 'utf8').replace(
      /[\r\n]+$/,
      '',
    );
    if (asGitNames(entry, back) !== realpathSync.native(dotGit)) {
      return `${dotGit} points to ${entry}, the entry of another worktree`;
    }
  } catch {
    return `${dotGit} points to ${pointer}, which is not this clone's entry for it`;
  }
  return null;
}

/**
 * Why an in-place watch's checkout — the user's own, which may be the
 * clone's main worktree — is not to be trusted, or null. A linked worktree
 * is judged by `untrustedGitfile` as ever; the main worktree has a `.git`
 * directory instead of a gitfile, and that directory must be this clone's
 * own git directory, compared as the kernel resolves the paths — no git
 * command runs in the checkout, which would read the config in question.
 * `root` is the genuine clone (its main worktree), as for `untrustedGitfile`.
 */
export function untrustedCheckoutGit(
  worktreePath: string,
  root: string,
): string | null {
  const dotGit = join(worktreePath, '.git');
  const kind = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!kind) return `${worktreePath} has no .git of its own`;
  if (kind.isFile()) return untrustedGitfile(worktreePath, root);
  if (!kind.isDirectory()) {
    return `${dotGit} is neither a gitfile nor a git directory`;
  }
  const common = gitOpt(
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    root,
    'rev-parse',
    '--git-common-dir',
  );
  if (common === null) return `git cannot find the git directory of ${root}`;
  try {
    if (
      realpathSync.native(dotGit) !== realpathSync.native(resolve(root, common))
    ) {
      return `${dotGit} is not the git directory of this clone`;
    }
  } catch {
    return `${dotGit} names a git directory this check cannot read`;
  }
  return null;
}

/**
 * Why a checked-out submodule of the worktree could hand git a config the
 * tree controls, or null: `git status --ignore-submodules=none` goes into
 * every submodule with that submodule's own config. Each `.git` there must
 * be a gitfile naming a git directory inside the clone's own, where `git
 * submodule` keeps them — one embedded in the submodule, or anywhere else
 * a round's code can write, is not. Call it once `untrustedGitfile` passed:
 * it lists the submodules with git, in the worktree.
 */
export function untrustedSubmodules(
  worktreePath: string,
  root: string,
): string | null {
  const common = gitOpt(
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-C',
    root,
    'rev-parse',
    '--git-common-dir',
  );
  if (common === null) return `git cannot find the git directory of ${root}`;
  try {
    return untrustedSubmodulesIn(
      worktreePath,
      realpathSync.native(resolve(root, common)),
      0,
    );
  } catch {
    return `the submodules of ${worktreePath} cannot be checked`;
  }
}

/**
 * The path a gitfile names, read as git reads it (setup.c,
 * read_gitfile_gently): the file starts with `gitdir: `, one space, and the
 * path is the rest of it, less the line breaks that end it — spaces and
 * all. Any other reading could pass a path git resolves elsewhere, inside
 * the worktree.
 */
export function gitfilePointer(text: string): string | { refused: string } {
  if (!text.startsWith('gitdir: ')) {
    return { refused: 'is not a gitfile git reads' };
  }
  const pointer = text.slice('gitdir: '.length).replace(/[\r\n]+$/, '');
  if (pointer === '' || pointer.includes('\0') || /[\r\n]/.test(pointer)) {
    return { refused: 'names no git directory git and this check read alike' };
  }
  return pointer;
}

/**
 * Resolved as the kernel resolves what git hands it: symlinks first, a `..`
 * after the link it follows. A lexical resolve() reads `link/..`
 * differently, so the joined string goes to the native realpath as is.
 */
export function asGitNames(base: string, named: string): string {
  return realpathSync.native(
    isAbsolute(named) ? named : `${base}${sep}${named}`,
  );
}

/** Refuses a path that is not UTF-8, which a lossy read would rename. */
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Deep enough for any real nesting; deeper is refused, not trusted. */
const MAX_SUBMODULE_DEPTH = 8;

/**
 * Why a checked-out submodule under `dir` could hand git a config the tree
 * controls, or null. Each one's `.git` must be a gitfile naming a git
 * directory inside the clone's own (`common`), where `git submodule` keeps
 * them — never one inside the worktree, which a round's code can build —
 * and so on for the submodules of each.
 */
function untrustedSubmodulesIn(
  dir: string,
  common: string,
  depth: number,
): string | null {
  // The bytes as git wrote them, however many: a path may hold a CR or an
  // LF, which a line-normalising read would turn into another path, and an
  // index runs past the default 1 MiB of output in a large repository.
  let listed: string;
  try {
    listed = STRICT_UTF8.decode(
      gitRaw(
        '-C',
        dir,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        'ls-files',
        '--stage',
        '-z',
      ),
    );
  } catch {
    return `git cannot list the files of ${dir} as paths this check reads exactly`;
  }
  for (const record of listed.split('\0')) {
    // `<mode> <object> <stage>\t<path>`; 160000 is a submodule.
    if (!record.startsWith('160000 ')) continue;
    const path = record.slice(record.indexOf('\t') + 1);
    const sub = join(dir, path);
    const dotGit = join(sub, '.git');
    const kind = (file: string) => {
      try {
        return lstatSync(file);
      } catch (error) {
        // Absent — not checked out — is the one answer git also skips.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    };
    let text: string;
    try {
      const subStat = kind(sub);
      if (subStat === null) continue;
      if (subStat.isSymbolicLink()) {
        return `the submodule ${sub} is a symlink`;
      }
      const gitStat = kind(dotGit);
      if (gitStat === null) continue;
      if (!gitStat.isFile()) {
        return `${dotGit} is not the gitfile of a submodule the clone keeps`;
      }
      text = readFileSync(dotGit, 'utf8');
    } catch {
      return `the submodule ${sub} cannot be read`;
    }
    const pointer = gitfilePointer(text);
    if (typeof pointer !== 'string') return `${dotGit} ${pointer.refused}`;
    let entry: string;
    try {
      entry = asGitNames(sub, pointer);
    } catch {
      return `${dotGit} points to ${pointer}, which does not exist`;
    }
    const inside = relative(common, entry);
    if (
      inside === '' ||
      inside.startsWith(`..${sep}`) ||
      inside === '..' ||
      isAbsolute(inside)
    ) {
      return `${dotGit} points to ${pointer}, outside the clone's own git directory`;
    }
    if (depth + 1 >= MAX_SUBMODULE_DEPTH) {
      return `the submodules under ${dir} nest too deep to check`;
    }
    const nested = untrustedSubmodulesIn(sub, common, depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

/**
 * Throws unless the watch's worktree is a git worktree of its own, at its
 * own path, with the watch's branch checked out. Inside a directory that is
 * not a worktree, git finds the enclosing clone; through a symlink — the
 * worktree's own path or a directory above it, up to `root` — another
 * checkout; on another branch — the user's copy of the PR branch, say — a
 * push would publish that branch's commits and a reset would discard them.
 *
 * `root` is the watch's root worktree, the stop of the symlink walk. `trustRoot`
 * is the genuine clone the gitfile is validated against — the clone's main
 * worktree (`repoRoot()`), the stable identity of the clone, never a linked
 * worktree a round could repoint at a replacement repository. They differ
 * whenever a watch is rooted in a linked worktree, so the trust anchor is a
 * separate parameter, not `root`. This is defense-in-depth against the
 * git-level gitfile rewrite, not a boundary against a round that can write any
 * same-user file (see `anchorStoreRoot` in state.ts).
 *
 * `inPlace` marks the user's own checkout (`prepare --in-place`): the git
 * trust check accepts the clone's main worktree too, and `switchBack` is
 * never honored — a checkout on another branch is the user's to switch back.
 */
export function requireWorktree(
  paths: AutofixPrPaths,
  prNumber: number,
  root: string,
  switchBack = false,
  trustRoot: string = root,
  inPlace = false,
): void {
  const worktreePath = paths.worktreePath;
  if (!existsSync(worktreePath)) {
    throw new Error(
      `${worktreePath} does not exist; run \`qwen autofix-pr prepare ${prNumber} --repo <owner>/<repo>\` to recreate it.`,
    );
  }
  if (lstatSync(worktreePath).isSymbolicLink()) {
    throw new Error(`${worktreePath} is a symlink, not the watch's worktree.`);
  }
  const redirected = redirectedAncestor(worktreePath, root);
  if (redirected !== null) {
    throw new Error(
      `${worktreePath} resolves through the symlink ${redirected}; it is not the watch's worktree.`,
    );
  }
  const untrusted = inPlace
    ? untrustedCheckoutGit(worktreePath, trustRoot)
    : untrustedGitfile(worktreePath, trustRoot);
  if (untrusted !== null) {
    throw new Error(
      `${untrusted}: no git command runs in ${worktreePath} until the worktree is checked and removed.`,
    );
  }
  const top = gitOpt('-C', worktreePath, 'rev-parse', '--show-toplevel');
  if (top === null || realpathSync(top) !== realpathSync(worktreePath)) {
    throw new Error(`${worktreePath} is not a git worktree.`);
  }
  const branch = gitOpt('-C', worktreePath, 'symbolic-ref', '-q', 'HEAD');
  // Ending a round may take the worktree back to the watch's branch from
  // one a fix switched to: that branch keeps its commits, and what is not
  // committed is discarded anyway. A merge, rebase or cherry-pick a fix
  // left stopped refuses the switch (a rebase holds HEAD detached), so it is
  // quit first; none of these touches a branch. Never in the user's own
  // checkout (`inPlace`): switching it is the user's to do.
  if (branch !== `refs/heads/${paths.branch}` && switchBack && !inPlace) {
    for (const quit of [
      ['merge', '--quit'],
      ['rebase', '--quit'],
      ['cherry-pick', '--quit'],
      ['revert', '--quit'],
      ['am', '--quit'],
    ]) {
      gitProbe('-C', worktreePath, ...quit);
    }
  }
  if (
    branch !== `refs/heads/${paths.branch}` &&
    switchBack &&
    !inPlace &&
    gitOpt(
      '-c',
      'submodule.recurse=false',
      '-C',
      worktreePath,
      'switch',
      '--quiet',
      '--discard-changes',
      paths.branch,
    ) !== null
  ) {
    return;
  }
  if (branch !== `refs/heads/${paths.branch}`) {
    const checkedOut = `${worktreePath} has ${branch ? branch.replace(/^refs\/heads\//, 'branch ') : 'a detached HEAD'} checked out, not ${paths.branch}`;
    // Asked to switch back (`sync --discard`), git refused: the branch is
    // checked out elsewhere, or a lock or a missing branch stops it.
    // Discarding again would only ask the same.
    if (switchBack && !inPlace) {
      // The branch checked out in another worktree is the one cause no
      // command of the watch can clear: `cleanup` cannot delete the branch
      // either while that checkout holds it.
      const holder = branchHolder(worktreePath, worktreePath, paths.branch);
      throw new SwitchBackRefused(
        holder
          ? `${checkedOut}, and git could not switch it back: ${paths.branch} is checked out in ${holder.path}${freeing(holder, worktreePath)}; until then neither a round nor \`qwen autofix-pr cleanup ${prNumber}\` can use or remove the branch.`
          : `${checkedOut}, and git could not switch it back; remove the watch with \`qwen autofix-pr cleanup ${prNumber} --force\` and prepare it again.`,
      );
    }
    throw new AutofixPrRefusal(
      'worktree_dirty',
      `${checkedOut}; switch it back before pushing or syncing.`,
    );
  }
}

/** Another worktree of the clone that git counts as having a branch checked
 * out: `main` for the clone's own checkout, which git never removes;
 * `stale` once it is no checkout any more (its directory or its `.git`
 * deleted by hand), which git still counts until the record is pruned. */
export interface Holder {
  path: string;
  main: boolean;
  stale: boolean;
  locked: boolean;
}

/** A directory's real path; for one that is gone, its parent's real path
 * and its name. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

/**
 * Paths of this clone's worktrees that have `branch` checked out: the copies
 * the user may be working in, or null when git cannot list them.
 */
export function worktreeCheckouts(
  branch: string,
  cwd?: string,
): string[] | null {
  const dirArgs = cwd === undefined ? [] : ['-C', cwd];
  // `-z` keeps a path git would otherwise C-quote, which `git -C` then
  // cannot open. Git before 2.36 has no `-z`; the line form still answers,
  // and a path it quotes reads as unknown rather than as no work.
  const z = gitOpt(...dirArgs, 'worktree', 'list', '--porcelain', '-z');
  if (z !== null) return parseWorktrees(z.split('\0'), branch);
  const plain = gitOpt(...dirArgs, 'worktree', 'list', '--porcelain');
  return plain === null ? null : parseWorktrees(plain.split('\n'), branch);
}

/** `git worktree list --porcelain` records, split into fields. */
function parseWorktrees(fields: string[], branch: string): string[] {
  const paths: string[] = [];
  let worktree: string | null = null;
  for (const field of fields) {
    if (field === '') {
      worktree = null;
    } else if (field.startsWith('worktree ')) {
      worktree = field.slice('worktree '.length);
    } else if (worktree !== null && field === `branch refs/heads/${branch}`) {
      paths.push(worktree);
    }
  }
  return paths;
}

/** A worktree of the clone `cwd` is in, other than `self` (the watch's own,
 * which may be gone), with `branch` checked out; or null. */
export function branchHolder(
  cwd: string,
  self: string,
  branch: string,
): Holder | null {
  // NUL-separated from git 2.36 on, so that a path keeps a newline in it;
  // an older git has only the line form.
  const z = gitOpt('-C', cwd, 'worktree', 'list', '--porcelain', '-z');
  const out = z ?? gitOpt('-C', cwd, 'worktree', 'list', '--porcelain');
  if (out === null) return null;
  const end = z === null ? '\n' : '\0';
  const own = canonical(self);
  // git lists the main worktree first.
  for (const [index, entry] of out.split(end.repeat(2)).entries()) {
    const fields = entry.split(end);
    const value = (name: string) =>
      fields
        .find((field) => field.startsWith(`${name} `))
        ?.slice(name.length + 1);
    const path = value('worktree');
    if (!path || value('branch') !== `refs/heads/${branch}`) continue;
    if (canonical(path) === own) continue;
    return {
      path,
      main: index === 0,
      // What makes git call a record `prunable`, asked here rather than
      // read: git says it only from 2.31 on, and never of a locked record.
      stale: !existsSync(join(path, '.git')),
      locked: fields.some((field) => /^locked(?: |$)/.test(field)),
    };
  }
  return null;
}

/** How the user frees the branch `holder` keeps. `git worktree prune`
 * drops a stale record but not a locked one, and `git worktree remove`
 * refuses a locked worktree, one whose `.git` is gone, and the clone's own
 * checkout. Each command runs as printed from any directory: the path in it
 * is quoted, and it names `anchor`, a directory of the clone git has just
 * been run in, to run in. */
export function freeing(
  { path, main, stale, locked }: Holder,
  anchor: string,
): string {
  if (main) return '. Switch that checkout to another branch';
  const git = `git -C ${shellQuotePath(anchor)} worktree`;
  const quoted = shellQuotePath(path);
  const gone =
    'worktree git still records although nothing is checked out there any more';
  const free = stale
    ? `drop its record with \`${git} prune\``
    : `switch that checkout to another branch or remove it (\`${git} remove ${quoted}\`)`;
  if (locked) {
    return `, ${stale ? `a locked ${gone}` : 'which is locked'}. Unlock it (\`${git} unlock ${quoted}\`), then ${free}`;
  }
  return `${stale ? `, a ${gone}` : ''}. ${free[0].toUpperCase()}${free.slice(1)}`;
}

/** `sync --discard` asked to switch the worktree back to the watch's
 * branch, and git refused: the worktree cannot be cleaned. */
export class SwitchBackRefused extends AutofixPrRefusal {
  constructor(message: string) {
    super('failed', message);
  }
}

/**
 * What the user's own `git fetch` and `git push` connect and authenticate
 * with — an ssh command, an askpass helper, the global config holding a
 * credential helper — which `sanitizedGitEnv` drops for every other call.
 */
const USER_TRANSPORT_ENV = [
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'XDG_CONFIG_HOME',
];

/** The environment of a git call that reaches a remote, as the user would. */
export function networkGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...sanitizedGitEnv(),
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of USER_TRANSPORT_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env['GIT_ALLOW_PROTOCOL'] = 'https:ssh:file';
  return env;
}

/** Runs a git command that reaches a remote; throws when it fails. */
export function networkGit(args: string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync('git', [...HARDENED_WORKTREE_GIT_ARGS, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: networkGitEnv(),
  }).trim();
}

/**
 * The commit `ref` names on `target`, from `git ls-remote`: undefined when
 * the remote cannot be read, null when it has no such ref. Only the line of
 * `ref` itself counts: ls-remote matches the tail of a ref name, so asking
 * for `refs/heads/x` also lists `refs/heads/a/refs/heads/x`, which may sort
 * first.
 */
export function remoteRef(
  target: string,
  ref: string,
  cwd?: string,
  timeoutMs?: number,
): string | null | undefined {
  let listed: string;
  try {
    listed = networkGit(
      [...(cwd ? ['-C', cwd] : []), 'ls-remote', target, ref],
      timeoutMs,
    );
  } catch {
    return undefined;
  }
  for (const line of listed.split('\n')) {
    const [sha, name] = line.split('\t');
    if (name === ref && sha) return sha;
  }
  return null;
}

/**
 * Whether a checkout holds work git reports, or null when git cannot read it.
 * The flags override `status.showUntrackedFiles` and submodule `ignore`
 * settings, as this directory's other scans do. Only `.qwen` is the watch's:
 * anything beside its `tmp` directory under there is the user's work. An
 * in-place watch's checkout holds the watch's own files under `.qwen/tmp`,
 * so its dirty checks use this, not `hasUncommittedChanges`.
 */
export function checkoutHoldsWork(path: string): boolean | null {
  // -z: porcelain v1 C-quotes a non-ASCII path, and a quoted `.qwen/tmp`
  // watch file would read as the user's work. NUL-delimited records carry
  // the path as git stores it; a rename's old path is its own record and,
  // not starting `??`, still counts as work.
  const status = gitOpt(
    '--no-optional-locks',
    '-C',
    path,
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=normal',
    '--ignore-submodules=none',
  );
  if (status === null) return null;
  const records = status.split('\0').filter((record) => record !== '');
  const onlyWatchDir = (record: string) =>
    record.startsWith('??') && isUnderQwen(record.slice(3));
  if (records.some((record) => !onlyWatchDir(record))) return true;
  if (records.length === 0) return false;
  // Only `.qwen` is untracked: ask what it holds besides the watch's `tmp`.
  const userFiles = gitOpt(
    '--no-optional-locks',
    '-C',
    path,
    'ls-files',
    '--others',
    '--exclude-standard',
    '--',
    '.qwen',
    ':(exclude).qwen/tmp',
  );
  if (userFiles === null) return null;
  return userFiles.trim() !== '';
}

/** A porcelain path at or under `.qwen`. */
function isUnderQwen(file: string): boolean {
  return file === '.qwen' || file.startsWith('.qwen/');
}

/**
 * Whether the worktree has anything uncommitted, untracked files included
 * whatever `status.showUntrackedFiles` says.
 */
export function hasUncommittedChanges(worktreePath: string): boolean {
  const status = gitOpt(
    '-C',
    worktreePath,
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--ignore-submodules=none',
  );
  if (status === null) throw new Error(`git cannot read ${worktreePath}`);
  return status !== '';
}

/**
 * Whether this checkout created `head` itself, in the round that started at
 * `roundStartedAt`, which also has to be ahead of `base`. HEAD's reflog is the
 * witness: git writes a `commit…` entry for a commit made here, and a
 * `merge`/`pull` entry for one made here that merged, while a fast-forwarding
 * `merge`/`pull`, a `checkout` and a `reset` are a head that arrived from
 * elsewhere — the difference ancestry and the remote cannot tell, since a
 * commit another client fetched into this checkout is indistinguishable by
 * content from one this checkout made. The head, not merely some commit
 * between: a foreign
 * revert pushed on top of this round's own fix leaves that fix inside the
 * range, and adopting the revert would resolve the threads it undid. That
 * round's head, not any commit this checkout ever made: an earlier round's
 * commit stays in the reflog, and once it reaches the PR branch it is a
 * descendant of the current snapshot head like this round's own — adopting it
 * would resolve the threads of a round that never made it. The round is dated
 * to whole seconds, the only granularity a reflog entry carries. A null
 * `roundStartedAt` (no snapshot to date the round by), like any git answer that
 * is not a clear yes, is false: a caller that grants review-thread resolution
 * on it fails closed.
 */
export function createdInCheckout(
  worktreePath: string,
  base: string,
  head: string,
  roundStartedAt: number | null,
): boolean {
  if (roundStartedAt === null) return false;
  const range = gitOpt('-C', worktreePath, 'rev-list', `${base}..${head}`);
  if (range === null || range === '') return false;
  let log: string;
  try {
    // gitRaw, not gitOpt: a long-lived checkout's reflog runs past the 1 MiB
    // default, and a read that fails must not pass for "created elsewhere".
    log = gitRaw(
      '-C',
      worktreePath,
      'reflog',
      'show',
      'HEAD',
      '--date=unix',
      '--format=%H%x09%gs%x09%gd',
    ).toString('utf8');
  } catch {
    return false;
  }
  const roundStart = Math.floor(roundStartedAt / 1000);
  for (const line of log.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab <= 0 || line.slice(0, tab) !== head) continue;
    // git's entries for a commit made here: `commit`, `commit (amend)`,
    // `commit (merge)`, and a `merge`/`pull` that produced a merge commit —
    // what the clean `git merge --no-edit` the skill prescribes for an
    // advancing PR head writes, whose subject never says `commit`. A
    // fast-forward moves HEAD onto a commit made elsewhere, so it does not
    // count, and requiring git's own `Merge made by` marker keeps a future
    // wording change failing closed rather than open. Lossy decoding is fine —
    // the SHA before the tab and these ASCII subjects are all that is read.
    const subject = line.slice(tab + 1, line.lastIndexOf('\t'));
    const createdMerge =
      (subject.startsWith('merge ') ||
        subject.startsWith('pull ') ||
        subject.startsWith('pull: ')) &&
      subject.includes('Merge made by') &&
      !subject.endsWith(': Fast-forward');
    // A reflog time is whole seconds, so the round's start is compared in the
    // same unit: a commit made in the second the snapshot read the PR is this
    // round's. That second cannot be split — refusing it refuses ordinary
    // rounds, whose snapshot and own fix commit routinely share one, and
    // nothing else in the reflog orders an entry against a millisecond read.
    // NaN never compares true, so an undatable entry is not this round's.
    if (
      (subject.startsWith('commit') || createdMerge) &&
      entrySeconds(line) >= roundStart
    ) {
      return true;
    }
  }
  return false;
}

/** The time git wrote a reflog entry, in whole seconds, or NaN. The selector
 * `%gd` is the line's last field, so a commit subject holding a tab cannot
 * move it; NaN never compares true, which reads as "not this round's". */
function entrySeconds(line: string): number {
  const selector = line.slice(line.lastIndexOf('\t') + 1);
  const open = selector.indexOf('{');
  const close = selector.indexOf('}', open);
  return open < 0 || close < 0 ? NaN : Number(selector.slice(open + 1, close));
}

/**
 * Whether `ancestor` is an ancestor of (or equal to) `descendant`, asked in
 * the worktree. Exit 1 is git's "no"; anything else means it could not tell.
 */
export function isAncestor(
  worktreePath: string,
  ancestor: string,
  descendant: string,
): boolean {
  const { status } = gitProbe(
    '-C',
    worktreePath,
    'merge-base',
    '--is-ancestor',
    ancestor,
    descendant,
  );
  if (status === 0) return true;
  if (status === 1) return false;
  throw new Error(
    `git cannot compare ${ancestor.slice(0, 12)} with ${descendant.slice(0, 12)} in ${worktreePath}`,
  );
}

/**
 * Whether `push --adopt` could succeed on this checkout's own evidence: HEAD
 * builds on the round snapshot head, and this checkout created HEAD in the
 * round that snapshot started (`roundStartedAt`). Those are the two local
 * questions `push --adopt` answers before it asks the remote, and a helper
 * that prints a recovery command asks them too — a hint naming a command that
 * cannot succeed sends the round down a dead end. Presence is not origin: a
 * commit another client pulled into this checkout sits on the PR head exactly
 * like this round's own, and so does an earlier round's own commit.
 *
 * Fail-closed, because the answer is advice: no confirmed trust anchor, a
 * worktree whose git directory the clone does not keep, and any git answer
 * that is not a clear yes all mean "do not recommend adoption". Only the
 * worktree's own git directory is read — `merge-base` and `reflog show` enter
 * no submodule — so the submodule git directories are not asked about.
 */
export function adoptableInCheckout(
  paths: AutofixPrPaths,
  state: AutofixPrState,
  snapshotHead: string,
  head: string,
  roundStartedAt: number | null,
): boolean {
  // An in-place watch works in the checkout the state names, not the worktree
  // path the PR number alone derives.
  const worktreePath =
    state.inPlace === true ? state.worktreePath : paths.worktreePath;
  let trustRoot: string;
  try {
    trustRoot = trustAnchor(state);
  } catch {
    return false;
  }
  const untrusted =
    state.inPlace === true
      ? untrustedCheckoutGit(worktreePath, trustRoot)
      : untrustedGitfile(worktreePath, trustRoot);
  if (untrusted !== null) return false;
  try {
    return (
      isAncestor(worktreePath, snapshotHead, head) &&
      createdInCheckout(worktreePath, snapshotHead, head, roundStartedAt)
    );
  } catch {
    return false;
  }
}
