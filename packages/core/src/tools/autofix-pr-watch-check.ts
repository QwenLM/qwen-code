/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * In-process watch state and git-trust verification for `autofix_pr`.
 *
 * Replaces spawning `qwen autofix-pr status <pr> --no-work` on every
 * permission check while keeping the exact fail-closed invariants of
 * `status.ts`, `state.ts`, and `worktree.ts`.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import {
  canonicalWorktreePath,
  type ConfirmedWatch,
} from './autofix-pr-grants.js';

const GIT_TIMEOUT_MS = 10_000;
const GIT_LS_FILES_MAX_BUFFER = 512 * 1024 * 1024;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const MAX_CONFIG_SCAN_BYTES = 256 * 1024;
const MAX_SUBMODULE_DEPTH = 8;
const HOOKS_CACHE_TTL_MS = 10_000;
const MAX_HOOKS_CACHE_ENTRIES = 64;

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });
const CONFIG_INCLUDE_RE = /^\s*\[\s*include(?:if)?\b/im;

/** The hooks a `push` or a `sync` (fetch, merge, switch) makes git run. */
export const PUSH_SYNC_HOOKS = [
  'pre-push',
  'post-checkout',
  'post-merge',
  'reference-transaction',
] as const;

const GIT_ENV_DROP = new Set([
  'git_dir',
  'git_work_tree',
  'git_index_file',
  'git_object_directory',
  'git_common_dir',
  'git_config_count',
  'git_config_global',
  'git_config_system',
  'git_config_parameters',
  'git_default_hash',
  'git_ssh_command',
  'git_ssh',
  'git_exec_path',
  'git_template_dir',
  'git_askpass',
  'git_proxy_command',
  'git_editor',
  'git_sequence_editor',
  'git_external_diff',
  'xdg_config_home',
]);

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (GIT_ENV_DROP.has(lower) || /^git_config_(key|value)_\d+$/.test(lower)) {
      delete env[key];
    }
  }
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_NO_REPLACE_OBJECTS'] = '1';
  env['GIT_GRAFT_FILE'] = '/dev/null/grafts';
  return env;
}

function normalizeHostForUrl(host: string): string {
  return host
    .toLowerCase()
    .replace(/:0*443$/, '')
    .replace(/\.$/, '')
    .replace(/^www\.github\.com$/, 'github.com');
}

function normalizeSegment(value: string): string {
  const lower = value.toLowerCase();
  return lower.endsWith('.git') ? lower.slice(0, -4) : lower;
}

function sameRepository(
  a: { host: string; owner: string; repo: string },
  b: { host: string; owner: string; repo: string },
): boolean {
  return (
    normalizeHostForUrl(a.host) === normalizeHostForUrl(b.host) &&
    normalizeSegment(a.owner) === normalizeSegment(b.owner) &&
    normalizeSegment(a.repo) === normalizeSegment(b.repo)
  );
}

type RegularReadResult =
  | { kind: 'ok'; content: string }
  | { kind: 'missing' }
  | { kind: 'invalid' };

/**
 * Read a regular file without following symlinks and without blocking on a
 * FIFO. Any non-regular file, symlink, oversize file, or error is `invalid`.
 */
function readRegularFileUtf8(
  filePath: string,
  maxBytes: number,
): RegularReadResult {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return { kind: 'invalid' };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'invalid' };
  }
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { kind: 'invalid' };
    return { kind: 'ok', content: readFileSync(fd, 'utf8') };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'invalid' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read completion.
      }
    }
  }
}

function isWithinOrEqual(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return (
    rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

/**
 * Returns the first symlink component between `targetPath` and `stopAt`
 * (stopping at `stopAt` so OS links such as macOS `/var -> /private/var`
 * above the checkout are not tripped), or null when clean.
 */
function redirectedAncestor(targetPath: string, stopAt: string): string | null {
  try {
    const stop = path.resolve(stopAt);
    let stopReal = stop;
    try {
      stopReal = realpathSync(stopAt);
    } catch {
      // Fall back to lexical comparison when stopAt cannot be realpath'd.
    }
    for (let cur = path.resolve(targetPath); ; cur = path.dirname(cur)) {
      let isLink = false;
      try {
        isLink = lstatSync(cur).isSymbolicLink();
      } catch {
        isLink = false;
      }
      if (isLink) return cur;
      if (cur === stop) return null;
      try {
        if (realpathSync(cur) === stopReal) return null;
      } catch {
        // Keep walking past missing components to catch an ancestor link.
      }
      const parent = path.dirname(cur);
      if (parent === cur) return targetPath;
    }
  } catch {
    return targetPath;
  }
}

interface ExecGitResult {
  ok: boolean;
  code: number | null;
  stdout: Buffer;
}

function execGitAsync(
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBuffer?: number;
    probeInspection?: boolean;
  },
): Promise<ExecGitResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ ok: false, code: null, stdout: Buffer.alloc(0) });
  }
  return new Promise((resolvePromise) => {
    const gitArgs = options.probeInspection
      ? ['-c', 'core.fsmonitor=false', ...args]
      : [
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ];
    execFile(
      'git',
      gitArgs,
      {
        encoding: 'buffer',
        env: options.env,
        signal: options.signal,
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout) => {
        const buf = Buffer.isBuffer(stdout)
          ? stdout
          : Buffer.from(stdout ?? '', 'utf8');
        if (!err) {
          resolvePromise({ ok: true, code: 0, stdout: buf });
          return;
        }
        const code =
          typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code as number)
            : null;
        resolvePromise({ ok: false, code, stdout: buf });
      },
    );
  });
}

function parseWorktreePathsZ(nulOutput: string): string[] {
  const paths: string[] = [];
  for (const field of nulOutput.split('\0')) {
    if (field.startsWith('worktree ')) {
      paths.push(field.slice('worktree '.length));
    }
  }
  return paths;
}

async function listCloneWorktreeRoots(
  targetDir: string,
  signal?: AbortSignal,
): Promise<string[] | null> {
  const env = sanitizedGitEnv();
  const z = await execGitAsync(
    ['-C', targetDir, 'worktree', 'list', '--porcelain', '-z'],
    { env, signal },
  );
  if (z.ok) {
    const roots = parseWorktreePathsZ(z.stdout.toString('utf8'));
    return roots.length > 0 ? roots : null;
  }
  const plain = await execGitAsync(
    ['-C', targetDir, 'worktree', 'list', '--porcelain'],
    { env, signal },
  );
  if (!plain.ok) return null;
  const first = plain.stdout
    .toString('utf8')
    .replace(/\r\n/g, '\n')
    .split('\n')[0];
  if (!first || !first.startsWith('worktree ')) return null;
  return [first.slice('worktree '.length)];
}

function normalizeRootLookupKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function filterNonNestedRoots(roots: string[]): string[] {
  const tmpRoots = new Set<string>();
  for (const other of roots) {
    tmpRoots.add(normalizeRootLookupKey(path.join(other, '.qwen', 'tmp')));
  }
  return roots.filter((r) => {
    let cur = normalizeRootLookupKey(r);
    while (true) {
      if (tmpRoots.has(cur)) return false;
      const parent = path.dirname(cur);
      if (parent === cur) return true;
      cur = parent;
    }
  });
}

function asGitNames(base: string, named: string): string {
  return realpathSync.native(
    path.isAbsolute(named) ? named : `${base}${path.sep}${named}`,
  );
}

function gitfilePointer(text: string): string | null {
  if (!text.startsWith('gitdir: ')) return null;
  const pointer = text.slice('gitdir: '.length).replace(/[\r\n]+$/, '');
  if (pointer === '' || pointer.includes('\0') || /[\r\n]/.test(pointer)) {
    return null;
  }
  return pointer;
}

function vouchesForClone(
  root: string,
  genuineCommon: string,
  genuineWorktrees: string,
): boolean {
  const dotGit = path.join(root, '.git');
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) return false;
  if (st.isDirectory()) {
    try {
      return realpathSync.native(dotGit) === genuineCommon;
    } catch {
      return false;
    }
  }
  if (!st.isFile()) return false;
  const read = readRegularFileUtf8(dotGit, MAX_CONFIG_SCAN_BYTES);
  if (read.kind !== 'ok') return false;
  const pointer = gitfilePointer(read.content);
  if (pointer === null) return false;
  let entry: string;
  try {
    entry = asGitNames(root, pointer);
  } catch {
    return false;
  }
  if (path.dirname(entry) !== genuineWorktrees) return false;
  const backRead = readRegularFileUtf8(
    path.join(entry, 'gitdir'),
    MAX_CONFIG_SCAN_BYTES,
  );
  if (backRead.kind !== 'ok') return false;
  const back = backRead.content.replace(/[\r\n]+$/, '');
  try {
    return asGitNames(entry, back) === realpathSync.native(dotGit);
  } catch {
    return false;
  }
}

function vouchedScanRoots(roots: string[]): string[] {
  if (roots.length === 0) return [];
  const main = roots[0]!;
  const notNested = filterNonNestedRoots(roots);
  if (notNested.length === 0) return [];
  let genuineCommon: string;
  let genuineWorktrees: string;
  try {
    const dotGit = path.join(main, '.git');
    genuineCommon = realpathSync.native(existsSync(dotGit) ? dotGit : main);
    genuineWorktrees = realpathSync.native(
      path.join(genuineCommon, 'worktrees'),
    );
  } catch {
    return notNested.slice(0, 1);
  }
  return notNested.filter(
    (r) => r === main || vouchesForClone(r, genuineCommon, genuineWorktrees),
  );
}

function anchorStoreRoot(): string {
  return (
    process.env['QWEN_AUTOFIX_ANCHOR_DIR'] ??
    path.join(os.homedir(), '.qwen', 'autofix-anchors')
  );
}

function anchorPathFor(
  repository: { host: string; owner: string; repo: string },
  prNumber: number,
  cloneRoot: string,
): { storeRoot: string; file: string } {
  // The configured store root is the user's own layout, not the PR's: a
  // dotfiles-managed `~/.qwen` or a store symlinked to another volume is
  // benign, and the CLI's `readAnchor` reads through it. Resolve it so the
  // ancestor walk below starts INSIDE the store — otherwise the root itself
  // reads as a redirect and every anchor there is refused forever, with a
  // "re-run prepare" remedy that writes back through the same link.
  const configured = anchorStoreRoot();
  let storeRoot = configured;
  try {
    storeRoot = realpathSync.native(configured);
  } catch {
    // Missing or unresolvable: keep the configured spelling; the read below
    // then reports the anchor as unconfirmed, which is the truthful answer.
  }
  const slug = [
    normalizeHostForUrl(repository.host).replace(/:/g, '@'),
    normalizeSegment(repository.owner),
    normalizeSegment(repository.repo),
  ]
    .join('+')
    .replace(/[^a-z0-9._@+-]/g, '_');
  const cloneKey = createHash('sha256')
    .update(path.resolve(cloneRoot))
    .digest('hex')
    .slice(0, 16);
  return {
    storeRoot,
    file: path.join(storeRoot, slug, `${cloneKey}-pr-${prNumber}.json`),
  };
}

function readConfirmedTrustRoot(
  state: { host: string; owner: string; repo: string },
  prNumber: number,
  cloneRoot: string,
): string | null {
  const { storeRoot, file } = anchorPathFor(state, prNumber, cloneRoot);
  if (redirectedAncestor(file, storeRoot) !== null) return null;
  const read = readRegularFileUtf8(file, MAX_STATE_BYTES);
  if (read.kind !== 'ok') return null;
  try {
    const parsed = JSON.parse(read.content) as Record<string, unknown>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed['trustRoot'] !== 'string' ||
      parsed['trustRoot'].length === 0 ||
      typeof parsed['host'] !== 'string' ||
      typeof parsed['owner'] !== 'string' ||
      typeof parsed['repo'] !== 'string'
    ) {
      return null;
    }
    if (
      !sameRepository(
        {
          host: parsed['host'],
          owner: parsed['owner'],
          repo: parsed['repo'],
        },
        state,
      )
    ) {
      return null;
    }
    return parsed['trustRoot'];
  } catch {
    return null;
  }
}

