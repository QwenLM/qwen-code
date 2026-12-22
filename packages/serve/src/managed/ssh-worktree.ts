/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const WORKTREE_CONTAINER = '.qwen-managed-worktrees';
const WORKTREE_ID_RE = /^[A-Za-z0-9_-]{8,96}$/;
const WORKTREE_BRANCH_RE = /^worktree-managed-[A-Za-z0-9_-]{8,96}$/;
const COMMIT_RE = /^[a-f0-9]{40}$|^[a-f0-9]{64}$/;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_BRANCHES = 200;
const GIT_BUSY_SENTINELS = [
  'index.lock',
  'HEAD.lock',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
];

export const SSH_WORKTREE_OPERATIONS = new Set([
  'worktree-current-branch',
  'worktree-source',
  'worktree-prepare',
  'worktree-verify',
  'worktree-cleanup-blocker',
  'worktree-cleanup',
  'worktree-stop-proof',
]);

interface WorktreeStep {
  generation: number;
  execution: string;
}

interface StepLease {
  version: 1;
  worktreeId: string;
  generation: number | null;
  execution: string | null;
  pid: number;
  bootId: string | null;
  processStart: string | null;
}

function parseStep(value: unknown): WorktreeStep | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new SshWorktreeError('invalid_request', 'Invalid worktree step.');
  }
  const raw = value as Record<string, unknown>;
  const generation = raw['generation'];
  const execution = raw['execution'];
  if (
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    typeof execution !== 'string' ||
    execution.length === 0 ||
    execution.length > 128
  ) {
    throw new SshWorktreeError('invalid_request', 'Invalid worktree step.');
  }
  return { generation, execution };
}

export function isSshWorktreeOperation(operation: string): boolean {
  return SSH_WORKTREE_OPERATIONS.has(operation);
}

export class SshWorktreeError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

interface WorktreePlan {
  worktreeId: string;
  worktreeRoot: string;
  cwdRelative: string;
  repositoryRelative: string;
  sourceOffset: string;
  commonDirectory: string;
  commonIdentity: string;
  baseCommit: string;
  branch: string;
  baseRef?: string;
}

interface TargetIdentity {
  device: string;
  inode: string;
  birthTime: string;
  canonicalPath: string;
}

// Private Git sandbox: every remote Git command runs with a cleared
// environment (only PATH is inherited), system/global config and attributes
// off, hooks pointed at an empty directory and fsmonitor emptied, so a
// repository whose hooks/.gitattributes/config are writable by the session
// cannot execute programs or read the bootstrap environment. Mirrors the
// local ChildWorktreeGit hardening.
const GIT_SANDBOX = fsSync.mkdtempSync(path.join(os.tmpdir(), 'qwen-ssh-git-'));
const GIT_EMPTY_HOOKS = path.join(GIT_SANDBOX, 'hooks-empty');
const GIT_EMPTY_CONFIG = path.join(GIT_SANDBOX, 'gitconfig');
fsSync.mkdirSync(GIT_EMPTY_HOOKS);
fsSync.mkdirSync(path.join(GIT_SANDBOX, '.config'));
fsSync.writeFileSync(GIT_EMPTY_CONFIG, '');
process.on('exit', () => {
  try {
    fsSync.rmSync(GIT_SANDBOX, { recursive: true, force: true });
  } catch {
    // Best-effort sandbox cleanup.
  }
});

let gitCeiling: string | undefined;

const GIT_HARDENING_ARGS = [
  '-c',
  `core.hooksPath=${GIT_EMPTY_HOOKS}`,
  '-c',
  'core.fsmonitor=',
  '-c',
  'log.showSignature=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'core.safecrlf=false',
  '-c',
  'worktree.useRelativePaths=false',
];

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: GIT_SANDBOX,
    XDG_CONFIG_HOME: path.join(GIT_SANDBOX, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: GIT_EMPTY_CONFIG,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_PAGER: 'cat',
    LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Qwen Code',
    GIT_AUTHOR_EMAIL: 'ssh-worktree@qwen-code.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Qwen Code',
    GIT_COMMITTER_EMAIL: 'ssh-worktree@qwen-code.invalid',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  if (gitCeiling) {
    env['GIT_CEILING_DIRECTORIES'] = gitCeiling;
  }
  return env;
}

const DENIED_CONFIG_SECTIONS = new Set(['filter', 'include', 'includeif']);

function deniedConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  const first = lower.indexOf('.');
  const last = lower.lastIndexOf('.');
  if (first <= 0 || last === lower.length - 1) {
    return true;
  }
  const section = lower.slice(0, first);
  const name = lower.slice(last + 1);
  const subsection = first !== last;
  if (DENIED_CONFIG_SECTIONS.has(section)) {
    return true;
  }
  switch (section) {
    case 'core':
      return !subsection && name === 'worktree';
    case 'extensions':
      return !subsection && name === 'partialclone';
    case 'remote':
      return subsection && name === 'promisor';
    case 'diff':
      return (
        (!subsection && name === 'external') ||
        (subsection && (name === 'command' || name === 'textconv'))
      );
    case 'merge':
      return subsection && name === 'driver';
    default:
      return false;
  }
}

function configTruthy(value: string | null): boolean {
  if (value === null) {
    return true;
  }
  const text = value.trim().toLowerCase();
  return !(
    text === '' ||
    text === 'false' ||
    text === 'no' ||
    text === 'off' ||
    /^0+$/.test(text)
  );
}

