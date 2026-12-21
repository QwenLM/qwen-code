/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WORKTREE_CONTAINER = '.qwen-managed-worktrees';
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const VALID_WORKTREE_ID = /^[A-Za-z0-9._-]{1,128}$/;

export const SSH_WORKTREE_OPERATIONS = new Set([
  'worktree-current-branch',
  'worktree-source',
  'worktree-prepare',
  'worktree-verify',
  'worktree-cleanup-blocker',
  'worktree-cleanup',
  'mirror-fetch',
]);

export function isSshWorktreeOperation(operation: string): boolean {
  return SSH_WORKTREE_OPERATIONS.has(operation);
}

export class SshWorktreeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SshWorktreeError';
    this.code = code;
  }
}

interface PlanInput {
  worktreeId: string;
  worktreeRoot: string;
  cwdRelative: string;
  repositoryRelative: string;
  sourceOffset: string;
  commonDirectory: string;
  commonIdentity: string;
  baseRef?: string;
  baseCommit: string;
  branch: string;
}

interface TargetIdentity {
  device: string;
  inode: string;
  canonicalPath: string;
}

function isWithin(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toPosixRelative(from: string, to: string): string {
  const rel = path.relative(from, to).split(path.sep).join('/');
  return rel === '' ? '.' : rel;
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
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      },
    });
    return trimOutput ? stdout.trim() : stdout;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SshWorktreeError('worktree_git_failed', detail);
  }
}

function stripLineEnding(value: string): string {
  return value.replace(/\r?\n$/, '');
}

async function hasHiddenIndexFlags(cwd: string): Promise<boolean> {
  return await new Promise((resolve, reject) => {
    const child = spawn('git', ['ls-files', '-v', '-z'], {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    let hidden = false;
    let carry = '';
    let stderr = '';
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(hidden);
      }
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(
        new SshWorktreeError('worktree_git_failed', 'git ls-files timed out'),
      );
    }, GIT_TIMEOUT_MS);
    const inspect = (entry: string) => {
      if (!entry) {
        return;
      }
      const flag = entry.charAt(0);
      if (flag === 'S' || (flag >= 'a' && flag <= 'z')) {
        hidden = true;
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (settled) {
        return;
      }
      const text = carry + chunk;
      let start = 0;
      let index = text.indexOf('\0', start);
      while (index >= 0) {
        inspect(text.slice(start, index));
        start = index + 1;
        index = text.indexOf('\0', start);
      }
      carry = text.slice(start);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 4096) {
        stderr += chunk;
      }
    });
    child.on('error', (error) => {
      finish(new SshWorktreeError('worktree_git_failed', error.message));
    });
    child.on('close', (code, signal) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        finish(
          new SshWorktreeError(
            'worktree_git_failed',
            `git ls-files exited ${code ?? 'unknown'}${signal ? ` (${signal})` : ''}: ${stderr.trim()}`,
          ),
        );
        return;
      }
      inspect(carry);
      finish();
    });
  });
}

async function statDeviceInode(targetPath: string): Promise<string> {
  const st = await fs.stat(targetPath, { bigint: true });
  return `${st.dev.toString()}:${st.ino.toString()}`;
}

async function targetIdentity(targetPath: string): Promise<TargetIdentity> {
  const canonicalPath = await fs.realpath(targetPath);
  const st = await fs.stat(canonicalPath, { bigint: true });
  return {
    device: st.dev.toString(),
    inode: st.ino.toString(),
    canonicalPath,
  };
}