function untrustedGitfile(
  worktreePath: string,
  resolvedCommon: string,
): boolean {
  const dotGit = path.join(worktreePath, '.git');
  const read = readRegularFileUtf8(dotGit, MAX_CONFIG_SCAN_BYTES);
  if (read.kind !== 'ok') return true;
  const pointer = gitfilePointer(read.content);
  if (pointer === null) return true;
  try {
    const entry = asGitNames(worktreePath, pointer);
    const entries = realpathSync.native(path.join(resolvedCommon, 'worktrees'));
    if (path.dirname(entry) !== entries) return true;
    const backRead = readRegularFileUtf8(
      path.join(entry, 'gitdir'),
      MAX_CONFIG_SCAN_BYTES,
    );
    if (backRead.kind !== 'ok') return true;
    const back = backRead.content.replace(/[\r\n]+$/, '');
    return asGitNames(entry, back) !== realpathSync.native(dotGit);
  } catch {
    return true;
  }
}

function untrustedCheckoutGit(
  worktreePath: string,
  resolvedCommon: string,
): boolean {
  const dotGit = path.join(worktreePath, '.git');
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    return true;
  }
  if (st.isSymbolicLink()) return true;
  if (st.isFile()) return untrustedGitfile(worktreePath, resolvedCommon);
  if (!st.isDirectory()) return true;
  try {
    return realpathSync.native(dotGit) !== resolvedCommon;
  } catch {
    return true;
  }
}

async function untrustedSubmodulesIn(
  dir: string,
  resolvedCommon: string,
  depth: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await execGitAsync(['-C', dir, 'ls-files', '--stage', '-z'], {
    env: sanitizedGitEnv(),
    signal,
    maxBuffer: GIT_LS_FILES_MAX_BUFFER,
  });
  if (!res.ok) return true;
  let listed: string;
  try {
    listed = STRICT_UTF8.decode(res.stdout);
  } catch {
    return true;
  }
  for (const record of listed.split('\0')) {
    if (!record.startsWith('160000 ')) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) return true;
    const subPath = record.slice(tab + 1);
    const sub = path.join(dir, subPath);
    const dotGit = path.join(sub, '.git');
    let subStat;
    try {
      subStat = lstatSync(sub);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return true;
    }
    if (subStat.isSymbolicLink()) return true;
    let gitStat;
    try {
      gitStat = lstatSync(dotGit);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return true;
    }
    if (gitStat.isSymbolicLink() || !gitStat.isFile()) return true;
    const read = readRegularFileUtf8(dotGit, MAX_CONFIG_SCAN_BYTES);
    if (read.kind !== 'ok') return true;
    const pointer = gitfilePointer(read.content);
    if (pointer === null) return true;
    let entry: string;
    try {
      entry = asGitNames(sub, pointer);
    } catch {
      return true;
    }
    const inside = path.relative(resolvedCommon, entry);
    if (
      inside === '' ||
      inside === '..' ||
      inside.startsWith(`..${path.sep}`) ||
      path.isAbsolute(inside)
    ) {
      return true;
    }
    if (depth + 1 >= MAX_SUBMODULE_DEPTH) return true;
    if (await untrustedSubmodulesIn(sub, resolvedCommon, depth + 1, signal)) {
      return true;
    }
  }
  return false;
}

interface ParsedWatchState {
  version: 1;
  prNumber: number;
  host: string;
  owner: string;
  repo: string;
  sessionId: string;
  worktreePath: string;
  preparedAt: string | null;
  ended: unknown;
  inPlace: boolean;
  autonomous: boolean;
  watchTask: string | null;
}

/** A task id as `schedule` mints it, and as the CLI's state reader requires
 * it (`packages/serve/src/support/commands/autofix-pr/state.ts`). */
const WATCH_TASK_RE = /^[0-9a-f]{12}$/;