async function configEntries(
  file: string,
): Promise<Array<[string, string | null]>> {
  try {
    await fs.lstat(file);
  } catch {
    return [];
  }
  let out: string;
  try {
    out = await runGit(
      path.dirname(file),
      ['config', '--file', file, '--no-includes', '--list', '-z'],
      false,
    );
  } catch {
    throw new SshWorktreeError(
      'worktree_config_unsupported',
      'The repository config is unreadable.',
    );
  }
  const entries: Array<[string, string | null]> = [];
  for (const token of out.split('\0')) {
    if (token.length === 0) {
      continue;
    }
    const newline = token.indexOf('\n');
    entries.push(
      newline < 0
        ? [token.toLowerCase(), null]
        : [token.slice(0, newline).toLowerCase(), token.slice(newline + 1)],
    );
  }
  return entries;
}

function requireSafeEntries(entries: Array<[string, string | null]>): void {
  for (const [key, value] of entries) {
    if (deniedConfigKey(key)) {
      throw new SshWorktreeError(
        'worktree_config_unsupported',
        `The repository config sets ${key}, which names a program or redirects Git.`,
      );
    }
    if (
      (key === 'core.sparsecheckout' || key === 'core.bare') &&
      configTruthy(value)
    ) {
      throw new SshWorktreeError(
        'worktree_layout_unsupported',
        `The repository config sets ${key}.`,
      );
    }
  }
}

function worktreeConfigEnabled(
  entries: Array<[string, string | null]>,
): boolean {
  return entries.some(
    ([key, value]) =>
      key === 'extensions.worktreeconfig' && configTruthy(value),
  );
}

async function requireSafeConfig(
  repoTop: string,
  commonDir: string,
): Promise<void> {
  const entries = await configEntries(path.join(commonDir, 'config'));
  if (worktreeConfigEnabled(entries)) {
    const gitDirRaw = await runGit(repoTop, [
      'rev-parse',
      '--absolute-git-dir',
    ]);
    const gitDir = await fs.realpath(gitDirRaw);
    entries.push(
      ...(await configEntries(path.join(gitDir, 'config.worktree'))),
    );
  }
  requireSafeEntries(entries);
}

async function requireSafeCommonConfig(commonDir: string): Promise<boolean> {
  const entries = await configEntries(path.join(commonDir, 'config'));
  requireSafeEntries(entries);
  return worktreeConfigEnabled(entries);
}

async function requireSafeWorktreeConfig(
  commonDir: string,
  gitDir: string,
): Promise<void> {
  const entries = await configEntries(path.join(commonDir, 'config'));
  if (!worktreeConfigEnabled(entries)) {
    return;
  }
  requireSafeEntries(await configEntries(path.join(gitDir, 'config.worktree')));
}

function requireSeparateRepository(
  canonicalRoot: string,
  repoTop: string,
): void {
  if (path.resolve(canonicalRoot) === path.resolve(repoTop)) {
    throw new SshWorktreeError(
      'worktree_layout_unsupported',
      'Select a project below the storage root so Session worktrees stay outside its repository.',
    );
  }
}

function markerPath(canonicalRoot: string, plan: WorktreePlan): string {
  return path.join(
    canonicalRoot,
    WORKTREE_CONTAINER,
    `${plan.worktreeId}.json`,
  );
}

function completionPath(canonicalRoot: string, plan: WorktreePlan): string {
  return path.join(
    canonicalRoot,
    WORKTREE_CONTAINER,
    `${plan.worktreeId}.ready`,
  );
}

async function existsNoFollow(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function writeRecordExclusive(
  file: string,
  content: string,
): Promise<void> {
  const handle = await fs.open(file, 'wx');
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readSmallRegularFile(file: string): Promise<string> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) {
    throw new Error('Not a small regular file');
  }
  return fs.readFile(file, 'utf8');
}

async function requireMarker(
  canonicalRoot: string,
  plan: WorktreePlan,
): Promise<void> {
  let stored: string;
  try {
    stored = await readSmallRegularFile(markerPath(canonicalRoot, plan));
  } catch {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'The worktree ownership record changed.',
    );
  }
  if (JSON.stringify(JSON.parse(stored)) !== JSON.stringify(plan)) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'The worktree ownership record changed.',
    );
  }
}

function identityRecord(verified: {
  gitdir?: string;
  branch?: string;
  target?: TargetIdentity;
}): Record<string, unknown> {
  // Pin the directory identity (gitdir + target), not the checked-out branch:
  // the session legitimately moves HEAD while it works, and cleanup blockers
  // (dirty / unretained) own that state.
  return {
    gitdir: verified.gitdir,
    target: verified.target,
  };
}

async function requireCompletion(
  canonicalRoot: string,
  plan: WorktreePlan,
  verified: { gitdir?: string; branch?: string; target?: TargetIdentity },
): Promise<void> {
  let stored: string;
  try {
    stored = await readSmallRegularFile(completionPath(canonicalRoot, plan));
  } catch {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Initial checkout completion cannot be verified; the directory was preserved.',
    );
  }
  if (
    JSON.stringify(JSON.parse(stored)) !==
    JSON.stringify(identityRecord(verified))
  ) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Initial checkout completion cannot be verified; the directory was preserved.',
    );
  }
}

function stripLineEnding(value: string): string {
  return value.replace(/\r?\n$/, '');
}