function parsePlan(raw: unknown): PlanInput {
  if (!raw || typeof raw !== 'object') {
    throw new SshWorktreeError('invalid_worktree', 'Worktree plan is missing.');
  }
  const map = raw as Record<string, unknown>;
  const req = (key: string): string => {
    const value = map[key];
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new SshWorktreeError(
        'invalid_worktree',
        `Worktree plan missing required field: ${key}`,
      );
    }
    return value;
  };
  const worktreeId = req('worktreeId');
  if (!VALID_WORKTREE_ID.test(worktreeId)) {
    throw new SshWorktreeError('invalid_worktree', 'Invalid worktreeId.');
  }
  const worktreeRoot = req('worktreeRoot');
  const expectedRoot = `${WORKTREE_CONTAINER}/${worktreeId}`;
  if (worktreeRoot !== expectedRoot) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Worktree root must live inside .qwen-managed-worktrees/<worktreeId>.',
    );
  }
  return {
    worktreeId,
    worktreeRoot,
    cwdRelative: req('cwdRelative'),
    repositoryRelative: req('repositoryRelative'),
    sourceOffset: req('sourceOffset'),
    commonDirectory: req('commonDirectory'),
    commonIdentity: req('commonIdentity'),
    baseRef:
      typeof map['baseRef'] === 'string' && map['baseRef'].trim().length > 0
        ? map['baseRef']
        : undefined,
    baseCommit: req('baseCommit'),
    branch: req('branch'),
  };
}

function resolveContainedPath(root: string, relativePath: string): string {
  const clean = relativePath === '.' ? '' : relativePath;
  const resolved = path.resolve(root, clean);
  if (!isWithin(resolved, root)) {
    throw new SshWorktreeError(
      'worktree_layout_unsupported',
      'Path escapes the Workspace root.',
    );
  }
  return resolved;
}

async function resolveCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const branch = stripLineEnding(
      await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], false),
    );
    return branch && branch !== 'HEAD' ? branch : null;
  } catch {
    return null;
  }
}

async function readSavedTarget(
  savedIdentity: unknown,
): Promise<{ gitdir: string; device: string; inode: string } | null> {
  if (typeof savedIdentity !== 'string' || savedIdentity.trim().length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(savedIdentity) as Record<string, unknown>;
    const gitdir = parsed['gitdir'];
    const target = parsed['target'] as Record<string, unknown> | undefined;
    if (
      typeof gitdir === 'string' &&
      target &&
      typeof target['device'] === 'string' &&
      typeof target['inode'] === 'string'
    ) {
      return { gitdir, device: target['device'], inode: target['inode'] };
    }
  } catch {
    return null;
  }
  return null;
}

async function verifyTarget(
  root: string,
  plan: PlanInput,
  savedIdentity: unknown,
): Promise<{
  exists: boolean;
  gitdir?: string;
  branch?: string | null;
  target?: TargetIdentity;
}> {
  const targetDir = resolveContainedPath(root, plan.worktreeRoot);
  try {
    const stat = await fs.lstat(targetDir);
    if (!stat.isDirectory()) {
      throw new SshWorktreeError(
        'worktree_identity_conflict',
        'Worktree target path is not a directory.',
      );
    }
  } catch (error) {
    if (error instanceof SshWorktreeError) {
      throw error;
    }
    return { exists: false };
  }
  const identity = await targetIdentity(targetDir);
  if (!isWithin(identity.canonicalPath, root)) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Worktree directory escapes the Workspace root.',
    );
  }
  const commonDir = await fs.realpath(
    path.resolve(
      targetDir,
      await runGit(targetDir, ['rev-parse', '--git-common-dir']),
    ),
  );
  const actualCommonId = await statDeviceInode(commonDir);
  if (actualCommonId !== plan.commonIdentity) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Worktree common Git directory does not match the planned repository.',
    );
  }
  const gitdir = await fs.realpath(
    path.resolve(
      targetDir,
      await runGit(targetDir, ['rev-parse', '--git-dir']),
    ),
  );
  const saved = await readSavedTarget(savedIdentity);
  if (
    saved &&
    (saved.device !== identity.device ||
      saved.inode !== identity.inode ||
      saved.gitdir !== gitdir)
  ) {
    throw new SshWorktreeError(
      'worktree_identity_conflict',
      'Saved remote worktree identity no longer matches disk.',
    );
  }
  const branch = await resolveCurrentBranch(targetDir);
  return { exists: true, gitdir, branch, target: identity };
}

function cleanBaseRef(baseRef: string): string {
  for (const prefix of ['refs/remotes/origin/', 'origin/', 'refs/heads/']) {
    if (baseRef.startsWith(prefix)) {
      return baseRef.slice(prefix.length);
    }
  }
  return baseRef;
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
      'Choose an existing branch, tag, or commit; revision expressions are not supported.',
    );
  }
}

function remoteBaseRef(baseRef: string): string {
  validateBaseRef(baseRef);
  return cleanBaseRef(baseRef);
}