const STATE_SHA_RE = /^[0-9a-f]{40,64}$/;
/** `@qwen-code/serve/support/commands/review/lib/gh-hostname.js`. */
const STATE_HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?$/;
const STATE_OWNER_RE = /^(?!-)[A-Za-z0-9._-]+$/;
const STATE_REPO_RE = /^[A-Za-z0-9._-]+$/;
const STATE_SHELL_SPECIAL = /[;&|$`<>()'"{}!#]/;
const STATE_WATCH_INTERVALS: readonly number[] = [1, 2, 5, 10, 15, 30, 60];
const STATE_MAX_INSTRUCTIONS = 2000;

const stateWord = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && !v.startsWith('-');
const stateObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const stateSha = (v: unknown): boolean =>
  typeof v === 'string' && STATE_SHA_RE.test(v);
const stateStringList = (v: unknown): boolean =>
  Array.isArray(v) && v.every((item) => typeof item === 'string');

/** `isBranchName` in the CLI's state reader: `git check-ref-format --branch`
 * without running git. */
function stateBranchName(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  return !(
    v === '' ||
    v === '@' ||
    v.startsWith('-') ||
    v.endsWith('/') ||
    v.endsWith('.') ||
    [...v].some((char) => char.charCodeAt(0) <= 0x20 || char === '\x7f') ||
    /[~^:?*[\\]/.test(v) ||
    v.includes('..') ||
    v.includes('@{') ||
    v.includes('//') ||
    v.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))
  );
}

function stateWatchOptions(v: unknown, saved: boolean): boolean {
  if (!stateObject(v)) return false;
  const instructions = v['instructions'];
  return (
    STATE_WATCH_INTERVALS.includes(v['every'] as number) &&
    typeof v['reply'] === 'boolean' &&
    (v['resolve'] === undefined || typeof v['resolve'] === 'boolean') &&
    typeof instructions === 'string' &&
    instructions.length <= STATE_MAX_INSTRUCTIONS &&
    !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(instructions) &&
    // `test` coerces, as it does there: a 12-digit number passes the reader
    // and is refused later by `assertWatching`, not by the state's shape.
    (v['task'] === undefined || WATCH_TASK_RE.test(String(v['task']))) &&
    (!saved || v['task'] === undefined)
  );
}

/**
 * Whether the CLI's own reader would refuse this state: the rules of
 * `stateDefect` (`packages/serve/src/support/commands/autofix-pr/state.ts`),
 * mirrored because core imports neither the CLI nor the serve package. Both
 * readers of a state file decide on it — the preflight picks a skip reason
 * that has the round delete a task, and `inspectConfirmedWatch` lets helpers
 * run without a prompt — so a state the CLI refuses must be refused here too,
 * in every field, not only the ones these decisions read.
 */
function cliRefusesState(r: Record<string, unknown>): boolean {
  const commandSafe = (v: unknown) =>
    typeof v === 'string' && !STATE_SHELL_SPECIAL.test(v);
  if (
    !stateWord(r['remote']) ||
    !stateBranchName(r['remote']) ||
    !commandSafe(r['remote'])
  ) {
    return true;
  }
  if (!stateWord(r['pushTarget'])) return true;
  if (!stateWord(r['headRefName']) || !stateBranchName(r['headRefName'])) {
    return true;
  }
  if (
    !stateWord(r['baseRefName']) ||
    !stateBranchName(r['baseRefName']) ||
    !commandSafe(r['baseRefName'])
  ) {
    return true;
  }
  const owner = r['owner'];
  const repo = r['repo'];
  if (
    typeof owner !== 'string' ||
    typeof repo !== 'string' ||
    !STATE_OWNER_RE.test(owner) ||
    !STATE_REPO_RE.test(repo) ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..'
  ) {
    return true;
  }
  if (
    typeof r['host'] !== 'string' ||
    !STATE_HOSTNAME_RE.test(r['host']) ||
    !stateSha(r['lastKnownHeadSha']) ||
    !Array.isArray(r['pushedShas']) ||
    !r['pushedShas'].every(stateSha) ||
    !stateStringList(r['handledCommentIds']) ||
    !stateStringList(r['postedCommentIds'])
  ) {
    return true;
  }
  for (const key of ['handledChecks', 'rerunChecks', 'heldChecks']) {
    if (r[key] !== undefined && !stateStringList(r[key])) return true;
  }
  if (
    r['deferredRuns'] !== undefined &&
    !(
      Array.isArray(r['deferredRuns']) &&
      r['deferredRuns'].every((n) => Number.isInteger(n))
    )
  ) {
    return true;
  }
  if (r['pendingPosts'] !== undefined) {
    const posts = r['pendingPosts'];
    if (
      !Array.isArray(posts) ||
      !posts.every(
        (post) =>
          stateObject(post) &&
          (post['where'] === 'summary' || Number.isInteger(post['where'])) &&
          stateStringList(post['handled']) &&
          typeof post['bodyHash'] === 'string' &&
          typeof post['sha'] === 'string' &&
          (post['needsHuman'] === undefined ||
            stateStringList(post['needsHuman'])),
      )
    ) {
      return true;
    }
  }
  if (
    r['pushCount'] !== undefined &&
    !(Number.isInteger(r['pushCount']) && (r['pushCount'] as number) >= 0)
  ) {
    return true;
  }
  const lastPush = r['lastPush'];
  if (
    lastPush !== undefined &&
    !(
      stateObject(lastPush) &&
      stateSha(lastPush['sha']) &&
      typeof lastPush['snapshotRoundId'] === 'string' &&
      lastPush['snapshotRoundId'].length > 0
    )
  ) {
    return true;
  }
  if (r['watch'] !== undefined && !stateWatchOptions(r['watch'], false)) {
    return true;
  }
  if (
    r['lastWatch'] !== undefined &&
    !stateWatchOptions(r['lastWatch'], true)
  ) {
    return true;
  }
  if (
    r['needsHuman'] !== undefined &&
    !(
      Array.isArray(r['needsHuman']) &&
      r['needsHuman'].every(
        (item) =>
          stateObject(item) &&
          typeof item['sha'] === 'string' &&
          typeof item['at'] === 'string' &&
          typeof item['text'] === 'string',
      )
    )
  ) {
    return true;
  }
  const reported = r['reportedNeedsHuman'];
  if (
    reported !== undefined &&
    !(
      stateObject(reported) &&
      stateSha(reported['sha']) &&
      stateStringList(reported['texts'])
    )
  ) {
    return true;
  }
  if (
    r['failingChecks'] !== undefined &&
    !(
      Array.isArray(r['failingChecks']) &&
      r['failingChecks'].every(
        (check) =>
          stateObject(check) &&
          typeof check['identity'] === 'string' &&
          typeof check['check'] === 'string' &&
          stateSha(check['head']) &&
          Number.isInteger(check['pushes']) &&
          (check['pushes'] as number) >= 0 &&
          (check['lastPush'] === undefined || stateSha(check['lastPush'])) &&
          (check['unanswered'] === undefined ||
            (Array.isArray(check['unanswered']) &&
              check['unanswered'].every(
                (entry) =>
                  stateObject(entry) &&
                  stateSha(entry['sha']) &&
                  Number.isInteger(entry['pushes']) &&
                  (entry['pushes'] as number) >= 0,
              ))),
      )
    )
  ) {
    return true;
  }
  if (r['preparedAt'] !== undefined && typeof r['preparedAt'] !== 'string') {
    return true;
  }
  const ended = r['ended'];
  if (
    ended !== undefined &&
    !(
      stateObject(ended) &&
      typeof ended['at'] === 'string' &&
      typeof ended['reason'] === 'string'
    )
  ) {
    return true;
  }
  // `false` is a defect there, not a worktree watch: only `true` is written.
  if (r['inPlace'] !== undefined && r['inPlace'] !== true) return true;
  if (r['inPlaceWatch'] !== undefined && r['inPlaceWatch'] !== true)
    return true;
  if (r['autonomous'] !== undefined && r['autonomous'] !== true) return true;
  return false;
}

function parseWatchState(raw: string): ParsedWatchState | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return null;
  }
  const r = obj as Record<string, unknown>;
  if (
    r['version'] !== 1 ||
    typeof r['prNumber'] !== 'number' ||
    !Number.isSafeInteger(r['prNumber']) ||
    r['prNumber'] < 1 ||
    typeof r['host'] !== 'string' ||
    r['host'].length === 0 ||
    typeof r['owner'] !== 'string' ||
    r['owner'].length === 0 ||
    typeof r['repo'] !== 'string' ||
    r['repo'].length === 0 ||
    typeof r['sessionId'] !== 'string' ||
    typeof r['worktreePath'] !== 'string' ||
    r['worktreePath'].length === 0
  ) {
    return null;
  }
  // The CLI's reader is the authority on the whole state, not only the fields
  // these decisions read: a value it would refuse must not select a skip
  // reason that has the round delete a live watch's task, nor be confirmed.
  if (cliRefusesState(r)) return null;
  const preparedAt = r['preparedAt'];
  const watchObj = r['watch'];
  const rawTask = stateObject(watchObj) ? watchObj['task'] : undefined;
  const watchTask = typeof rawTask === 'string' ? rawTask : null;
  return {
    version: 1,
    prNumber: r['prNumber'],
    host: r['host'],
    owner: r['owner'],
    repo: r['repo'],
    sessionId: r['sessionId'],
    worktreePath: r['worktreePath'],
    preparedAt: typeof preparedAt === 'string' ? preparedAt : null,
    ended: r['ended'] ?? null,
    inPlace: r['inPlace'] === true,
    autonomous: r['autonomous'] === true,
    watchTask,
  };
}

const FIX_FRESH_MS = 90_000;
const FIX_MAX_AGE_MS = 255 * 60_000;
const FIX_CLOCK_SKEW_MS = 60_000;
const FIX_ATTEMPT_RE = /^[0-9a-f]{12}$/;

/**
 * Whether a fix of this watch is live in the worktree. Only the answer is
 * relayed: the marker's own strings are workspace-derived free text, and the
 * skill selects its `fix_in_flight` answer by that reason alone.
 */
function hasFreshFixMarker(
  root: string,
  pr: number,
  now = Date.now(),
): boolean {
  const fixPath = path.join(root, '.qwen', 'tmp', `autofix-pr-${pr}-fix.json`);
  if (redirectedAncestor(fixPath, root) !== null) return false;
  let st;
  try {
    st = lstatSync(fixPath);
  } catch {
    return false;
  }
  if (!st.isFile() || st.isSymbolicLink()) return false;
  // Same bounds as the CLI's `freshAttempt`: a marker whose mtime lies ahead
  // of this clock is not a live fix. Without the upper bound `now - mtime`
  // goes negative, the probe would answer `fix_in_flight` on every tick, and
  // no helper would ever get to clear the marker.
  if (st.mtimeMs > now + FIX_CLOCK_SKEW_MS) return false;
  if (now - st.mtimeMs > FIX_FRESH_MS) return false;
  const read = readRegularFileUtf8(fixPath, MAX_STATE_BYTES);
  if (read.kind !== 'ok') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  const v = parsed as Record<string, unknown>;
  // The same shapes the CLI's `isFixAttempt` requires of the marker it wrote.
  if (
    v['version'] !== 1 ||
    typeof v['attempt'] !== 'string' ||
    !FIX_ATTEMPT_RE.test(v['attempt']) ||
    typeof v['task'] !== 'string' ||
    typeof v['head'] !== 'string' ||
    typeof v['startedAt'] !== 'string'
  ) {
    return false;
  }
  const started = Date.parse(v['startedAt']);
  if (
    !Number.isFinite(started) ||
    started > now + FIX_CLOCK_SKEW_MS ||
    now - started >= FIX_MAX_AGE_MS
  ) {
    return false;
  }
  return true;
}

/** A watch-state file one of the clone's roots holds for the PR. */
interface WatchStateCandidate {
  root: string;
  state: ParsedWatchState;
  worktreeExists: boolean;
}

/**
 * The clone's watch-state files for `pr`, classified once for both readers of
 * them. `sawUnusablePath` is a path that is there but is no plain file, or
 * reaches it through a redirected ancestor — not absence, so the preflight
 * must not read it as "no watch"; `sawInvalidState` is a file that could not
 * be read or parsed, or belongs to another PR.
 */
function scanWatchStates(
  scanRoots: readonly string[],
  pr: number,
): {
  selected: WatchStateCandidate | null;
  sawInvalidState: boolean;
  sawUnusablePath: boolean;
} {
  let selected: WatchStateCandidate | null = null;
  let sawInvalidState = false;
  let sawUnusablePath = false;
  for (const root of scanRoots) {
    const statePath = path.join(
      root,
      '.qwen',
      'tmp',
      `autofix-pr-${pr}-state.json`,
    );
    let st;
    try {
      st = lstatSync(statePath);
    } catch (err) {
      // Absent in this root is normal: a watch lives in one clone only, and
      // a cleaned-up watch leaves nothing behind.
      if ((err as { code?: unknown }).code !== 'ENOENT') sawUnusablePath = true;
      continue;
    }
    if (
      !st.isFile() ||
      st.isSymbolicLink() ||
      redirectedAncestor(statePath, root) !== null
    ) {
      sawUnusablePath = true;
      continue;
    }
    const read = readRegularFileUtf8(statePath, MAX_STATE_BYTES);
    if (read.kind !== 'ok') {
      sawInvalidState = true;
      continue;
    }
    const parsed = parseWatchState(read.content);
    if (!parsed || parsed.prNumber !== pr) {
      sawInvalidState = true;
      continue;
    }
    const candidateWt = parsed.inPlace
      ? parsed.worktreePath
      : path.join(root, '.qwen', 'tmp', `autofix-pr-${pr}`);
    const wtExists = existsSync(candidateWt);
    if (selected === null || (!selected.worktreeExists && wtExists)) {
      selected = { root, state: parsed, worktreeExists: wtExists };
    }
  }
  return { selected, sawInvalidState, sawUnusablePath };
}

/**
 * In-process read-only preflight for `round-begin`: short-circuits stale,
 * ended, superseded-task, or fix-in-flight rounds without spawning a CLI
 * subprocess or prompting the user. Returns `null` when the watch is active
 * for this session (or on any ambiguity/error) so `stillPrepared()` runs its
 * full fail-closed trust checks.
 */
export async function probeRoundBeginSkip(
  config: Config,
  pr: number,
  task: string | undefined,
  signal: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (signal.aborted) return null;
  const roots = await listCloneWorktreeRoots(config.getTargetDir(), signal);
  if (!roots || roots.length === 0) return null;
  const scanRoots = vouchedScanRoots(roots);

  const scan = scanWatchStates(scanRoots, pr);
  // A path it could not read is not "no watch": that would have the task
  // deleted. Fall through to the full fail-closed check instead.
  if (scan.sawInvalidState || scan.sawUnusablePath) return null;
  const selected = scan.selected;
  if (selected === null) {
    return { action: 'skip', reason: 'not_prepared', pr };
  }
  const { root, state } = selected;
  // Every payload is the coded reason and the PR number, never the state's
  // own strings: `ended.reason` is free text the CLI writes (a branch held by
  // another checkout, uncommitted changes), and relaying it verbatim would
  // hand a process that can write the clone's `.qwen/tmp` a prompt-free line
  // into the model's context. The skill selects each answer by `reason`.
  if (state.ended !== null) {
    return { action: 'skip', reason: 'watch_stopped', pr };
  }
  if (state.sessionId !== config.getSessionId()) {
    return { action: 'skip', reason: 'watched_elsewhere', pr };
  }
  if (task !== undefined && state.watchTask !== task) {
    return { action: 'skip', reason: 'task_replaced', pr };
  }
  if (hasFreshFixMarker(root, pr)) {
    return { action: 'skip', reason: 'fix_in_flight', pr };
  }
  return null;
}

export type WatchInspectionResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Verify in-process that `prepared` is still active, owned by this session,
 * matches the on-disk state file, and has a trusted git directory anchored to
 * this clone. Any missing, unreadable, symlinked, tampered, or untrusted state
 * fails closed.
 */
export async function inspectConfirmedWatch(
  config: Config,
  prepared: ConfirmedWatch,
  signal: AbortSignal,
  options?: { forUnattended?: boolean },
): Promise<WatchInspectionResult> {
  const pr = prepared.pr;
  if (signal.aborted) {
    return { ok: false, reason: `PR #${pr} watch verification cancelled` };
  }
  const targetDir = config.getTargetDir();
  if (
    canonicalWorktreePath(targetDir) !==
    canonicalWorktreePath(prepared.targetDir)
  ) {
    return {
      ok: false,
      reason: `PR #${pr} of ${prepared.repo} has no watch in this clone`,
    };
  }
  const roots = await listCloneWorktreeRoots(targetDir, signal);
  if (!roots || roots.length === 0) {
    return {
      ok: false,
      reason: `PR #${pr} of ${prepared.repo} has no watch in this clone`,
    };
  }
  const cloneRoot = roots[0]!;
  const scanRoots = vouchedScanRoots(roots);

  // A path that is there but is no plain file is not a watch this can
  // confirm; the checks below still decide on whichever state was selected.
  const { selected, sawInvalidState } = scanWatchStates(scanRoots, pr);
  if (selected === null) {
    return {
      ok: false,
      reason: sawInvalidState
        ? `PR #${pr} state file is invalid or belongs to another PR`
        : `PR #${pr} of ${prepared.repo} has no watch in this clone`,
    };
  }
  const { root: selectedRoot, state } = selected;
  if (
    `${state.owner}/${state.repo}`.toLowerCase() !== prepared.repo.toLowerCase()
  ) {
    return {
      ok: false,
      reason: `PR #${pr} of ${prepared.repo} has no watch in this clone`,
    };
  }
  if (
    prepared.host !== null &&
    normalizeHostForUrl(state.host) !== normalizeHostForUrl(prepared.host)
  ) {
    return {
      ok: false,
      reason: `PR #${pr} here is a watch of another host`,
    };
  }
  if (state.sessionId !== config.getSessionId()) {
    return {
      ok: false,
      reason: `PR #${pr} is watched by another session`,
    };
  }
  if (state.preparedAt !== prepared.preparedAt) {
    return {
      ok: false,
      reason: `the watch of PR #${pr} was prepared again elsewhere since`,
    };
  }
  if (state.ended !== null) {
    return {
      ok: false,
      reason: `the watch of PR #${pr} was ended`,
    };
  }
  if (
    options?.forUnattended &&
    state.autonomous !== Boolean(prepared.autonomous)
  ) {
    return {
      ok: false,
      reason: `the watch of PR #${pr} does not match the prepared autonomous mode`,
    };
  }
  if (
    options?.forUnattended &&
    state.inPlace &&
    !(state.autonomous && prepared.autonomous && prepared.authorCanPush)
  ) {
    return {
      ok: false,
      reason: `PR #${pr} is an in-place watch: its fixes run in the user's own checkout, always attended`,
    };
  }
  if (state.inPlace !== Boolean(prepared.inPlace)) {
    return {
      ok: false,
      reason: `the worktree of PR #${pr} is not the one prepared`,
    };
  }

  const actualWorktreePath = state.inPlace
    ? state.worktreePath
    : path.join(selectedRoot, '.qwen', 'tmp', `autofix-pr-${pr}`);
  let wtStat;
  try {
    wtStat = lstatSync(actualWorktreePath);
  } catch {
    return {
      ok: false,
      reason: `the worktree of PR #${pr} is not the one prepared`,
    };
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
    return {
      ok: false,
      reason: `the worktree of PR #${pr} is not the one prepared`,
    };
  }
  if (
    !state.inPlace &&
    redirectedAncestor(actualWorktreePath, selectedRoot) !== null
  ) {
    return {
      ok: false,
      reason: `the worktree of PR #${pr} is not the one prepared`,
    };
  }
  if (
    canonicalWorktreePath(actualWorktreePath) !== prepared.worktree ||
    canonicalWorktreePath(state.worktreePath) !== prepared.worktree
  ) {
    return {
      ok: false,
      reason: `the worktree of PR #${pr} is not the one prepared`,
    };
  }

  // An anchor that is absent, unreadable, unparseable or names another
  // repository is an unconfirmed clone — a cleaned anchor store or a
  // different HOME says nothing about the PR's tree, so it gets the same
  // actionable remedy the CLI's `trustAnchor()` gives, not a tamper report.
  const unconfirmedAnchor = {
    ok: false as const,
    reason: `PR #${pr} has no confirmed trust anchor; re-run \`qwen autofix-pr prepare ${pr}\` (or resume it) to confirm the clone before its worktree can be validated`,
  };
  const trustRoot = readConfirmedTrustRoot(state, pr, cloneRoot);
  if (trustRoot === null) return unconfirmedAnchor;
  const commonRes = await execGitAsync(
    ['-C', trustRoot, 'rev-parse', '--git-common-dir'],
    { env: sanitizedGitEnv(), signal },
  );
  if (!commonRes.ok) return unconfirmedAnchor;
  let resolvedCommon: string;
  try {
    const commonRaw = commonRes.stdout
      .toString('utf8')
      .replace(/\r\n/g, '\n')
      .trim();
    if (commonRaw === '') return unconfirmedAnchor;
    resolvedCommon = realpathSync.native(path.resolve(trustRoot, commonRaw));
  } catch {
    return unconfirmedAnchor;
  }

  const gitBad = state.inPlace
    ? untrustedCheckoutGit(actualWorktreePath, resolvedCommon)
    : untrustedGitfile(actualWorktreePath, resolvedCommon);
  if (gitBad) {
    return {
      ok: false,
      reason: `PR #${pr}'s worktree hands git a config the PR's tree controls`,
    };
  }
  if (
    await untrustedSubmodulesIn(actualWorktreePath, resolvedCommon, 0, signal)
  ) {
    return {
      ok: false,
      reason: `PR #${pr}'s worktree hands git a config the PR's tree controls`,
    };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Cached git hooksPath inspection for `sync` / `push`
// ---------------------------------------------------------------------------

interface HooksConfigCacheEntry {
  envSig: string;
  dotGitSig: string;
  configSigs: Array<{ path: string; sig: string }>;
  hooksDir: string;
  configured: boolean;
  cachedAt: number;
}

const hooksConfigCache = new Map<string, HooksConfigCacheEntry>();

export function resetHooksConfigCacheForTests(): void {
  hooksConfigCache.clear();
}

const HOOKS_ENV_KEYS = [
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'HOME',
  'XDG_CONFIG_HOME',
] as const;

/**
 * The transport variables `networkGitEnv()` puts back after sanitizing, so a
 * `push`/`sync` still connects and authenticates as the user.
 */
const USER_TRANSPORT_ENV = [
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'XDG_CONFIG_HOME',
] as const;

/**
 * The environment of the git calls this gate stands in front of. `push` and
 * `sync` run under `networkGitEnv()`, which drops the discovery redirects
 * (`GIT_DIR` and friends); inspecting `process.env` verbatim would resolve
 * `core.hooksPath` in a different repository than the one about to push, and
 * answer "no PR hooks" for a worktree whose `pre-push` the PR wrote.
 */
function hooksGitEnv(): NodeJS.ProcessEnv {
  const env = sanitizedGitEnv();
  for (const key of USER_TRANSPORT_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // `git config` honours the deprecated GIT_CONFIG file while `git push`
  // resolves hooks without it, so leaving it in would let the probe read a
  // different config than the push uses — the same divergence GIT_DIR had.
  delete env['GIT_CONFIG'];
  env['GIT_TERMINAL_PROMPT'] = '0';
  return env;
}

function hooksEnvSignature(env: NodeJS.ProcessEnv): string {
  return HOOKS_ENV_KEYS.map((k) => `${k}=${env[k] ?? ''}`).join('\0');
}

function lstatSignature(
  filePath: string,
  allowDirectory: boolean,
): string | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) return null;
    if (st.isFile()) {
      return `f:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    }
    if (allowDirectory && st.isDirectory()) {
      return `d:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    }
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : null;
  }
}