async function runGit(
  cwd: string,
  args: string[],
  trimOutput = true,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...GIT_HARDENING_ARGS, ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: gitEnv(),
      },
    );
    return trimOutput ? stdout.trim() : stdout;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SshWorktreeError('worktree_git_failed', detail);
  }
}

async function runGitStreamSearch(
  cwd: string,
  args: string[],
  delimiter: number,
  matcher: (entry: Buffer) => boolean,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn('git', [...GIT_HARDENING_ARGS, ...args], {
      cwd,
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let matched = false;
    let settled = false;
    let stderr = '';
    let remainder = Buffer.alloc(0);

    const finish = (error: SshWorktreeError | null, result?: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(result ?? false);
      }
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(
        new SshWorktreeError(
          'worktree_git_failed',
          `git ${args[0] ?? ''} timed out after ${GIT_TIMEOUT_MS}ms`,
        ),
      );
    }, GIT_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      if (matched) return;
      const buf =
        remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
      let start = 0;
      for (;;) {
        const end = buf.indexOf(delimiter, start);
        if (end < 0) break;
        const entry = buf.subarray(start, end);
        if (entry.length > 0 && matcher(entry)) {
          matched = true;
          child.kill();
          finish(null, true);
          return;
        }
        start = end + 1;
      }
      remainder =
        start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', (error) => {
      finish(new SshWorktreeError('worktree_git_failed', error.message));
    });

    child.on('close', (code) => {
      if (settled) return;
      if (remainder.length > 0 && matcher(remainder)) {
        finish(null, true);
        return;
      }
      if (code !== 0) {
        finish(
          new SshWorktreeError(
            'worktree_git_failed',
            stderr.trim() || `git ${args[0] ?? ''} exited with code ${code}`,
          ),
        );
        return;
      }
      finish(null, false);
    });
  });
}

async function hasHiddenIndexFlags(targetDir: string): Promise<boolean> {
  return runGitStreamSearch(targetDir, ['ls-files', '-v', '-z'], 0, (entry) => {
    const flag = entry[0];
    return flag === 0x53 || (flag >= 0x61 && flag <= 0x7a);
  });
}

async function hasSubmoduleInTree(
  repoTop: string,
  commit: string,
): Promise<boolean> {
  const prefix = Buffer.from('160000 ', 'ascii');
  return runGitStreamSearch(
    repoTop,
    ['ls-tree', '-r', commit],
    0x0a,
    (line) =>
      line.length >= prefix.length &&
      line.subarray(0, prefix.length).equals(prefix),
  );
}

async function hasSubmoduleInStage(targetDir: string): Promise<boolean> {
  const prefix = Buffer.from('160000 ', 'ascii');
  return runGitStreamSearch(
    targetDir,
    ['ls-files', '--stage'],
    0x0a,
    (line) =>
      line.length >= prefix.length &&
      line.subarray(0, prefix.length).equals(prefix),
  );
}

async function hasNestedGitDirectory(targetDir: string): Promise<boolean> {
  const queue: string[] = [targetDir];
  while (queue.length > 0) {
    const current = queue.pop()!;
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.git') {
        if (current !== targetDir) {
          return true;
        }
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        queue.push(path.join(current, entry.name));
      }
    }
  }
  return false;
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toPosixRelative(from: string, to: string): string {
  const rel = path.relative(from, to);
  if (!rel || rel === '.') {
    return '.';
  }
  return rel.split(path.sep).join('/');
}

function isInsideManagedWorktrees(cwdRelative: string): boolean {
  return cwdRelative.split('/')[0] === WORKTREE_CONTAINER;
}

function resolveContainedPath(canonicalRoot: string, relative: string): string {
  if (!relative || relative === '.') {
    return canonicalRoot;
  }
  if (path.isAbsolute(relative)) {
    throw new SshWorktreeError(
      'worktree_layout_unsupported',
      'Path must be relative to the workspace root.',
    );
  }
  const normalized = path.posix.normalize(relative.replace(/\\/g, '/'));
  if (normalized.startsWith('..') || path.isAbsolute(normalized)) {
    throw new SshWorktreeError(
      'worktree_layout_unsupported',
      'Path escapes the workspace root.',
    );
  }
  const resolved = path.resolve(canonicalRoot, normalized);
  if (!isWithin(canonicalRoot, resolved)) {
    throw new SshWorktreeError(
      'worktree_layout_unsupported',
      'Path escapes the workspace root.',
    );
  }
  return resolved;
}

async function inspectDirIdentity(dirPath: string): Promise<TargetIdentity> {
  const lstat = await fs.lstat(dirPath);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Target worktree path is not a real directory.',
    );
  }
  const canonicalPath = await fs.realpath(dirPath);
  const stat = await fs.stat(canonicalPath, { bigint: true });
  return {
    device: String(stat.dev),
    inode: String(stat.ino),
    birthTime: String((stat.birthtimeNs || stat.ctimeNs || 0n) / 1_000_000n),
    canonicalPath,
  };
}

// Birth time is part of the anchor: a deleted-and-recreated directory can be
// handed the very same device/inode, so dev:ino alone does not pin it.
async function directoryIdentity(dir: string): Promise<string> {
  const stat = await fs.stat(dir, { bigint: true });
  const birth = (stat.birthtimeNs || stat.ctimeNs || 0n) / 1_000_000n;
  return `${stat.dev}:${stat.ino}:${birth}`;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SshWorktreeError(
      'invalid_request',
      `Missing or invalid field: ${field}`,
    );
  }
  return value.trim();
}

