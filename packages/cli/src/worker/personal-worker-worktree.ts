/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { mkdir, readdir, realpath, rmdir, rm } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  execGit,
  isUnsafeIndexPath,
} from '@qwen-code/serve/workspace-git-read.js';
import type { RelayedWorkerRequest } from './personal-worker-agent.js';
import {
  PersonalWorkerGitConfigError,
  lstatOptional,
  resolvePersonalWorkerGitLayout,
  sanitizedGitEnv,
  scanPersonalWorkerGitConfig,
  type PersonalWorkerGitLayout,
} from './personal-worker-git-layout.js';
import { workspaceIdentity } from './personal-worker-git-legacy.js';
import {
  evaluateDirectoryAccess,
  isPathWithinRoots,
  isPrivateQwenStatePath,
} from './personal-worker-policy.js';

const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_CONCURRENT_OPS = 2;
const WORKTREE_OP_TIMEOUT_MS = 45_000;
const WORKTREE_CONTAINER_DIR = '.qwen-worker-worktrees';
const MAX_PATH_LENGTH = 1024;
const MAX_REF_LENGTH = 256;
const MAX_BRANCH_LIST = 200;
const MAX_NESTED_WALK_DEPTH = 12;
const MAX_NESTED_WALK_DIRS = 5_000;
const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;

const GIT_BUSY_MARKERS = [
  'index.lock',
  'HEAD.lock',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'locked',
] as const;

let activeOps = 0;
const activeRepoMutations = new Set<string>();

export interface WorktreeBlocker {
  readonly code: string;
  readonly overridable: boolean;
  readonly message: string;
}

export interface WorktreeHandlerReply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly errorCode?: string;
}

interface ParsedWorktreeRequest {
  readonly operation: 'inspect' | 'create' | 'preflightRemove' | 'remove';
  readonly targetPath: string;
  readonly markerId: string;
  readonly branchName?: string;
  readonly baseRef?: string;
  readonly existingBranch?: boolean;
  readonly parentPath?: string;
  readonly force?: boolean;
  readonly deleteBranch?: boolean;
  readonly forceDeleteBranch?: boolean;
  readonly sourceMainRepoRoot?: string;
}

interface PreflightEvaluation {
  readonly isLinkedWorktree: boolean;
  readonly canonicalRoot: string;
  readonly branch: string | null;
  readonly canRemove: boolean;
  readonly forceOverridable: boolean;
  readonly blockers: WorktreeBlocker[];
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly unpushedCount: number;
  readonly alreadyRemoved?: boolean;
  readonly layout?: PersonalWorkerGitLayout;
}

function fail(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): WorktreeHandlerReply {
  return {
    status,
    errorCode: code,
    body: {
      error: message,
      code,
      ...(extra ?? {}),
    },
  };
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isSafePathInput(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    !hasControlChars(value)
  );
}

function isSafeRefChars(value: string): boolean {
  if (
    !value ||
    value.length > MAX_REF_LENGTH ||
    value !== value.trim() ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('//') ||
    value.includes('/.') ||
    value.includes('@{') ||
    value.includes('\\') ||
    hasControlChars(value) ||
    /[\s~^:?*[\]]/.test(value)
  ) {
    return false;
  }
  for (const segment of value.split('/')) {
    if (
      !segment ||
      segment.startsWith('.') ||
      segment.endsWith('.') ||
      segment.endsWith('.lock')
    ) {
      return false;
    }
  }
  return true;
}

function isValidBranchSyntax(value: unknown): value is string {
  return typeof value === 'string' && value !== 'HEAD' && isSafeRefChars(value);
}

function isValidBaseRefSyntax(value: unknown): value is string {
  return (
    typeof value === 'string' && (value === 'HEAD' || isSafeRefChars(value))
  );
}

function sanitizeSegment(
  raw: string,
  fallback: string,
  maxLen: number,
): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[-.]+$/, '')
    .slice(0, maxLen)
    .replace(/[-.]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cleaned) ? cleaned : fallback;
}

function buildRepoSlug(mainRepoRoot: string): string {
  return sanitizeSegment(path.basename(mainRepoRoot), 'repo', 64);
}

function buildDirSlug(branchName: string): {
  primary: string;
  suffixed: string;
} {
  const primary = sanitizeSegment(branchName, 'wt', 48);
  const hash6 = createHash('sha256')
    .update(branchName)
    .digest('hex')
    .slice(0, 6);
  return {
    primary,
    suffixed: `${primary.slice(0, 48)}-${hash6}`,
  };
}

function remainingMs(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

async function runSafeGit(
  args: string[],
  options: {
    cwd: string;
    deadline: number;
    readOnly?: boolean;
    maxBytes?: number;
    allowOne?: boolean;
    extraEnv?: NodeJS.ProcessEnv;
  },
): Promise<string> {
  const prefix = [
    '--no-pager',
    ...(options.readOnly ? ['--no-optional-locks'] : []),
    ...NO_EXEC_CONFIG,
    '-c',
    `core.hooksPath=${devNull}`,
  ];
  const out = await execGit([...prefix, ...args], {
    cwd: options.cwd,
    env: sanitizedGitEnv(options.extraEnv),
    timeout: remainingMs(options.deadline),
    maxBytes: options.maxBytes ?? MAX_GIT_OUTPUT_BYTES,
    allowOne: options.allowOne,
  });
  return out.toString('utf8');
}

async function resolveCanonicalRoots(
  allowedRoots: readonly string[],
): Promise<string[]> {
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const root of allowedRoots) {
    const resolved = await realpath(root).catch(() => '');
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      roots.push(resolved);
    }
  }
  return roots;
}

function computeSuggestedParents(
  mainRepoRoot: string,
  commonDir: string,
  canonicalRoots: readonly string[],
): string[] {
  const out: string[] = [];
  for (const root of canonicalRoots) {
    if (
      !isPrivateQwenStatePath(root) &&
      !isPathWithinRoots(root, [mainRepoRoot]) &&
      !isPathWithinRoots(root, [commonDir])
    ) {
      out.push(root);
    }
  }
  return out;
}