async function queryRemoteDefaultBranch(
  repoTop: string,
): Promise<string | null> {
  let output: string;
  try {
    output = await runGit(
      repoTop,
      ['ls-remote', '--symref', 'origin', 'HEAD'],
      false,
    );
  } catch {
    return null;
  }
  const prefix = 'ref: refs/heads/';
  for (const line of output.split(/\r?\n/)) {
    const fields = line.split('\t');
    if (fields[1] === 'HEAD' && fields[0]?.startsWith(prefix)) {
      return fields[0].slice(prefix.length);
    }
  }
  return null;
}

async function invalidateOriginHead(repoTop: string): Promise<void> {
  await runGit(repoTop, [
    'symbolic-ref',
    '--delete',
    'refs/remotes/origin/HEAD',
  ]).catch(() => {});
  await runGit(repoTop, ['update-ref', '-d', 'refs/remotes/origin/HEAD']).catch(
    () => {},
  );
}

async function resolveOriginHeadCommit(repoTop: string): Promise<string> {
  const branch = await queryRemoteDefaultBranch(repoTop);
  if (!branch) {
    throw new SshWorktreeError(
      'worktree_remote_default_unresolved',
      'Remote default branch could not be determined.',
    );
  }
  let originHead: string;
  try {
    originHead = stripLineEnding(
      await runGit(
        repoTop,
        ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
        false,
      ),
    );
  } catch {
    throw new SshWorktreeError(
      'worktree_remote_default_unresolved',
      'Remote default branch could not be determined.',
    );
  }
  const expected = `refs/remotes/origin/${branch}`;
  if (originHead !== expected) {
    throw new SshWorktreeError(
      'worktree_remote_default_unresolved',
      `Local origin/HEAD does not match remote default branch: ${branch}`,
    );
  }
  try {
    return await runGit(repoTop, [
      'rev-parse',
      '--verify',
      `${expected}^{commit}`,
    ]);
  } catch {
    throw new SshWorktreeError(
      'worktree_remote_default_unresolved',
      `Remote default branch is unavailable: ${expected}`,
    );
  }
}

async function refreshRemoteDefaultBranch(
  repoTop: string,
): Promise<string | null> {
  const branch = await queryRemoteDefaultBranch(repoTop);
  if (!branch) {
    await invalidateOriginHead(repoTop);
    return null;
  }
  let commit: string;
  try {
    commit = await runGit(repoTop, [
      'rev-parse',
      '--verify',
      `refs/remotes/origin/${branch}^{commit}`,
    ]);
  } catch {
    await invalidateOriginHead(repoTop);
    return null;
  }
  const expected = `refs/remotes/origin/${branch}`;
  await runGit(repoTop, [
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
    expected,
  ]).catch(() => {});
  let actual: string | null = null;
  try {
    actual = stripLineEnding(
      await runGit(
        repoTop,
        ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
        false,
      ),
    );
  } catch {
    actual = null;
  }
  if (actual !== expected) {
    await invalidateOriginHead(repoTop);
    return null;
  }
  return commit;
}

async function resolveSourceCommit(
  repoTop: string,
  baseRef: string | undefined,
  preferRemoteRef: boolean,
): Promise<string> {
  if (preferRemoteRef) {
    if (baseRef) {
      const cleanRef = remoteBaseRef(baseRef);
      if (cleanRef === 'HEAD') {
        return resolveOriginHeadCommit(repoTop);
      }
      return runGit(repoTop, [
        'rev-parse',
        '--verify',
        `refs/remotes/origin/${cleanRef}^{commit}`,
      ]);
    }
    return resolveOriginHeadCommit(repoTop);
  }
  if (baseRef) {
    validateBaseRef(baseRef);
  }
  return runGit(repoTop, [
    'rev-parse',
    '--verify',
    baseRef ? `${baseRef}^{commit}` : 'HEAD^{commit}',
  ]);
}