function isNullDevice(p: string): boolean {
  return p === '/dev/null' || p.toUpperCase() === 'NUL';
}

/**
 * The git dirs of `worktree` read from the filesystem alone, so the config
 * signatures can be taken BEFORE the git probe they vouch for. Git's own
 * answer is checked against this afterwards; a layout this cannot describe
 * simply is not cached.
 */
function localGitDirs(
  worktree: string,
): { gitDir: string; commonDir: string } | null {
  const dotGit = path.join(worktree, '.git');
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return null;
  if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
  if (!st.isFile()) return null;
  const read = readRegularFileUtf8(dotGit, MAX_CONFIG_SCAN_BYTES);
  if (read.kind !== 'ok') return null;
  const pointer = gitfilePointer(read.content);
  if (pointer === null) return null;
  const gitDir = path.resolve(worktree, pointer);
  const parent = path.dirname(gitDir);
  const commonDir =
    path.basename(parent) === 'worktrees' ? path.dirname(parent) : gitDir;
  return { gitDir, commonDir };
}

function collectGitConfigPaths(
  worktree: string,
  gitDir: string,
  commonDir: string,
  originFile: string | null,
  env: NodeJS.ProcessEnv,
): string[] {
  const candidates = new Set<string>();
  candidates.add(path.resolve(worktree, commonDir, 'config'));
  candidates.add(path.resolve(worktree, gitDir, 'config.worktree'));
  if (originFile) {
    candidates.add(path.resolve(worktree, originFile));
  }
  const globalOverride = env['GIT_CONFIG_GLOBAL'];
  if (globalOverride !== undefined) {
    if (globalOverride !== '' && !isNullDevice(globalOverride)) {
      // Relative to the worktree, as `git -C <worktree>` resolves it — not to
      // this process's cwd, or the signature watches a file git never read.
      candidates.add(path.resolve(worktree, globalOverride));
    }
  } else {
    const home = os.homedir();
    candidates.add(path.join(home, '.gitconfig'));
    const xdg = env['XDG_CONFIG_HOME'] || path.join(home, '.config');
    candidates.add(path.join(xdg, 'git', 'config'));
  }
  const noSystem = (env['GIT_CONFIG_NOSYSTEM'] ?? '').toLowerCase();
  if (noSystem !== '1' && noSystem !== 'true' && noSystem !== 'yes') {
    const sysOverride = env['GIT_CONFIG_SYSTEM'];
    if (sysOverride !== undefined) {
      if (sysOverride !== '' && !isNullDevice(sysOverride)) {
        candidates.add(path.resolve(worktree, sysOverride));
      }
    } else if (process.platform !== 'win32') {
      candidates.add('/etc/gitconfig');
    }
  }
  return [...candidates];
}