function parseRequest(req: RelayedWorkerRequest): ParsedWorktreeRequest | null {
  if (
    req.method.toUpperCase() !== 'POST' ||
    req.path !== '/workspace-worktree' ||
    !req.body ||
    Buffer.byteLength(req.body, 'utf8') > MAX_REQUEST_BYTES
  ) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(req.body);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const operation = obj['operation'];
  if (
    operation !== 'inspect' &&
    operation !== 'create' &&
    operation !== 'preflightRemove' &&
    operation !== 'remove'
  ) {
    return null;
  }
  if (!isSafePathInput(obj['path'])) {
    return null;
  }
  const markerId = obj['markerId'];
  if (
    typeof markerId !== 'string' ||
    markerId.length === 0 ||
    markerId.length > 128 ||
    hasControlChars(markerId)
  ) {
    return null;
  }
  if (
    obj['branchName'] !== undefined &&
    typeof obj['branchName'] !== 'string'
  ) {
    return null;
  }
  if (obj['baseRef'] !== undefined && typeof obj['baseRef'] !== 'string') {
    return null;
  }
  if (
    obj['existingBranch'] !== undefined &&
    typeof obj['existingBranch'] !== 'boolean'
  ) {
    return null;
  }
  if (obj['parentPath'] !== undefined && !isSafePathInput(obj['parentPath'])) {
    return null;
  }
  if (obj['force'] !== undefined && typeof obj['force'] !== 'boolean') {
    return null;
  }
  if (
    obj['deleteBranch'] !== undefined &&
    typeof obj['deleteBranch'] !== 'boolean'
  ) {
    return null;
  }
  if (
    obj['forceDeleteBranch'] !== undefined &&
    typeof obj['forceDeleteBranch'] !== 'boolean'
  ) {
    return null;
  }
  if (
    obj['sourceMainRepoRoot'] !== undefined &&
    !isSafePathInput(obj['sourceMainRepoRoot'])
  ) {
    return null;
  }
  return {
    operation,
    targetPath: obj['path'],
    markerId,
    branchName: obj['branchName'],
    baseRef: obj['baseRef'],
    existingBranch: obj['existingBranch'],
    parentPath: obj['parentPath'],
    force: obj['force'],
    deleteBranch: obj['deleteBranch'],
    forceDeleteBranch: obj['forceDeleteBranch'],
    sourceMainRepoRoot: obj['sourceMainRepoRoot'],
  };
}

async function verifyExistingDirectoryAndMarker(
  targetPath: string,
  markerId: string,
  allowedRoots: readonly string[],
): Promise<WorktreeHandlerReply | null> {
  const access = await evaluateDirectoryAccess(targetPath, allowedRoots);
  if (!access.allowed || access.canonicalPath !== targetPath) {
    return fail(
      403,
      'local_policy_denied',
      'Workspace path is outside allowed roots or is not canonical.',
    );
  }
  const identity = await workspaceIdentity(targetPath).catch(() => null);
  if (!identity || identity.markerId !== markerId) {
    return fail(
      403,
      'local_policy_denied',
      'Workspace directory identity does not match registered marker.',
    );
  }
  return null;
}

async function verifyNoSymlinkContainerChain(
  parentDir: string,
  containerSegments: readonly string[],
  canonicalRoots: readonly string[],
): Promise<boolean> {
  let current = parentDir;
  const parentStat = await lstatOptional(current);
  if (!parentStat || !parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    return false;
  }
  const parentReal = await realpath(current).catch(() => '');
  if (
    parentReal !== current ||
    !isPathWithinRoots(parentReal, canonicalRoots) ||
    isPrivateQwenStatePath(parentReal)
  ) {
    return false;
  }
  for (const segment of containerSegments) {
    current = path.join(current, segment);
    const info = await lstatOptional(current);
    if (!info) {
      break;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return false;
    }
    const real = await realpath(current).catch(() => '');
    if (
      real !== current ||
      !isPathWithinRoots(real, canonicalRoots) ||
      isPrivateQwenStatePath(real)
    ) {
      return false;
    }
  }
  return true;
}