async function computeCleanupBlocker(
  root: string,
  plan: PlanInput,
  savedIdentity: unknown,
): Promise<string | null> {
  let verified: Awaited<ReturnType<typeof verifyTarget>>;
  try {
    verified = await verifyTarget(root, plan, savedIdentity);
  } catch (error) {
    return error instanceof SshWorktreeError
      ? error.code
      : 'worktree_identity_conflict';
  }
  if (!verified.exists || !verified.gitdir) {
    return null;
  }
  const targetDir = resolveContainedPath(root, plan.worktreeRoot);
  try {
    const entries = await fs.readdir(verified.gitdir);
    if (entries.some((name) => name.endsWith('.lock'))) {
      return 'worktree_git_busy';
    }
  } catch {
    return 'worktree_identity_conflict';
  }
  if (await hasHiddenIndexFlags(targetDir)) {
    return 'worktree_index_flags';
  }
  const porcelain = await runGit(targetDir, [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--ignored=matching',
  ]);
  if (porcelain.length > 0) {
    return 'worktree_dirty';
  }
  const ahead = await runGit(targetDir, [
    'rev-list',
    '--count',
    `${plan.baseCommit}..HEAD`,
  ]);
  if (Number.parseInt(ahead, 10) > 0) {
    return 'worktree_unretained_commit';
  }
  return null;
}

