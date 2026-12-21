/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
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
]);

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

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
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
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: gitEnv(),
    });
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
    const child = spawn('git', args, {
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

  const commonStat = await fs.stat(commonDir, { bigint: true });
  if (`${commonStat.dev}:${commonStat.ino}` !== plan.commonIdentity) {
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

async function computeCleanupBlocker(
  canonicalRoot: string,
  plan: WorktreePlan,
  savedIdentity?: unknown,
): Promise<string | null> {
  let verified: Awaited<ReturnType<typeof verifyTarget>>;
  try {
    verified = await verifyTarget(canonicalRoot, plan, savedIdentity);
  } catch (error) {
    if (error instanceof SshWorktreeError) {
      return error.code;
    }
    return 'worktree_identity_conflict';
  }
  if (!verified.exists || !verified.target || !verified.gitdir) {
    return null;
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
    const commonRaw = await runGit(repoTop, ['rev-parse', '--git-common-dir']);
    const commonDir = await fs.realpath(path.resolve(repoTop, commonRaw));
    if (!isWithin(canonicalRoot, commonDir)) {
      throw new SshWorktreeError(
        'worktree_layout_unsupported',
        'Git common directory must stay inside registered storage root.',
      );
    }
    const commonStat = await fs.stat(commonDir, { bigint: true });
    const commonIdentity = `${commonStat.dev}:${commonStat.ino}`;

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
  const repoDir = resolveContainedPath(canonicalRoot, plan.repositoryRelative);

  if (operation === 'worktree-verify') {
    const verified = await verifyTarget(
      canonicalRoot,
      plan,
      request['savedIdentity'],
    );
    return verified;
  }

  if (operation === 'worktree-prepare') {
    const existing = await verifyTarget(canonicalRoot, plan, null);
    if (existing.exists) {
      await inspectDirIdentity(
        resolveContainedPath(canonicalRoot, plan.cwdRelative),
      );
      return {
        gitdir: existing.gitdir,
        branch: existing.branch ?? plan.branch,
        target: existing.target,
      };
    }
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
    const targetDir = resolveContainedPath(canonicalRoot, plan.worktreeRoot);
    await runGit(repoDir, [
      'worktree',
      'add',
      '-b',
      plan.branch,
      '--',
      targetDir,
      plan.baseCommit,
    ]);
    const cwdPath = resolveContainedPath(canonicalRoot, plan.cwdRelative);
    await inspectDirIdentity(cwdPath);
    const created = await verifyTarget(canonicalRoot, plan, null);
    if (!created.exists) {
      throw new SshWorktreeError(
        'worktree_git_failed',
        'Worktree directory was not created.',
      );
    }
    return {
      gitdir: created.gitdir,
      branch: created.branch ?? plan.branch,
      target: created.target,
    };
  }

  if (operation === 'worktree-cleanup-blocker') {
    const blocker = await computeCleanupBlocker(
      canonicalRoot,
      plan,
      request['savedIdentity'],
    );
    return { blocker };
  }

  if (operation === 'worktree-cleanup') {
    const blocker = await computeCleanupBlocker(
      canonicalRoot,
      plan,
      request['savedIdentity'],
    );
    if (blocker) {
      return { removed: false, blocker };
    }
    const targetDir = resolveContainedPath(canonicalRoot, plan.worktreeRoot);
    try {
      await fs.lstat(targetDir);
      await runGit(repoDir, ['worktree', 'remove', '--', targetDir]);
    } catch (error) {
      if (error instanceof SshWorktreeError) {
        throw error;
      }
      // Target already absent; prune stale metadata below.
    }
    try {
      await runGit(repoDir, ['worktree', 'prune']);
    } catch {
      // Best-effort prune.
    }
    return { removed: true };
  }

  throw new SshWorktreeError(
    'invalid_request',
    `Unsupported worktree operation: ${operation}`,
  );
}