function asRawOptionalRef(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function hasInvalidBaseRefChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      '~^:@{\\'.includes(char)
    ) {
      return true;
    }
  }
  return false;
}

function validateBaseRef(baseRef: string): void {
  if (
    baseRef.trim().length === 0 ||
    baseRef.length > 1024 ||
    baseRef.startsWith('-') ||
    baseRef.includes('..') ||
    hasInvalidBaseRefChar(baseRef)
  ) {
    throw new SshWorktreeError(
      'worktree_invalid_ref',
      'Choose an existing local branch, tag, or commit; revision expressions are not supported.',
    );
  }
}

function parsePlan(raw: unknown): WorktreePlan {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SshWorktreeError('invalid_request', 'Missing worktree plan.');
  }
  const map = raw as Record<string, unknown>;
  const worktreeId = asString(map['worktreeId'], 'plan.worktreeId');
  const worktreeRoot = asString(map['worktreeRoot'], 'plan.worktreeRoot');
  const cwdRelative = asString(map['cwdRelative'], 'plan.cwdRelative');
  const branch = asString(map['branch'], 'plan.branch');
  const baseCommit = asString(map['baseCommit'], 'plan.baseCommit');
  if (!WORKTREE_ID_RE.test(worktreeId)) {
    throw new SshWorktreeError('invalid_request', 'Invalid worktreeId.');
  }
  const expectedRoot = `${WORKTREE_CONTAINER}/${worktreeId}`;
  if (worktreeRoot !== expectedRoot) {
    throw new SshWorktreeError(
      'worktree_layout_unsupported',
      'worktreeRoot does not match expected container path.',
    );
  }
  if (
    cwdRelative !== expectedRoot &&
    !cwdRelative.startsWith(`${expectedRoot}/`)
  ) {
    throw new SshWorktreeError(
      'worktree_layout_unsupported',
      'cwdRelative must stay inside worktreeRoot.',
    );
  }
  if (!WORKTREE_BRANCH_RE.test(branch)) {
    throw new SshWorktreeError('invalid_request', 'Invalid worktree branch.');
  }
  if (!COMMIT_RE.test(baseCommit)) {
    throw new SshWorktreeError('invalid_request', 'Invalid baseCommit.');
  }
  return {
    worktreeId,
    worktreeRoot,
    cwdRelative,
    repositoryRelative: asString(
      map['repositoryRelative'],
      'plan.repositoryRelative',
    ),
    sourceOffset: asString(map['sourceOffset'], 'plan.sourceOffset'),
    commonDirectory: asString(map['commonDirectory'], 'plan.commonDirectory'),
    commonIdentity: asString(map['commonIdentity'], 'plan.commonIdentity'),
    baseCommit,
    branch,
    baseRef: asRawOptionalRef(map['baseRef']),
  };
}

async function resolveCurrentBranch(cwd: string): Promise<string> {
  const branch = stripLineEnding(
    await runGit(cwd, ['branch', '--show-current'], false),
  );
  return branch.length > 0 ? branch : 'HEAD';
}

async function verifyTarget(
  canonicalRoot: string,
  plan: WorktreePlan,
  savedIdentity?: unknown,
  checkWorktreeConfig = false,
): Promise<{
  exists: boolean;
  gitdir?: string;
  branch?: string;
  target?: TargetIdentity;
}> {
  const targetPath = resolveContainedPath(canonicalRoot, plan.worktreeRoot);
  try {
    await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false };
    }
    throw error;
  }
  const target = await inspectDirIdentity(targetPath);
  if (!isWithin(canonicalRoot, target.canonicalPath)) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Target worktree path escaped workspace root.',
    );
  }
  const gitFile = path.join(target.canonicalPath, '.git');
  let pointer: string;
  try {
    const gitStat = await fs.lstat(gitFile);
    if (gitStat.isSymbolicLink() || !gitStat.isFile()) {
      throw new Error('Not a regular gitfile');
    }
    pointer = (await fs.readFile(gitFile, 'utf8')).trim();
  } catch {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Worktree .git pointer is missing or invalid.',
    );
  }
  if (!pointer.startsWith('gitdir: ')) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Invalid worktree .git pointer.',
    );
  }
  let gitdir: string;
  let commonDir: string;
  try {
    gitdir = await fs.realpath(
      path.resolve(
        target.canonicalPath,
        pointer.slice('gitdir: '.length).trim(),
      ),
    );
    const commonRel = (
      await fs.readFile(path.join(gitdir, 'commondir'), 'utf8')
    ).trim();
    commonDir = await fs.realpath(path.resolve(gitdir, commonRel));
    const expectedCommon = await fs.realpath(plan.commonDirectory);
    if (commonDir !== expectedCommon) {
      throw new Error('Common directory mismatch');
    }
    if (path.dirname(gitdir) !== path.join(commonDir, 'worktrees')) {
      throw new Error('Worktree gitdir outside common/worktrees');
    }
    const backPointer = (
      await fs.readFile(path.join(gitdir, 'gitdir'), 'utf8')
    ).trim();
    const backReal = await fs.realpath(path.resolve(gitdir, backPointer));
    if (backReal !== (await fs.realpath(gitFile))) {
      throw new Error('Worktree gitdir back-pointer mismatch');
    }
  } catch {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Worktree Git registration does not match original repository.',
    );
  }

  if (checkWorktreeConfig) {
    await requireSafeWorktreeConfig(commonDir, gitdir);
  }

  if ((await directoryIdentity(commonDir)) !== plan.commonIdentity) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Original Git common directory identity changed.',
    );
  }

  if (
    savedIdentity &&
    typeof savedIdentity === 'object' &&
    !Array.isArray(savedIdentity)
  ) {
    const saved = savedIdentity as Record<string, unknown>;
    const savedGitdir =
      typeof saved['gitdir'] === 'string' ? saved['gitdir'] : undefined;
    const savedTarget =
      saved['target'] && typeof saved['target'] === 'object'
        ? (saved['target'] as Record<string, unknown>)
        : undefined;
    if (
      (savedGitdir && savedGitdir !== gitdir) ||
      (savedTarget &&
        (String(savedTarget['device'] ?? '') !== target.device ||
          String(savedTarget['inode'] ?? '') !== target.inode))
    ) {
      throw new SshWorktreeError(
        'worktree_identity_conflict',
        'Original worktree directory identity changed.',
      );
    }
  }

  let branch = 'HEAD';
  try {
    const headRaw = stripLineEnding(
      await fs.readFile(path.join(gitdir, 'HEAD'), 'utf8'),
    );
    if (headRaw.startsWith('ref: refs/heads/')) {
      branch = headRaw.slice('ref: refs/heads/'.length);
    }
  } catch {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Worktree HEAD cannot be read.',
    );
  }

  return { exists: true, gitdir, branch, target };
}