async function readCurrentBranch(
  layout: PersonalWorkerGitLayout,
  deadline: number,
): Promise<string | null> {
  try {
    const out = await runSafeGit(
      [
        `--git-dir=${layout.gitDir}`,
        'symbolic-ref',
        '--quiet',
        '--short',
        'HEAD',
      ],
      { cwd: layout.repoRoot, deadline, readOnly: true, maxBytes: 4096 },
    );
    const branch = out.trim();
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

async function handleInspect(
  parsed: ParsedWorktreeRequest,
  allowedRoots: readonly string[],
  deadline: number,
): Promise<WorktreeHandlerReply> {
  const denied = await verifyExistingDirectoryAndMarker(
    parsed.targetPath,
    parsed.markerId,
    allowedRoots,
  );
  if (denied) {
    return denied;
  }

  const canonicalRoots = await resolveCanonicalRoots(allowedRoots);
  const dotGit = await lstatOptional(path.join(parsed.targetPath, '.git'));
  if (!dotGit) {
    return {
      status: 200,
      body: {
        isGitRepo: false,
        isLinkedWorktree: false,
        mainRepoRoot: null,
        currentBranch: null,
        branches: [],
        defaultTargetParent: null,
        canCreate: false,
        createBlocker: 'worktree_not_git_repo',
        suggestedParents: [],
      },
    };
  }

  let layout: PersonalWorkerGitLayout;
  try {
    layout = await resolvePersonalWorkerGitLayout(
      parsed.targetPath,
      allowedRoots,
      deadline,
    );
    await scanPersonalWorkerGitConfig(layout, deadline);
  } catch (error) {
    if (error instanceof PersonalWorkerGitConfigError) {
      return fail(
        409,
        'workspace_git_unavailable',
        'Repository Git configuration failed safety validation.',
      );
    }
    return fail(
      409,
      'worktree_scope_invalid',
      'Repository layout failed worktree safety validation.',
    );
  }

  const currentBranch = await readCurrentBranch(layout, deadline);
  let branches: string[] = [];
  try {
    const rawRefs = await runSafeGit(
      [
        `--git-dir=${layout.commonDir}`,
        'for-each-ref',
        '--sort=-committerdate',
        `--count=${MAX_BRANCH_LIST}`,
        '--format=%(refname:short)',
        'refs/heads',
      ],
      {
        cwd: layout.mainRepoRoot,
        deadline,
        readOnly: true,
        maxBytes: 256 * 1024,
      },
    );
    branches = rawRefs
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    branches = [];
  }

  const parentDir = path.dirname(layout.mainRepoRoot);
  const parentAccess = await evaluateDirectoryAccess(parentDir, allowedRoots);
  const parentValid =
    parentAccess.allowed &&
    parentAccess.canonicalPath === parentDir &&
    parentDir !== layout.mainRepoRoot &&
    !isPrivateQwenStatePath(parentDir) &&
    !isPathWithinRoots(parentDir, [layout.mainRepoRoot]) &&
    !isPathWithinRoots(parentDir, [layout.commonDir]);

  const suggestedParents = computeSuggestedParents(
    layout.mainRepoRoot,
    layout.commonDir,
    canonicalRoots,
  );

  // Post-verify layout identity to guard against TOCTOU swaps.
  try {
    const after = await resolvePersonalWorkerGitLayout(
      parsed.targetPath,
      allowedRoots,
      deadline,
    );
    if (after.identity !== layout.identity) {
      return fail(
        409,
        'worktree_scope_invalid',
        'Repository layout changed during inspection.',
      );
    }
  } catch {
    return fail(
      409,
      'worktree_scope_invalid',
      'Repository layout changed during inspection.',
    );
  }

  return {
    status: 200,
    body: {
      isGitRepo: true,
      isLinkedWorktree: layout.kind === 'linked-worktree',
      mainRepoRoot: layout.mainRepoRoot,
      currentBranch,
      branches,
      defaultTargetParent: parentValid ? parentDir : null,
      canCreate: parentValid,
      ...(parentValid
        ? {}
        : {
            createBlocker: 'worktree_parent_outside_allowed_roots',
            parentDir,
            hint: `qwen worker roots add ${JSON.stringify(parentDir)}`,
          }),
      suggestedParents,
    },
  };
}

async function isBranchCheckedOutInWorktrees(
  commonDir: string,
  mainRepoRoot: string,
  branchName: string,
  deadline: number,
): Promise<boolean> {
  const output = await runSafeGit(
    [`--git-dir=${commonDir}`, 'worktree', 'list', '--porcelain'],
    { cwd: mainRepoRoot, deadline, readOnly: true, maxBytes: 512 * 1024 },
  );
  const needle = `branch refs/heads/${branchName}`;
  return output.split(/\r?\n/).some((line) => line === needle);
}

async function handleCreate(
  parsed: ParsedWorktreeRequest,
  allowedRoots: readonly string[],
  deadline: number,
): Promise<WorktreeHandlerReply> {
  const denied = await verifyExistingDirectoryAndMarker(
    parsed.targetPath,
    parsed.markerId,
    allowedRoots,
  );
  if (denied) {
    return denied;
  }

  if (!isValidBranchSyntax(parsed.branchName)) {
    return fail(
      400,
      'worktree_invalid_ref',
      'Branch name is empty or contains invalid Git reference characters.',
    );
  }
  const branchName = parsed.branchName;
  const existingBranch = parsed.existingBranch === true;
  const baseRef = parsed.baseRef ?? 'HEAD';
  if (!existingBranch && !isValidBaseRefSyntax(baseRef)) {
    return fail(
      400,
      'worktree_invalid_ref',
      'Base reference contains invalid Git reference characters.',
    );
  }

  const dotGit = await lstatOptional(path.join(parsed.targetPath, '.git'));
  if (!dotGit) {
    return fail(
      409,
      'worktree_not_git_repo',
      'Workspace is not a Git repository.',
    );
  }

  let layout: PersonalWorkerGitLayout;
  try {
    layout = await resolvePersonalWorkerGitLayout(
      parsed.targetPath,
      allowedRoots,
      deadline,
    );
    await scanPersonalWorkerGitConfig(layout, deadline);
  } catch (error) {
    if (error instanceof PersonalWorkerGitConfigError) {
      return fail(
        409,
        'workspace_git_unavailable',
        'Repository Git configuration failed safety validation.',
      );
    }
    return fail(
      409,
      'worktree_scope_invalid',
      'Repository layout failed worktree safety validation.',
    );
  }

  // Serialize mutating worktree operations per repository to prevent concurrent
  // create/remove races and ensure error-path rollback only touches our own target.
  if (activeRepoMutations.has(layout.commonDir)) {
    return fail(
      429,
      'worktree_busy',
      'Another worktree operation is already in progress for this repository.',
    );
  }
  activeRepoMutations.add(layout.commonDir);
  try {
    return await executeCreateWithRepoLock(
      parsed,
      allowedRoots,
      deadline,
      layout,
      branchName,
      existingBranch,
      baseRef,
    );
  } finally {
    activeRepoMutations.delete(layout.commonDir);
  }
}

async function executeCreateWithRepoLock(
  parsed: ParsedWorktreeRequest,
  allowedRoots: readonly string[],
  deadline: number,
  layout: PersonalWorkerGitLayout,
  branchName: string,
  existingBranch: boolean,
  baseRef: string,
): Promise<WorktreeHandlerReply> {
  // Validate branch name with git check-ref-format before mutating anything.
  try {
    await runSafeGit(['check-ref-format', `refs/heads/${branchName}`], {
      cwd: layout.mainRepoRoot,
      deadline,
      readOnly: true,
      maxBytes: 4096,
    });
  } catch {
    return fail(
      400,
      'worktree_invalid_ref',
      'Branch name failed git check-ref-format validation.',
    );
  }

  const canonicalRoots = await resolveCanonicalRoots(allowedRoots);
  const suggestedParents = computeSuggestedParents(
    layout.mainRepoRoot,
    layout.commonDir,
    canonicalRoots,
  );
  const requestedParent =
    parsed.parentPath ?? path.dirname(layout.mainRepoRoot);
  const parentAccess = await evaluateDirectoryAccess(
    requestedParent,
    allowedRoots,
  );
  if (!parentAccess.allowed || !parentAccess.canonicalPath) {
    return fail(
      409,
      'worktree_parent_outside_allowed_roots',
      `Worktree parent directory is outside allowed roots. Add it with: qwen worker roots add ${JSON.stringify(requestedParent)}`,
      {
        parentDir: requestedParent,
        suggestedParents,
        hint: `qwen worker roots add ${JSON.stringify(requestedParent)}`,
      },
    );
  }
  const resolvedParent = parentAccess.canonicalPath;
  if (
    resolvedParent === layout.mainRepoRoot ||
    isPrivateQwenStatePath(resolvedParent) ||
    isPathWithinRoots(resolvedParent, [layout.mainRepoRoot]) ||
    isPathWithinRoots(resolvedParent, [layout.commonDir])
  ) {
    return fail(
      409,
      'worktree_parent_outside_allowed_roots',
      'Worktree parent directory cannot be inside the repository or private state.',
      {
        parentDir: resolvedParent,
        suggestedParents,
      },
    );
  }

  // Check branch existence & resolve base commit.
  const existingRefOut = await runSafeGit(
    [
      `--git-dir=${layout.commonDir}`,
      'for-each-ref',
      '--format=%(refname)',
      `refs/heads/${branchName}`,
    ],
    { cwd: layout.mainRepoRoot, deadline, readOnly: true, maxBytes: 4096 },
  ).catch(() => null);
  if (existingRefOut === null) {
    return fail(
      500,
      'worktree_git_failed',
      'Failed to inspect local branches in repository.',
    );
  }
  const branchExists = existingRefOut.trim() === `refs/heads/${branchName}`;
  let baseCommit = '';
  if (existingBranch) {
    if (!branchExists) {
      return fail(
        400,
        'worktree_invalid_ref',
        `Branch "${branchName}" does not exist.`,
      );
    }
    const checkedOut = await isBranchCheckedOutInWorktrees(
      layout.commonDir,
      layout.mainRepoRoot,
      branchName,
      deadline,
    ).catch(() => true);
    if (checkedOut) {
      return fail(
        409,
        'worktree_branch_conflict',
        `Branch "${branchName}" is already checked out in another worktree.`,
      );
    }
    const resolved = await runSafeGit(
      [
        `--git-dir=${layout.commonDir}`,
        'rev-parse',
        '--verify',
        '--end-of-options',
        `refs/heads/${branchName}^{commit}`,
      ],
      { cwd: layout.mainRepoRoot, deadline, readOnly: true, maxBytes: 4096 },
    ).catch(() => '');
    baseCommit = resolved.trim();
  } else {
    if (branchExists) {
      return fail(
        409,
        'worktree_branch_conflict',
        `Branch "${branchName}" already exists.`,
      );
    }
    const resolved = await runSafeGit(
      [
        `--git-dir=${layout.gitDir}`,
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${baseRef}^{commit}`,
      ],
      { cwd: layout.repoRoot, deadline, readOnly: true, maxBytes: 4096 },
    ).catch(() => '');
    baseCommit = resolved.trim();
  }
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(baseCommit)) {
    return fail(
      400,
      'worktree_invalid_ref',
      `Base reference "${baseRef}" could not be resolved to a commit.`,
    );
  }

  const repoSlug = buildRepoSlug(layout.mainRepoRoot);
  const { primary, suffixed } = buildDirSlug(branchName);
  const containerOk = await verifyNoSymlinkContainerChain(
    resolvedParent,
    [WORKTREE_CONTAINER_DIR, repoSlug],
    canonicalRoots,
  );
  if (!containerOk) {
    return fail(
      409,
      'worktree_scope_invalid',
      'Worktree container path failed symlink and allowed-roots checks.',
    );
  }
  const containerDir = path.join(
    resolvedParent,
    WORKTREE_CONTAINER_DIR,
    repoSlug,
  );
  let targetPath = path.join(containerDir, primary);
  if ((await lstatOptional(targetPath)) !== undefined) {
    targetPath = path.join(containerDir, suffixed);
    if ((await lstatOptional(targetPath)) !== undefined) {
      return fail(
        409,
        'worktree_path_conflict',
        'Target worktree directory already exists.',
      );
    }
  }
  if (
    targetPath.length > MAX_PATH_LENGTH ||
    !isPathWithinRoots(targetPath, canonicalRoots) ||
    isPathWithinRoots(targetPath, [layout.mainRepoRoot]) ||
    isPathWithinRoots(targetPath, [layout.commonDir]) ||
    isPrivateQwenStatePath(targetPath)
  ) {
    return fail(
      409,
      'worktree_scope_invalid',
      'Computed worktree path is outside allowed bounds.',
    );
  }

  await mkdir(containerDir, { recursive: true });
  const realContainer = await realpath(containerDir).catch(() => '');
  if (
    realContainer !== containerDir ||
    !isPathWithinRoots(realContainer, canonicalRoots)
  ) {
    return fail(
      409,
      'worktree_scope_invalid',
      'Worktree container directory is not canonical within allowed roots.',
    );
  }
  if ((await lstatOptional(targetPath)) !== undefined) {
    return fail(
      409,
      'worktree_path_conflict',
      'Target worktree directory already exists.',
    );
  }

  // Re-verify source layout and config immediately before invoking git worktree add.
  try {
    const freshLayout = await resolvePersonalWorkerGitLayout(
      parsed.targetPath,
      allowedRoots,
      deadline,
    );
    if (freshLayout.identity !== layout.identity) {
      return fail(
        409,
        'worktree_scope_invalid',
        'Repository layout changed before worktree creation.',
      );
    }
    await scanPersonalWorkerGitConfig(freshLayout, deadline);
  } catch {
    return fail(
      409,
      'worktree_scope_invalid',
      'Repository failed pre-create safety re-verification.',
    );
  }

  const addArgs = existingBranch
    ? [
        `--git-dir=${layout.commonDir}`,
        'worktree',
        'add',
        '--',
        targetPath,
        branchName,
      ]
    : [
        `--git-dir=${layout.commonDir}`,
        'worktree',
        'add',
        '-b',
        branchName,
        '--',
        targetPath,
        baseCommit,
      ];

  try {
    await runSafeGit(addArgs, {
      cwd: layout.mainRepoRoot,
      deadline,
      maxBytes: 256 * 1024,
    });
  } catch {
    // Best-effort cleanup of partially created worktree or branch.
    await rm(targetPath, { recursive: true, force: true }).catch(() => {});
    await runSafeGit([`--git-dir=${layout.commonDir}`, 'worktree', 'prune'], {
      cwd: layout.mainRepoRoot,
      deadline: Date.now() + 5_000,
    }).catch(() => {});
    if (!existingBranch) {
      await runSafeGit(
        [`--git-dir=${layout.commonDir}`, 'branch', '-D', '--', branchName],
        {
          cwd: layout.mainRepoRoot,
          deadline: Date.now() + 5_000,
        },
      ).catch(() => {});
    }
    return fail(
      409,
      'worktree_create_failed',
      'Git failed to create the linked worktree.',
    );
  }

  // Post-verify newly created worktree is canonical, inside allowedRoots, and linked to commonDir.
  try {
    const canonicalTarget = await realpath(targetPath);
    if (
      canonicalTarget !== targetPath ||
      !isPathWithinRoots(canonicalTarget, canonicalRoots)
    ) {
      throw new Error('non-canonical worktree target');
    }
    const wtLayout = await resolvePersonalWorkerGitLayout(
      canonicalTarget,
      allowedRoots,
      deadline,
    );
    if (
      wtLayout.kind !== 'linked-worktree' ||
      wtLayout.commonDir !== layout.commonDir
    ) {
      throw new Error('created worktree layout mismatch');
    }
    const wtIdentity = await workspaceIdentity(canonicalTarget);
    return {
      status: 200,
      body: {
        canonicalPath: canonicalTarget,
        markerId: wtIdentity.markerId,
        branch: branchName,
        baseCommit,
        mainRepoRoot: layout.mainRepoRoot,
      },
    };
  } catch {
    await runSafeGit(
      [
        `--git-dir=${layout.commonDir}`,
        'worktree',
        'remove',
        '--force',
        '--',
        targetPath,
      ],
      { cwd: layout.mainRepoRoot, deadline: Date.now() + 5_000 },
    ).catch(() => {});
    if (!existingBranch) {
      await runSafeGit(
        [`--git-dir=${layout.commonDir}`, 'branch', '-D', '--', branchName],
        { cwd: layout.mainRepoRoot, deadline: Date.now() + 5_000 },
      ).catch(() => {});
    }
    return fail(
      409,
      'worktree_scope_invalid',
      'Created worktree failed post-creation verification.',
    );
  }
}

async function hasNestedGitRepository(root: string): Promise<boolean> {
  let visitedDirs = 0;
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: root, depth: 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > MAX_NESTED_WALK_DEPTH) {
      continue;
    }
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.name === '.git') {
        if (current.depth > 0) {
          return true;
        }
        continue;
      }
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === 'node_modules') {
        continue;
      }
      visitedDirs++;
      if (visitedDirs > MAX_NESTED_WALK_DIRS) {
        return false;
      }
      stack.push({
        dir: path.join(current.dir, entry.name),
        depth: current.depth + 1,
      });
    }
  }
  return false;
}

async function isAbsentPathWithinAllowedRoots(
  targetPath: string,
  allowedRoots: readonly string[],
): Promise<boolean> {
  if (
    !path.isAbsolute(targetPath) ||
    path.normalize(targetPath) !== targetPath ||
    isPrivateQwenStatePath(targetPath)
  ) {
    return false;
  }
  // Reject dangling symlinks (realpath fails with ENOENT, but lstat succeeds).
  if ((await lstatOptional(targetPath)) !== undefined) {
    return false;
  }
  const canonicalRoots = await resolveCanonicalRoots(allowedRoots);
  if (
    canonicalRoots.length === 0 ||
    !isPathWithinRoots(targetPath, canonicalRoots)
  ) {
    return false;
  }
  let ancestor = path.dirname(targetPath);
  for (;;) {
    const info = await lstatOptional(ancestor);
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) {
        return false;
      }
      const real = await realpath(ancestor).catch(() => '');
      return (
        real === ancestor &&
        isPathWithinRoots(real, canonicalRoots) &&
        !isPrivateQwenStatePath(real)
      );
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) {
      return false;
    }
    ancestor = parent;
  }
}

async function evaluatePreflight(
  targetPath: string,
  markerId: string,
  allowedRoots: readonly string[],
  deadline: number,
): Promise<PreflightEvaluation | WorktreeHandlerReply> {
  const access = await evaluateDirectoryAccess(targetPath, allowedRoots);
  if (!access.allowed && access.reason === 'path_not_found') {
    if (!(await isAbsentPathWithinAllowedRoots(targetPath, allowedRoots))) {
      return fail(
        403,
        'local_policy_denied',
        'Workspace path is outside allowed roots or traverses a symlink.',
      );
    }
    return {
      isLinkedWorktree: true,
      canonicalRoot: targetPath,
      branch: null,
      canRemove: true,
      forceOverridable: false,
      blockers: [],
      dirtyCount: 0,
      untrackedCount: 0,
      unpushedCount: 0,
      alreadyRemoved: true,
    };
  }
  if (!access.allowed || access.canonicalPath !== targetPath) {
    return fail(
      403,
      'local_policy_denied',
      'Workspace path is outside allowed roots or is not canonical.',
    );
  }
  const identity = await workspaceIdentity(targetPath).catch(() => null);
  if (!identity || identity.markerId !== markerId) {
    return fail(
      403,
      'local_policy_denied',
      'Workspace directory identity does not match registered marker.',
    );
  }

  const dotGit = await lstatOptional(path.join(targetPath, '.git'));
  if (!dotGit || dotGit.isDirectory()) {
    return {
      isLinkedWorktree: false,
      canonicalRoot: targetPath,
      branch: null,
      canRemove: false,
      forceOverridable: false,
      blockers: [
        {
          code: 'worktree_not_linked',
          overridable: false,
          message:
            'Only linked Git worktrees can be removed; main repositories and non-Git directories cannot be deleted.',
        },
      ],
      dirtyCount: 0,
      untrackedCount: 0,
      unpushedCount: 0,
    };
  }

  let layout: PersonalWorkerGitLayout;
  try {
    layout = await resolvePersonalWorkerGitLayout(
      targetPath,
      allowedRoots,
      deadline,
    );
    await scanPersonalWorkerGitConfig(layout, deadline);
  } catch {
    return {
      isLinkedWorktree: false,
      canonicalRoot: targetPath,
      branch: null,
      canRemove: false,
      forceOverridable: false,
      blockers: [
        {
          code: 'worktree_scope_invalid',
          overridable: false,
          message: 'Linked worktree failed Git layout or config safety checks.',
        },
      ],
      dirtyCount: 0,
      untrackedCount: 0,
      unpushedCount: 0,
    };
  }

  if (layout.kind !== 'linked-worktree') {
    return {
      isLinkedWorktree: false,
      canonicalRoot: targetPath,
      branch: null,
      canRemove: false,
      forceOverridable: false,
      blockers: [
        {
          code: 'worktree_not_linked',
          overridable: false,
          message: 'Only linked Git worktrees can be removed.',
        },
      ],
      dirtyCount: 0,
      untrackedCount: 0,
      unpushedCount: 0,
    };
  }

  const blockers: WorktreeBlocker[] = [];

  // 1. Git busy markers & worktree lock.
  let gitBusy = false;
  for (const marker of GIT_BUSY_MARKERS) {
    if ((await lstatOptional(path.join(layout.gitDir, marker))) !== undefined) {
      gitBusy = true;
      break;
    }
  }
  if (gitBusy) {
    blockers.push({
      code: 'worktree_git_busy',
      overridable: false,
      message:
        'Worktree has an active Git lock, lock file, or in-progress Git operation.',
    });
  }

  // 2. Submodules & unsafe index paths.
  let hasSubmodule = false;
  let hasUnsafeIndex = false;
  try {
    const stageRaw = await runSafeGit(
      [
        `--git-dir=${layout.gitDir}`,
        `--work-tree=${targetPath}`,
        'ls-files',
        '--stage',
        '-z',
      ],
      { cwd: targetPath, deadline, readOnly: true },
    );
    for (const entry of stageRaw.split('\0')) {
      if (!entry) continue;
      if (entry.startsWith('160000 ')) {
        hasSubmodule = true;
      }
      const tabIdx = entry.indexOf('\t');
      if (tabIdx >= 0 && isUnsafeIndexPath(entry.slice(tabIdx + 1))) {
        hasUnsafeIndex = true;
      }
    }
  } catch {
    hasUnsafeIndex = true;
  }
  if (hasUnsafeIndex) {
    blockers.push({
      code: 'worktree_scope_invalid',
      overridable: false,
      message: 'Worktree index could not be safely inspected.',
    });
  }
  if (hasSubmodule) {
    blockers.push({
      code: 'worktree_submodule_unsupported',
      overridable: false,
      message: 'Worktrees containing Git submodules cannot be auto-removed.',
    });
  }

  // 3. Skip-worktree / assume-unchanged flags.
  let hiddenDirtyCount = 0;
  try {
    const flagsRaw = await runSafeGit(
      [
        `--git-dir=${layout.gitDir}`,
        `--work-tree=${targetPath}`,
        'ls-files',
        '-v',
        '-z',
      ],
      { cwd: targetPath, deadline, readOnly: true },
    );
    for (const entry of flagsRaw.split('\0')) {
      if (!entry) continue;
      if (/^[a-zS] /.test(entry)) {
        hiddenDirtyCount++;
      }
    }
  } catch {
    // Covered by status check below.
  }

  // 4. Dirty working tree / untracked files + untracked embedded git repos.
  let dirtyCount = hiddenDirtyCount;
  let untrackedCount = 0;
  let nestedRepo = false;
  try {
    const statusRaw = await runSafeGit(
      [
        `--git-dir=${layout.gitDir}`,
        `--work-tree=${targetPath}`,
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
        '--ignore-submodules=all',
        '-z',
      ],
      { cwd: targetPath, deadline, readOnly: true },
    );
    const tokens = statusRaw.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 3) continue;
      const xy = entry.slice(0, 2);
      const relPath = entry.slice(3);
      if (xy === '??') {
        untrackedCount++;
        if (relPath.endsWith('/')) {
          const nestedDotGit = await lstatOptional(
            path.join(targetPath, relPath, '.git'),
          );
          if (nestedDotGit !== undefined) {
            nestedRepo = true;
          }
        }
      } else {
        dirtyCount++;
        if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
          i++;
        }
      }
    }
  } catch {
    blockers.push({
      code: 'worktree_scope_invalid',
      overridable: false,
      message: 'Failed to inspect worktree working-tree status.',
    });
  }

  if (!nestedRepo && (await hasNestedGitRepository(targetPath))) {
    nestedRepo = true;
  }
  if (nestedRepo) {
    blockers.push({
      code: 'worktree_nested_repository',
      overridable: false,
      message: 'Worktree contains a nested Git repository.',
    });
  }

  if (dirtyCount > 0 || untrackedCount > 0) {
    blockers.push({
      code: 'worktree_dirty',
      overridable: true,
      message: `Worktree has ${dirtyCount} modified and ${untrackedCount} untracked file(s).`,
    });
  }

  // 5. Unpushed / unretained commits.
  const branch = await readCurrentBranch(layout, deadline);
  let unpushedCount = 0;
  const headCommit = (
    await runSafeGit(
      [
        `--git-dir=${layout.gitDir}`,
        'rev-parse',
        '--verify',
        '--quiet',
        'HEAD^{commit}',
      ],
      { cwd: targetPath, deadline, readOnly: true, maxBytes: 4096 },
    ).catch(() => '')
  ).trim();

  if (headCommit) {
    if (branch) {
      const upstream = (
        await runSafeGit(
          [
            `--git-dir=${layout.gitDir}`,
            'rev-parse',
            '--verify',
            '--quiet',
            '--abbrev-ref',
            '@{upstream}',
          ],
          { cwd: targetPath, deadline, readOnly: true, maxBytes: 4096 },
        ).catch(() => '')
      ).trim();

      if (upstream) {
        const countRaw = (
          await runSafeGit(
            [
              `--git-dir=${layout.gitDir}`,
              'rev-list',
              '--count',
              '@{upstream}..HEAD',
            ],
            { cwd: targetPath, deadline, readOnly: true, maxBytes: 4096 },
          ).catch(() => '1')
        ).trim();
        const parsedCount = Number.parseInt(countRaw, 10);
        unpushedCount =
          Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : 1;
      } else {
        const countRaw = (
          await runSafeGit(
            [
              `--git-dir=${layout.gitDir}`,
              'rev-list',
              '--count',
              'HEAD',
              '--not',
              `--exclude=refs/heads/${branch}`,
              '--glob=refs/heads',
              '--remotes',
              '--tags',
            ],
            { cwd: targetPath, deadline, readOnly: true, maxBytes: 4096 },
          ).catch(() => '1')
        ).trim();
        const parsedCount = Number.parseInt(countRaw, 10);
        unpushedCount =
          Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : 1;
      }
      if (unpushedCount > 0) {
        blockers.push({
          code: 'worktree_unpushed_commits',
          overridable: true,
          message: `Branch "${branch}" has ${unpushedCount} unpushed commit(s).`,
        });
      }
    } else {
      const countRaw = (
        await runSafeGit(
          [
            `--git-dir=${layout.gitDir}`,
            'rev-list',
            '--count',
            'HEAD',
            '--not',
            '--branches',
            '--remotes',
            '--tags',
          ],
          { cwd: targetPath, deadline, readOnly: true, maxBytes: 4096 },
        ).catch(() => '1')
      ).trim();
      const parsedCount = Number.parseInt(countRaw, 10);
      unpushedCount =
        Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : 1;
      if (unpushedCount > 0) {
        blockers.push({
          code: 'worktree_unretained_commit',
          overridable: true,
          message: `Detached HEAD has ${unpushedCount} unreferenced commit(s).`,
        });
      }
    }
  }

  // Post-verify layout identity to guard against TOCTOU swaps.
  try {
    const after = await resolvePersonalWorkerGitLayout(
      targetPath,
      allowedRoots,
      deadline,
    );
    if (after.identity !== layout.identity) {
      blockers.push({
        code: 'worktree_scope_invalid',
        overridable: false,
        message: 'Worktree layout changed during preflight inspection.',
      });
    }
  } catch {
    blockers.push({
      code: 'worktree_scope_invalid',
      overridable: false,
      message: 'Worktree layout changed during preflight inspection.',
    });
  }

  const hasNonOverridable = blockers.some((b) => !b.overridable);
  return {
    isLinkedWorktree: true,
    canonicalRoot: targetPath,
    branch,
    canRemove: blockers.length === 0,
    forceOverridable: !hasNonOverridable && blockers.length > 0,
    blockers,
    dirtyCount,
    untrackedCount,
    unpushedCount,
    layout,
  };
}

function isErrorReply(
  value: PreflightEvaluation | WorktreeHandlerReply,
): value is WorktreeHandlerReply {
  return 'status' in value;
}

async function handlePreflightRemove(
  parsed: ParsedWorktreeRequest,
  allowedRoots: readonly string[],
  deadline: number,
): Promise<WorktreeHandlerReply> {
  const result = await evaluatePreflight(
    parsed.targetPath,
    parsed.markerId,
    allowedRoots,
    deadline,
  );
  if (isErrorReply(result)) {
    return result;
  }
  return {
    status: 200,
    body: {
      isLinkedWorktree: result.isLinkedWorktree,
      canonicalRoot: result.canonicalRoot,
      branch: result.branch,
      canRemove: result.canRemove,
      forceOverridable: result.forceOverridable,
      blockers: result.blockers,
      dirtyCount: result.dirtyCount,
      untrackedCount: result.untrackedCount,
      unpushedCount: result.unpushedCount,
      ...(result.alreadyRemoved ? { alreadyRemoved: true } : {}),
    },
  };
}

async function pruneAbsentWorktree(
  sourceMainRepoRoot: string | undefined,
  allowedRoots: readonly string[],
  deadline: number,
): Promise<void> {
  if (!sourceMainRepoRoot) {
    return;
  }
  const access = await evaluateDirectoryAccess(
    sourceMainRepoRoot,
    allowedRoots,
  );
  if (!access.allowed || access.canonicalPath !== sourceMainRepoRoot) {
    return;
  }
  try {
    const layout = await resolvePersonalWorkerGitLayout(
      sourceMainRepoRoot,
      allowedRoots,
      deadline,
    );
    await scanPersonalWorkerGitConfig(layout, deadline);
    await runSafeGit([`--git-dir=${layout.commonDir}`, 'worktree', 'prune'], {
      cwd: layout.mainRepoRoot,
      deadline,
      maxBytes: 64 * 1024,
    });
  } catch {
    // Best-effort prune for already-absent worktree directories.
  }
}

async function handleRemove(
  parsed: ParsedWorktreeRequest,
  allowedRoots: readonly string[],
  deadline: number,
): Promise<WorktreeHandlerReply> {
  const preflight = await evaluatePreflight(
    parsed.targetPath,
    parsed.markerId,
    allowedRoots,
    deadline,
  );
  if (isErrorReply(preflight)) {
    return preflight;
  }

  if (preflight.alreadyRemoved) {
    await pruneAbsentWorktree(
      parsed.sourceMainRepoRoot,
      allowedRoots,
      deadline,
    );
    return {
      status: 200,
      body: {
        ok: true,
        worktreeRemoved: true,
        branchDeleted: false,
        alreadyRemoved: true,
      },
    };
  }

  const nonOverridable = preflight.blockers.find((b) => !b.overridable);
  if (!preflight.isLinkedWorktree || nonOverridable || !preflight.layout) {
    const blocker = nonOverridable ?? {
      code: 'worktree_not_linked',
      overridable: false,
      message: 'Workspace is not a removable linked Git worktree.',
    };
    return fail(409, blocker.code, blocker.message, {
      blockers: preflight.blockers,
      dirtyCount: preflight.dirtyCount,
      untrackedCount: preflight.untrackedCount,
      unpushedCount: preflight.unpushedCount,
    });
  }

  const force = parsed.force === true;
  if (preflight.blockers.length > 0 && !force) {
    const first = preflight.blockers[0]!;
    return fail(409, first.code, first.message, {
      blockers: preflight.blockers,
      dirtyCount: preflight.dirtyCount,
      untrackedCount: preflight.untrackedCount,
      unpushedCount: preflight.unpushedCount,
    });
  }

  const { layout } = preflight;
  if (activeRepoMutations.has(layout.commonDir)) {
    return fail(
      429,
      'worktree_busy',
      'Another worktree operation is already in progress for this repository.',
    );
  }
  activeRepoMutations.add(layout.commonDir);
  try {
    const removeArgs = [
      `--git-dir=${layout.commonDir}`,
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      '--',
      parsed.targetPath,
    ];
    try {
      await runSafeGit(removeArgs, {
        cwd: layout.mainRepoRoot,
        deadline,
        maxBytes: 256 * 1024,
      });
    } catch {
      return fail(
        409,
        'worktree_remove_failed',
        'Git failed to remove the linked worktree.',
      );
    }

    if ((await lstatOptional(parsed.targetPath)) !== undefined) {
      return fail(
        409,
        'worktree_remove_failed',
        'Worktree directory still exists after git worktree remove.',
      );
    }

    // Best-effort tidy of empty managed container directory without recursive delete.
    const parentContainer = path.dirname(parsed.targetPath);
    if (
      path.basename(path.dirname(parentContainer)) === WORKTREE_CONTAINER_DIR
    ) {
      await rmdir(parentContainer).catch(() => {});
    }

    // D2: Keep local branch by default; deleteBranch:true uses -d; explicit forceDeleteBranch:true uses -D.
    let branchDeleted = false;
    let branchDeleteReason: string | undefined;
    if (
      parsed.deleteBranch === true &&
      preflight.branch &&
      isValidBranchSyntax(preflight.branch)
    ) {
      const deleteFlag = parsed.forceDeleteBranch === true ? '-D' : '-d';
      try {
        await runSafeGit(
          [
            `--git-dir=${layout.commonDir}`,
            'branch',
            deleteFlag,
            '--',
            preflight.branch,
          ],
          {
            cwd: layout.mainRepoRoot,
            deadline,
            maxBytes: 64 * 1024,
          },
        );
        branchDeleted = true;
      } catch {
        branchDeleted = false;
        branchDeleteReason =
          deleteFlag === '-d' ? 'branch_not_merged' : 'branch_delete_failed';
      }
    }

    return {
      status: 200,
      body: {
        ok: true,
        worktreeRemoved: true,
        branchDeleted,
        ...(branchDeleteReason ? { branchDeleteReason } : {}),
      },
    };
  } finally {
    activeRepoMutations.delete(layout.commonDir);
  }
}

export async function handleWorkspaceWorktree(
  req: RelayedWorkerRequest,
  allowedRoots: readonly string[],
): Promise<WorktreeHandlerReply> {
  if (activeOps >= MAX_CONCURRENT_OPS) {
    return fail(
      429,
      'worktree_busy',
      'Personal worker is busy with another worktree operation; retry shortly.',
    );
  }
  const parsed = parseRequest(req);
  if (!parsed) {
    return fail(
      400,
      'invalid_request',
      'Invalid workspace worktree request payload.',
    );
  }
  const deadline = Math.min(
    Date.now() + WORKTREE_OP_TIMEOUT_MS,
    typeof req.expiresAt === 'number' && Number.isFinite(req.expiresAt)
      ? req.expiresAt
      : Date.now() + WORKTREE_OP_TIMEOUT_MS,
  );
  if (deadline <= Date.now()) {
    return fail(408, 'worktree_timeout', 'Worktree request already expired.');
  }

  activeOps++;
  try {
    switch (parsed.operation) {
      case 'inspect':
        return await handleInspect(parsed, allowedRoots, deadline);
      case 'create':
        return await handleCreate(parsed, allowedRoots, deadline);
      case 'preflightRemove':
        return await handlePreflightRemove(parsed, allowedRoots, deadline);
      case 'remove':
        return await handleRemove(parsed, allowedRoots, deadline);
      default:
        return fail(
          400,
          'invalid_operation',
          'Unsupported worktree operation.',
        );
    }
  } finally {
    activeOps--;
  }
}