function buildConfigSigsIfCacheable(
  configPaths: string[],
  env: NodeJS.ProcessEnv,
): Array<{ path: string; sig: string }> | null {
  if (
    env['GIT_CONFIG'] !== undefined ||
    env['GIT_CONFIG_COUNT'] !== undefined ||
    env['GIT_CONFIG_PARAMETERS'] !== undefined
  ) {
    return null;
  }
  const sigs: Array<{ path: string; sig: string }> = [];
  for (const configPath of configPaths) {
    const sig = lstatSignature(configPath, false);
    if (sig === null) return null;
    if (sig !== 'missing') {
      const read = readRegularFileUtf8(configPath, MAX_CONFIG_SCAN_BYTES);
      if (read.kind !== 'ok' || CONFIG_INCLUDE_RE.test(read.content)) {
        return null;
      }
    }
    sigs.push({ path: configPath, sig });
  }
  return sigs;
}

function isHooksCacheEntryValid(
  worktree: string,
  entry: HooksConfigCacheEntry,
  now: number,
): boolean {
  if (now < entry.cachedAt || now - entry.cachedAt >= HOOKS_CACHE_TTL_MS) {
    return false;
  }
  if (entry.envSig !== hooksEnvSignature(hooksGitEnv())) return false;
  const dotGitSig = lstatSignature(path.join(worktree, '.git'), true);
  if (dotGitSig === null || dotGitSig !== entry.dotGitSig) return false;
  for (const { path: configPath, sig } of entry.configSigs) {
    if (lstatSignature(configPath, false) !== sig) return false;
  }
  return true;
}