export async function executeSshWorktreeOperation(
  operation: string,
  root: string,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const canonicalRoot = await fs.realpath(root);
  if (operation === 'mirror-fetch') {
    const repoUrl =
      typeof request['repoUrl'] === 'string' &&
      request['repoUrl'].trim().length > 0
        ? request['repoUrl'].trim()
        : undefined;
    const baseRef =
      typeof request['baseRef'] === 'string' &&
      request['baseRef'].trim().length > 0
        ? request['baseRef']
        : undefined;
    const topRaw = await runGit(canonicalRoot, [
      'rev-parse',
      '--show-toplevel',
    ]);
    const repoTop = await fs.realpath(topRaw);
    if (!isWithin(repoTop, canonicalRoot)) {
      throw new SshWorktreeError(
        'mirror_layout_unsupported',
        'Mirror Git top-level lies outside the registered Workspace root.',
      );
    }
    if (repoUrl) {
      const actualOrigin = await runGit(repoTop, [
        'remote',
        'get-url',
        'origin',
      ]);
      if (actualOrigin !== repoUrl) {
        throw new SshWorktreeError(
          'mirror_origin_mismatch',
          'Configured origin URL does not match pool repoUrl.',
        );
      }
    }
    const cleanRef = baseRef ? remoteBaseRef(baseRef) : undefined;
    await runGit(repoTop, [
      'fetch',
      '--prune',
      'origin',
      '+refs/heads/*:refs/remotes/origin/*',
    ]);
    const defaultHeadCommit = await refreshRemoteDefaultBranch(repoTop);
    if (cleanRef) {
      if (cleanRef === 'HEAD') {
        return {
          fetched: true,
          headCommit:
            defaultHeadCommit ?? (await resolveOriginHeadCommit(repoTop)),
        };
      }
      let headCommit: string;
      try {
        headCommit = await runGit(repoTop, [
          'rev-parse',
          '--verify',
          `refs/remotes/origin/${cleanRef}^{commit}`,
        ]);
      } catch {
        throw new SshWorktreeError(
          'worktree_base_ref_not_found',
          `Base ref not found: ${baseRef}`,
        );
      }
      return { fetched: true, headCommit };
    }
    return defaultHeadCommit
      ? { fetched: true, headCommit: defaultHeadCommit }
      : { fetched: true };
  }

  if (operation === 'worktree-current-branch') {
    const cwdRelative =
      typeof request['cwdRelative'] === 'string' ? request['cwdRelative'] : '.';
    const cwd = resolveContainedPath(canonicalRoot, cwdRelative);
    return { branch: await resolveCurrentBranch(cwd) };
  }

  if (operation === 'worktree-source') {
    const cwdRelative =
      typeof request['cwdRelative'] === 'string' ? request['cwdRelative'] : '.';
    const baseRef =
      typeof request['baseRef'] === 'string' &&
      request['baseRef'].trim().length > 0
        ? request['baseRef']
        : undefined;
    const cwd = resolveContainedPath(canonicalRoot, cwdRelative);
    let topRaw: string;
    try {
      topRaw = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    } catch {
      throw new SshWorktreeError(
        'worktree_not_git',
        'Workspace directory is not a Git repository.',
      );
    }
    const repoTop = await fs.realpath(topRaw);
    if (!isWithin(repoTop, canonicalRoot)) {
      throw new SshWorktreeError(
        'worktree_layout_unsupported',
        'Git repository top-level lies outside the registered Workspace root.',
      );
    }
    const commonRaw = await runGit(repoTop, ['rev-parse', '--git-common-dir']);
    const commonDir = await fs.realpath(path.resolve(repoTop, commonRaw));
    const commonIdentity = await statDeviceInode(commonDir);
    const preferRemoteRef = request['preferRemoteRef'] === true;
    let commit: string;
    try {
      commit = await resolveSourceCommit(repoTop, baseRef, preferRemoteRef);
    } catch (error) {
      if (
        error instanceof SshWorktreeError &&
        (error.code === 'worktree_remote_default_unresolved' ||
          error.code === 'worktree_invalid_ref')
      ) {
        throw error;
      }
      throw new SshWorktreeError(
        baseRef ? 'worktree_base_ref_not_found' : 'worktree_unborn_head',
        baseRef
          ? `Base ref not found: ${baseRef}`
          : 'Repository has no committed HEAD yet.',
      );
    }
    const branchOut = await runGit(
      repoTop,
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
      false,
    );
    const branches = branchOut
      ? branchOut.split(/\r?\n/).filter((line) => line.length > 0)
      : [];
    return {
      repositoryRelative: toPosixRelative(canonicalRoot, repoTop),
      offset: toPosixRelative(repoTop, cwd),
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
    const targetDir = resolveContainedPath(canonicalRoot, plan.worktreeRoot);
    await runGit(repoDir, [
      'worktree',
      'add',
      '-b',
      plan.branch,
      targetDir,
      plan.baseCommit,
    ]);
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
      await runGit(repoDir, ['worktree', 'remove', targetDir]);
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
    try {
      await runGit(repoDir, ['branch', '-d', plan.branch]);
    } catch {
      // Branch may already be absent or checked out elsewhere.
    }
    return { removed: true };
  }

  throw new SshWorktreeError(
    'invalid_request',
    `Unsupported worktree operation: ${operation}`,
  );
}

export async function executeSshMirrorEnsure(
  mirrorPath: string,
  repoUrl: string,
  defaultBranch?: string,
): Promise<Record<string, unknown>> {
  const cleanUrl = repoUrl.trim();
  if (!cleanUrl || cleanUrl.startsWith('-')) {
    throw new SshWorktreeError('invalid_request', 'Invalid repoUrl.');
  }
  let exists = false;
  try {
    const stat = await fs.lstat(mirrorPath);
    if (!stat.isDirectory()) {
      throw new SshWorktreeError(
        'mirror_path_conflict',
        'Mirror path exists and is not a directory.',
      );
    }
    exists = true;
  } catch (error) {
    if (error instanceof SshWorktreeError) {
      throw error;
    }
  }
  let cloned = false;
  if (!exists) {
    await fs.mkdir(path.dirname(mirrorPath), { recursive: true });
    const cloneArgs = ['clone', '--origin', 'origin'];
    if (defaultBranch && defaultBranch.trim().length > 0) {
      cloneArgs.push('--branch', defaultBranch);
    }
    cloneArgs.push(cleanUrl, mirrorPath);
    await runGit(path.dirname(mirrorPath), cloneArgs);
    cloned = true;
  } else {
    const actualOrigin = await runGit(mirrorPath, [
      'remote',
      'get-url',
      'origin',
    ]);
    if (actualOrigin !== cleanUrl) {
      throw new SshWorktreeError(
        'mirror_origin_mismatch',
        'Existing mirror origin URL does not match repoUrl.',
      );
    }
    await runGit(mirrorPath, [
      'fetch',
      '--prune',
      'origin',
      '+refs/heads/*:refs/remotes/origin/*',
    ]);
    await refreshRemoteDefaultBranch(mirrorPath);
  }
  const canonicalPath = await fs.realpath(mirrorPath);
  const headCommit = await runGit(canonicalPath, ['rev-parse', 'HEAD']);
  return { canonicalPath, cloned, fetched: true, headCommit };
}