async function worktreeRegistered(
  canonicalRoot: string,
  plan: WorktreePlan,
): Promise<boolean> {
  const targetPath = resolveContainedPath(canonicalRoot, plan.worktreeRoot);
  const registered = await runGit(
    canonicalRoot,
    [
      `--git-dir=${plan.commonDirectory}`,
      'worktree',
      'list',
      '--porcelain',
      '-z',
    ],
    false,
  );
  return registered.split('\0').includes(`worktree ${targetPath}`);
}

// A worktree that never reached `git worktree add` has no target directory,
// no completion record, no Git registration and no saved identity. It is
// reported as absent instead of blocking a session that closed before the
// first prepare; a directory without ownership proof still refuses.
async function neverCreated(
  canonicalRoot: string,
  plan: WorktreePlan,
  savedIdentity?: unknown,
): Promise<boolean> {
  if (savedIdentity !== undefined && savedIdentity !== null) {
    return false;
  }
  if (
    await existsNoFollow(resolveContainedPath(canonicalRoot, plan.worktreeRoot))
  ) {
    return false;
  }
  if (await existsNoFollow(completionPath(canonicalRoot, plan))) {
    return false;
  }
  return !(await worktreeRegistered(canonicalRoot, plan));
}

async function removeIfPresent(file: string): Promise<void> {
  try {
    await fs.unlink(file);
  } catch {
    // Absent already.
  }
}

function stepLeasePath(canonicalRoot: string, plan: WorktreePlan): string {
  return path.join(
    canonicalRoot,
    WORKTREE_CONTAINER,
    `${plan.worktreeId}.step`,
  );
}