function checkHooksDirMayRunPrCode(
  worktree: string,
  hooksDir: string,
  configured: boolean,
): boolean {
  const canonicalWorktree = canonicalWorktreePath(worktree);
  let hooksDirIsLink = false;
  try {
    hooksDirIsLink = lstatSync(hooksDir).isSymbolicLink();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return true;
    }
  }
  if (
    (configured || hooksDirIsLink) &&
    isWithinOrEqual(canonicalWorktreePath(hooksDir), canonicalWorktree)
  ) {
    return true;
  }
  for (const hook of PUSH_SYNC_HOOKS) {
    try {
      if (statSync(path.join(hooksDir, hook)).isFile()) return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether a `push` or `sync` may run code the PR's tree controls through a
 * git hook. Caches git config resolution (keyed on env + `.git` + git config
 * lstat signatures + short TTL) while always checking the hooks directory
 * live on every call. Any unknown, unreadable, or dynamic-include state fails
 * closed (returns `true`).
 */
export async function hooksMayRunPrCode(
  worktree: string,
  signal: AbortSignal,
): Promise<boolean> {
  const cacheKey = canonicalWorktreePath(worktree);
  const now = Date.now();
  const cached = hooksConfigCache.get(cacheKey);
  if (cached && isHooksCacheEntryValid(worktree, cached, now)) {
    return checkHooksDirMayRunPrCode(
      worktree,
      cached.hooksDir,
      cached.configured,
    );
  }
  if (cached) hooksConfigCache.delete(cacheKey);

  const env = hooksGitEnv();
  const envSig = hooksEnvSignature(env);
  // Signatures are taken BEFORE the probe they vouch for: a config write
  // landing during the probe then changes them, and the entry is not stored.
  // Capturing afterwards would store the post-write signature against the
  // pre-write answer and keep that answer for the whole TTL.
  const dotGitSigBefore = lstatSignature(path.join(worktree, '.git'), true);
  const localDirs = localGitDirs(worktree);
  const preConfigSigs =
    dotGitSigBefore !== null && localDirs !== null
      ? buildConfigSigsIfCacheable(
          collectGitConfigPaths(
            worktree,
            localDirs.gitDir,
            localDirs.commonDir,
            null,
            env,
          ),
          env,
        )
      : null;
  try {
    const [revRes, cfgRes] = await Promise.all([
      execGitAsync(
        ['-C', worktree, 'rev-parse', '--git-dir', '--git-common-dir'],
        { env, signal, probeInspection: true },
      ),
      execGitAsync(
        [
          '-C',
          worktree,
          'config',
          '--show-origin',
          '--null',
          '--get',
          'core.hooksPath',
        ],
        { env, signal, probeInspection: true },
      ),
    ]);
    if (!revRes.ok) return true;
    const revLines = revRes.stdout
      .toString('utf8')
      .replace(/\r\n/g, '\n')
      .trim()
      .split('\n');
    if (revLines.length < 2 || !revLines[0] || !revLines[1]) return true;
    const gitDir = revLines[0];
    const commonDir = revLines[1];

    let hooksDir: string;
    let configured = false;
    let originFile: string | null = null;
    let cacheableOrigin = true;

    if (cfgRes.code === 1 && cfgRes.stdout.length === 0) {
      hooksDir = path.join(path.resolve(worktree, commonDir), 'hooks');
    } else if (cfgRes.ok) {
      const parts = cfgRes.stdout.toString('utf8').split('\0');
      const origin = parts[0] ?? '';
      const value = (parts[1] ?? '').trim();
      if (value === '') return true;
      configured = true;
      if (origin.startsWith('file:')) {
        originFile = origin.slice('file:'.length);
      } else {
        cacheableOrigin = false;
      }
      const expanded =
        value === '~' || value.startsWith('~/')
          ? path.join(os.homedir(), value.slice(1))
          : value;
      hooksDir = path.resolve(worktree, expanded);
    } else {
      return true;
    }

    if (
      cacheableOrigin &&
      dotGitSigBefore !== null &&
      preConfigSigs !== null &&
      localDirs !== null
    ) {
      // Git must agree with the layout the pre-signatures were taken from,
      // and every file that produced this answer must have been covered by
      // them; otherwise the next call probes again rather than trust a
      // signature that never watched the file that changed.
      const answeredPaths = collectGitConfigPaths(
        worktree,
        gitDir,
        commonDir,
        originFile,
        env,
      );
      const preByPath = new Map(preConfigSigs.map((s) => [s.path, s.sig]));
      const covered = answeredPaths.every((p) => preByPath.has(p));
      const unchanged =
        covered &&
        lstatSignature(path.join(worktree, '.git'), true) === dotGitSigBefore &&
        preConfigSigs.every((s) => lstatSignature(s.path, false) === s.sig);
      if (unchanged) {
        if (hooksConfigCache.size >= MAX_HOOKS_CACHE_ENTRIES) {
          const oldestKey = hooksConfigCache.keys().next().value;
          if (oldestKey !== undefined) hooksConfigCache.delete(oldestKey);
        }
        hooksConfigCache.set(cacheKey, {
          envSig,
          dotGitSig: dotGitSigBefore,
          configSigs: preConfigSigs,
          hooksDir,
          configured,
          cachedAt: Date.now(),
        });
      }
    }

    return checkHooksDirMayRunPrCode(worktree, hooksDir, configured);
  } catch {
    return true;
  }
}