async function currentBootId(): Promise<string | null> {
  try {
    if (process.platform === 'linux') {
      return (
        await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')
      ).trim();
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync(
        'sysctl',
        ['-n', 'kern.boottime'],
        { timeout: 5_000 },
      );
      return stdout.trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

async function processStartTime(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') {
      const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close < 0) return null;
      const fields = stat
        .slice(close + 1)
        .trim()
        .split(/\s+/);
      return fields[19] ?? null;
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync(
        'ps',
        ['-p', String(pid), '-o', 'lstart='],
        { timeout: 5_000 },
      );
      return stdout.trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

async function stepProcessAlive(lease: Partial<StepLease>): Promise<boolean> {
  if (
    typeof lease.pid !== 'number' ||
    !Number.isInteger(lease.pid) ||
    lease.pid <= 0
  ) {
    return false;
  }
  try {
    process.kill(lease.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
  }
  const bootId = await currentBootId();
  if (
    bootId !== null &&
    typeof lease.bootId === 'string' &&
    lease.bootId.length > 0 &&
    bootId !== lease.bootId
  ) {
    return false;
  }
  if (typeof lease.processStart === 'string' && lease.processStart.length > 0) {
    const start = await processStartTime(lease.pid);
    if (start !== null && start !== lease.processStart) {
      return false;
    }
  }
  return true;
}

async function readStepLease(file: string): Promise<StepLease | null> {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<
      Record<keyof StepLease, unknown>
    >;
    if (!value || typeof value !== 'object') return null;
    return {
      version: 1,
      worktreeId: String(value.worktreeId ?? ''),
      generation:
        typeof value.generation === 'number' ? value.generation : null,
      execution: typeof value.execution === 'string' ? value.execution : null,
      pid: typeof value.pid === 'number' ? value.pid : 0,
      bootId: typeof value.bootId === 'string' ? value.bootId : null,
      processStart:
        typeof value.processStart === 'string' ? value.processStart : null,
    };
  } catch {
    return null;
  }
}

async function acquireStepLease(
  canonicalRoot: string,
  plan: WorktreePlan,
  step: WorktreeStep | undefined,
): Promise<void> {
  const leaseFile = stepLeasePath(canonicalRoot, plan);
  const lease: StepLease = {
    version: 1,
    worktreeId: plan.worktreeId,
    generation: step?.generation ?? null,
    execution: step?.execution ?? null,
    pid: process.pid,
    bootId: await currentBootId(),
    processStart: await processStartTime(process.pid),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(leaseFile, JSON.stringify(lease), {
        flag: 'wx',
        mode: 0o600,
      });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await readStepLease(leaseFile);
      if (existing !== null && (await stepProcessAlive(existing))) {
        throw new SshWorktreeError(
          'worktree_git_busy',
          'Another worktree operation is still running.',
        );
      }
      await removeIfPresent(leaseFile);
    }
  }
  throw new SshWorktreeError(
    'worktree_git_busy',
    'The worktree step lease could not be acquired.',
  );
}

async function releaseStepLease(
  canonicalRoot: string,
  plan: WorktreePlan,
): Promise<void> {
  const leaseFile = stepLeasePath(canonicalRoot, plan);
  const lease = await readStepLease(leaseFile);
  if (lease !== null && lease.pid !== process.pid) return;
  await removeIfPresent(leaseFile);
}

async function withStepLease<T>(
  canonicalRoot: string,
  plan: WorktreePlan,
  step: WorktreeStep | undefined,
  body: () => Promise<T>,
): Promise<T> {
  await acquireStepLease(canonicalRoot, plan, step);
  try {
    return await body();
  } finally {
    await releaseStepLease(canonicalRoot, plan);
  }
}

async function computeCleanupBlocker(
  canonicalRoot: string,
  plan: WorktreePlan,
  savedIdentity?: unknown,
  checkWorktreeConfig = false,
): Promise<string | null> {
  if (await neverCreated(canonicalRoot, plan, savedIdentity)) {
    return null;
  }
  try {
    await requireMarker(canonicalRoot, plan);
  } catch (error) {
    return error instanceof SshWorktreeError
      ? error.code
      : 'worktree_identity_conflict';
  }
  let verified: Awaited<ReturnType<typeof verifyTarget>>;
  try {
    verified = await verifyTarget(
      canonicalRoot,
      plan,
      savedIdentity,
      checkWorktreeConfig,
    );
  } catch (error) {
    if (error instanceof SshWorktreeError) {
      return error.code;
    }
    return 'worktree_identity_conflict';
  }
  if (!verified.exists || !verified.target || !verified.gitdir) {
    return (await worktreeRegistered(canonicalRoot, plan))
      ? 'worktree_registration_incomplete'
      : null;
  }
  try {
    await requireCompletion(canonicalRoot, plan, verified);
  } catch (error) {
    return error instanceof SshWorktreeError
      ? error.code
      : 'worktree_identity_conflict';
  }
  const targetPath = verified.target.canonicalPath;
  for (const name of GIT_BUSY_SENTINELS) {
    try {
      await fs.lstat(path.join(verified.gitdir, name));
      return 'worktree_git_busy';
    } catch {
      // Sentinel absent.
    }
  }
  if (await hasHiddenIndexFlags(targetPath)) {
    return 'worktree_index_flags';
  }
  const status = await runGit(
    targetPath,
    ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'],
    false,
  );
  if (status.length > 0) {
    return 'worktree_dirty';
  }
  if (await hasSubmoduleInStage(targetPath)) {
    return 'worktree_submodule_unsupported';
  }
  try {
    if (await hasNestedGitDirectory(targetPath)) {
      return 'worktree_nested_repository';
    }
  } catch {
    return 'worktree_identity_conflict';
  }
  const retained = await runGit(targetPath, [
    'for-each-ref',
    '--contains=HEAD',
    '--format=%(refname)',
    'refs/heads',
    'refs/tags',
    'refs/remotes',
  ]);
  if (retained.length === 0) {
    return 'worktree_unretained_commit';
  }
  return null;
}

export async function executeSshWorktreeOperation(
  operation: string,
  canonicalRoot: string,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new SshWorktreeError(
      'worktree_unsupported',
      'Remote session worktrees require Linux or macOS.',
    );
  }
  gitCeiling = canonicalRoot;

  if (operation === 'worktree-current-branch') {
    const cwdRelative =
      typeof request['cwdRelative'] === 'string' ? request['cwdRelative'] : '.';
    if (isInsideManagedWorktrees(cwdRelative)) {
      throw new SshWorktreeError(
        'worktree_source_private',
        'Select the original project directory.',
      );
    }
    const cwd = resolveContainedPath(canonicalRoot, cwdRelative);
    let topRaw: string;
    try {
      topRaw = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    } catch {
      throw new SshWorktreeError(
        'worktree_not_git',
        'Select a Git project directory.',
      );
    }
    const repoTop = await fs.realpath(topRaw);
    if (!isWithin(canonicalRoot, repoTop)) {
      throw new SshWorktreeError(
        'worktree_layout_unsupported',
        'Git repository root escapes registered storage root.',
      );
    }
    const commonRaw = await runGit(repoTop, ['rev-parse', '--git-common-dir']);
    const commonDir = await fs.realpath(path.resolve(repoTop, commonRaw));
    await requireSafeConfig(repoTop, commonDir);
    const branch = await resolveCurrentBranch(repoTop);
    return { branch };
  }

  if (operation === 'worktree-source') {
    const cwdRelative =
      typeof request['cwdRelative'] === 'string' ? request['cwdRelative'] : '.';
    if (isInsideManagedWorktrees(cwdRelative)) {
      throw new SshWorktreeError(
        'worktree_source_private',
        'Select the original project directory.',
      );
    }
    const baseRef = asRawOptionalRef(request['baseRef']);
    if (baseRef !== undefined) {
      validateBaseRef(baseRef);
    }
    const cwd = resolveContainedPath(canonicalRoot, cwdRelative);
    let topRaw: string;
    try {
      topRaw = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    } catch {
      throw new SshWorktreeError(
        'worktree_not_git',
        'Select a Git project directory.',
      );
    }
    const repoTop = await fs.realpath(topRaw);
    if (!isWithin(canonicalRoot, repoTop)) {
      throw new SshWorktreeError(
        'worktree_layout_unsupported',
        'Git repository root escapes registered storage root.',
      );
    }
    requireSeparateRepository(canonicalRoot, repoTop);
    const commonRaw = await runGit(repoTop, ['rev-parse', '--git-common-dir']);
    const commonDir = await fs.realpath(path.resolve(repoTop, commonRaw));
    if (!isWithin(canonicalRoot, commonDir)) {
      throw new SshWorktreeError(
        'worktree_layout_unsupported',
        'Git common directory must stay inside registered storage root.',
      );
    }
    await requireSafeConfig(repoTop, commonDir);
    const commonIdentity = await directoryIdentity(commonDir);

    const ref = baseRef ?? 'HEAD';
    let commit: string;
    try {
      commit = await runGit(repoTop, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${ref}^{commit}`,
      ]);
    } catch {
      throw new SshWorktreeError(
        'worktree_invalid_ref',
        `Choose an existing local branch, tag, or commit: ${ref}`,
      );
    }
    if (!COMMIT_RE.test(commit)) {
      throw new SshWorktreeError(
        'worktree_invalid_ref',
        'The selected ref is not a commit.',
      );
    }
    const offset = toPosixRelative(repoTop, cwd);
    if (offset !== '.') {
      let entryType: string;
      try {
        entryType = await runGit(repoTop, [
          'cat-file',
          '-t',
          `${commit}:${offset}`,
        ]);
      } catch {
        entryType = '';
      }
      if (entryType !== 'tree') {
        throw new SshWorktreeError(
          'worktree_directory_missing',
          'The selected directory does not exist at that commit.',
        );
      }
    }
    if (await hasSubmoduleInTree(repoTop, commit)) {
      throw new SshWorktreeError(
        'worktree_submodule_unsupported',
        'Session worktrees do not support submodules yet.',
      );
    }
    const branchOut = await runGit(
      repoTop,
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
      false,
    );
    const branches = branchOut
      ? branchOut
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .slice(0, MAX_BRANCHES)
      : [];
    return {
      repositoryRelative: toPosixRelative(canonicalRoot, repoTop),
      offset,
      commonDirectory: commonDir,
      commonIdentity,
      commit,
      branches,
    };
  }

  const plan = parsePlan(request['plan']);
  let planCommonDir: string;
  try {
    planCommonDir = await fs.realpath(plan.commonDirectory);
  } catch {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Original Git common directory is unavailable.',
    );
  }
  if (!isWithin(canonicalRoot, planCommonDir)) {
    throw new SshWorktreeError(
      'worktree_layout_unsupported',
      'Git common directory must stay inside registered storage root.',
    );
  }
  let checkWorktreeConfig = false;
  if (operation !== 'worktree-prepare') {
    checkWorktreeConfig = await requireSafeCommonConfig(planCommonDir);
  }

  if (operation === 'worktree-verify') {
    if (await neverCreated(canonicalRoot, plan, request['savedIdentity'])) {
      return { exists: false };
    }
    await requireMarker(canonicalRoot, plan);
    const verified = await verifyTarget(
      canonicalRoot,
      plan,
      request['savedIdentity'],
      checkWorktreeConfig,
    );
    if (verified.exists) {
      await requireCompletion(canonicalRoot, plan, verified);
    }
    return verified;
  }

  if (operation === 'worktree-prepare') {
    const repoDir = resolveContainedPath(
      canonicalRoot,
      plan.repositoryRelative,
    );
    const repoTopReal = await fs.realpath(repoDir);
    requireSeparateRepository(canonicalRoot, repoTopReal);
    await requireSafeConfig(repoTopReal, planCommonDir);
    const containerDir = resolveContainedPath(
      canonicalRoot,
      WORKTREE_CONTAINER,
    );
    await fs.mkdir(containerDir, { recursive: true });
    const containerStat = await fs.lstat(containerDir);
    if (containerStat.isSymbolicLink() || !containerStat.isDirectory()) {
      throw new SshWorktreeError(
        'worktree_identity_conflict',
        'Worktree container is not a real directory.',
      );
    }
    return await withStepLease(
      canonicalRoot,
      plan,
      parseStep(request['step']),
      async () => {
        const marker = markerPath(canonicalRoot, plan);
        const targetDir = resolveContainedPath(
          canonicalRoot,
          plan.worktreeRoot,
        );
        if (!(await existsNoFollow(marker))) {
          if (await existsNoFollow(targetDir)) {
            throw new SshWorktreeError(
              'worktree_path_conflict',
              'The allocated directory already exists and was preserved.',
            );
          }
          await writeRecordExclusive(marker, JSON.stringify(plan));
        }
        await requireMarker(canonicalRoot, plan);
        if (!(await existsNoFollow(targetDir))) {
          if (await existsNoFollow(completionPath(canonicalRoot, plan))) {
            throw new SshWorktreeError(
              'worktree_identity_conflict',
              'The completed worktree is missing; its record was preserved.',
            );
          }
          const repoCommonRaw = await runGit(repoTopReal, [
            'rev-parse',
            '--git-common-dir',
          ]);
          const repoCommonDir = await fs.realpath(
            path.resolve(repoTopReal, repoCommonRaw),
          );
          if (
            repoCommonDir !== planCommonDir ||
            (await directoryIdentity(repoCommonDir)) !== plan.commonIdentity
          ) {
            throw new SshWorktreeError(
              'worktree_identity_conflict',
              'The source Git repository changed.',
            );
          }
          const existingBranch = await runGit(repoDir, [
            'for-each-ref',
            '--format=%(refname)',
            `refs/heads/${plan.branch}`,
          ]);
          if (existingBranch.length > 0) {
            throw new SshWorktreeError(
              'worktree_branch_conflict',
              'The allocated branch already exists; its contents were preserved.',
            );
          }
          await runGit(repoDir, [
            'worktree',
            'add',
            '-b',
            plan.branch,
            '--',
            targetDir,
            plan.baseCommit,
          ]);
          await inspectDirIdentity(
            resolveContainedPath(canonicalRoot, plan.cwdRelative),
          );
          const created = await verifyTarget(canonicalRoot, plan, null);
          if (!created.exists) {
            throw new SshWorktreeError(
              'worktree_git_failed',
              'Worktree directory was not created.',
            );
          }
          await writeRecordExclusive(
            completionPath(canonicalRoot, plan),
            JSON.stringify(identityRecord(created)),
          );
        }
        await inspectDirIdentity(
          resolveContainedPath(canonicalRoot, plan.cwdRelative),
        );
        const verified = await verifyTarget(canonicalRoot, plan, null);
        if (!verified.exists) {
          throw new SshWorktreeError(
            'worktree_git_failed',
            'Worktree directory was not created.',
          );
        }
        await requireCompletion(canonicalRoot, plan, verified);
        return {
          gitdir: verified.gitdir,
          branch: verified.branch ?? plan.branch,
          target: verified.target,
        };
      },
    );
  }

  if (operation === 'worktree-cleanup-blocker') {
    const blocker = await computeCleanupBlocker(
      canonicalRoot,
      plan,
      request['savedIdentity'],
      checkWorktreeConfig,
    );
    return { blocker };
  }

  if (operation === 'worktree-cleanup') {
    if (await neverCreated(canonicalRoot, plan, request['savedIdentity'])) {
      await removeIfPresent(markerPath(canonicalRoot, plan));
      return { removed: true };
    }
    const blocker = await computeCleanupBlocker(
      canonicalRoot,
      plan,
      request['savedIdentity'],
      checkWorktreeConfig,
    );
    if (blocker) {
      return { removed: false, blocker };
    }
    return await withStepLease(
      canonicalRoot,
      plan,
      parseStep(request['step']),
      async () => {
        const targetDir = resolveContainedPath(
          canonicalRoot,
          plan.worktreeRoot,
        );
        if (!(await existsNoFollow(targetDir))) {
          return { removed: true };
        }
        // No `worktree prune`: it is repository-wide and would drop other
        // sessions' registrations. A dangling registration is reported instead.
        // Removal runs against the original common directory so it still works
        // after the source checkout has been removed.
        await runGit(canonicalRoot, [
          `--git-dir=${planCommonDir}`,
          'worktree',
          'remove',
          '--',
          targetDir,
        ]);
        return { removed: true };
      },
    );
  }

  if (operation === 'worktree-stop-proof') {
    const step = parseStep(request['step']);
    if (!step) {
      throw new SshWorktreeError(
        'invalid_request',
        'A worktree step is required.',
      );
    }
    const leaseFile = stepLeasePath(canonicalRoot, plan);
    const leasePresent = await existsNoFollow(leaseFile);
    const lease = leasePresent ? await readStepLease(leaseFile) : null;
    let stopped: boolean;
    let reason: string;
    if (!leasePresent) {
      stopped = true;
      reason = 'no-lease';
    } else if (
      lease === null ||
      lease.execution !== step.execution ||
      lease.generation !== step.generation
    ) {
      stopped = false;
      reason = 'unbound-lease';
    } else if (await stepProcessAlive(lease)) {
      stopped = false;
      reason = 'running';
    } else {
      stopped = true;
      reason = 'process-gone';
    }
    const identity = request['identity'];
    const hostId =
      identity && typeof identity === 'object' && !Array.isArray(identity)
        ? ((identity as Record<string, unknown>)['hostId'] ?? null)
        : null;
    return {
      version: 1,
      nodeId: typeof request['nodeId'] === 'string' ? request['nodeId'] : null,
      platform: process.platform,
      hostId: typeof hostId === 'string' ? hostId : null,
      bootId: await currentBootId(),
      worktreeId: plan.worktreeId,
      generation: step.generation,
      execution: step.execution,
      stopped,
      reason,
      lease: lease ?? null,
    };
  }

  throw new SshWorktreeError(
    'invalid_request',
    `Unsupported worktree operation: ${operation}`,
  );
}
