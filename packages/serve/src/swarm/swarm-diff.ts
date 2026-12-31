/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runWorktreeStatusNoExec } from '@qwen-code/qwen-code-core/services/git-worktree-safe-git.js';
import type { SwarmWorkspaceMode } from './types.js';

export const DEFAULT_INSPECT_DIFF_MAX_CHARS = 6_000;

export interface InspectWorkerDiffOptions {
  readonly workspaceCwd: string;
  readonly targetBranch: string;
  readonly baseRef?: string;
  readonly paths?: readonly string[];
  readonly maxChars?: number;
}

export interface InspectWorkerDiffResult {
  readonly targetBranch: string;
  readonly baseRef: string;
  readonly stat: string;
  readonly diff: string;
  readonly truncated: boolean;
  readonly paths?: string[];
}

export interface ApplyWorkerPatchOptions {
  readonly callerWorktreePath: string;
  readonly targetBranch: string;
  readonly paths: readonly string[];
  readonly workspaceMode?: SwarmWorkspaceMode;
  readonly mainWorkspaceCwd?: string;
}

export interface ApplyWorkerPatchResult {
  readonly targetBranch: string;
  readonly appliedPaths: string[];
}

const INVALID_BRANCH_PATTERN = /[\0\s~^:?*[\\]|\.\.|@\{|\/\.|\/\/|\.lock$/;

export function validateDiffBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    INVALID_BRANCH_PATTERN.test(trimmed)
  ) {
    throw new Error(`Invalid target branch name "${branch}".`);
  }
  return trimmed;
}

export function validateSafeRepoRelativePath(
  rawPath: string,
  repoRoot?: string,
): string {
  if (typeof rawPath !== 'string') {
    throw new Error('Diff path must be a non-empty relative string.');
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Diff path must be a non-empty relative string.');
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new Error(
      `Invalid diff path "${rawPath}": control characters are not allowed.`,
    );
  }
  if (trimmed.startsWith(':')) {
    throw new Error(
      `Invalid diff path "${rawPath}": Git pathspec magic is not allowed.`,
    );
  }
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) {
    throw new Error(
      `Invalid diff path "${rawPath}": directory paths ending with a slash are not allowed; specify individual file paths.`,
    );
  }
  if (/[*?[]/.test(trimmed)) {
    throw new Error(
      `Invalid diff path "${rawPath}": wildcard/glob characters are not allowed; specify literal file paths.`,
    );
  }
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(
      `Invalid diff path "${rawPath}": absolute paths are not allowed.`,
    );
  }

  const rawSegments = trimmed.split(/[/\\]/);
  for (const segment of rawSegments) {
    if (segment === '..') {
      throw new Error(
        `Invalid diff path "${rawPath}": parent directory traversal ("..") is not allowed.`,
      );
    }
  }

  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.endsWith('/')
  ) {
    throw new Error(
      `Invalid diff path "${rawPath}": must resolve to a relative path inside the repository.`,
    );
  }

  const normalizedSegments = normalized.split('/');
  if (normalizedSegments[0]?.toLowerCase() === '.git') {
    throw new Error(
      `Invalid diff path "${rawPath}": .git metadata paths are not allowed.`,
    );
  }

  if (repoRoot) {
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedPath = path.resolve(resolvedRoot, normalized);
    if (
      resolvedPath !== resolvedRoot &&
      !resolvedPath.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      throw new Error(
        `Invalid diff path "${rawPath}": path escapes workspace root.`,
      );
    }
  }

  return normalized;
}

function normalizeValidatedPaths(
  paths: readonly string[] | undefined,
  repoRoot?: string,
): string[] {
  if (!paths || paths.length === 0) return [];
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const entry of paths) {
    const normalized = validateSafeRepoRelativePath(entry, repoRoot);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      validated.push(normalized);
    }
  }
  return validated;
}

function truncateText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated at ${maxChars} chars]`,
    truncated: true,
  };
}

async function assertBranchExists(
  cwd: string,
  targetBranch: string,
): Promise<string> {
  const fullRef = `refs/heads/${targetBranch}`;
  try {
    await runWorktreeStatusNoExec(cwd, [
      'rev-parse',
      '--verify',
      '--quiet',
      fullRef,
    ]);
  } catch {
    throw new Error(`Target worker branch "${targetBranch}" does not exist.`);
  }
  return fullRef;
}

async function assertIsolatedBranchWorktree(
  callerWorktreePath: string,
  workspaceMode?: SwarmWorkspaceMode,
  mainWorkspaceCwd?: string,
): Promise<void> {
  if (workspaceMode === 'inherit') {
    throw new Error(
      'apply_worker_patch is only allowed inside an isolated branch worktree.',
    );
  }

  const realCaller = await fs.realpath(callerWorktreePath);
  if (mainWorkspaceCwd) {
    const realMain = await fs.realpath(mainWorkspaceCwd);
    if (realCaller === realMain) {
      throw new Error(
        'apply_worker_patch cannot modify the shared main workspace; caller must run in an isolated branch worktree.',
      );
    }
  }

  const { stdout } = await runWorktreeStatusNoExec(callerWorktreePath, [
    'rev-parse',
    '--git-dir',
    '--git-common-dir',
  ]);
  const [rawGitDir, rawCommonDir] = stdout.trim().split(/\r?\n/);
  if (!rawGitDir || !rawCommonDir) {
    throw new Error(
      `Cannot verify isolated Git worktree at "${callerWorktreePath}".`,
    );
  }
  const gitDir = await fs.realpath(path.resolve(callerWorktreePath, rawGitDir));
  const commonDir = await fs.realpath(
    path.resolve(callerWorktreePath, rawCommonDir),
  );
  if (gitDir === commonDir) {
    throw new Error(
      'apply_worker_patch is only allowed inside an isolated branch worktree (not the primary checkout).',
    );
  }
}

function parsePorcelainZDirtyPaths(stdout: string): string[] {
  if (!stdout) return [];
  const tokens = stdout.split('\0');
  const dirty: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) dirty.push(filePath);
    // Rename/copy porcelain v1 -z records carry a second NUL-terminated path.
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
    }
  }
  return dirty;
}

async function assertNoLocalSymlinkComponents(
  worktreeRoot: string,
  relativePath: string,
): Promise<void> {
  const segments = relativePath.split('/');
  let current = worktreeRoot;
  let relSoFar = '';
  for (const segment of segments) {
    current = path.join(current, segment);
    relSoFar = relSoFar ? `${relSoFar}/${segment}` : segment;
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to apply patch through symlink "${relSoFar}" in caller worktree.`,
      );
    }
  }
}

/**
 * Inspect `git diff --stat HEAD...<targetBranch>` and optional scoped file
 * diffs using repository-safe Git execution (`NO_EXEC_CONFIG`, `--no-ext-diff`,
 * `--no-textconv`).
 */
export async function inspectWorkerDiff(
  opts: InspectWorkerDiffOptions,
): Promise<InspectWorkerDiffResult> {
  const targetBranch = validateDiffBranchName(opts.targetBranch);
  const baseRef = opts.baseRef ? validateDiffBranchName(opts.baseRef) : 'HEAD';
  const maxChars =
    opts.maxChars !== undefined &&
    Number.isFinite(opts.maxChars) &&
    opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : DEFAULT_INSPECT_DIFF_MAX_CHARS;

  const validatedPaths = normalizeValidatedPaths(opts.paths, opts.workspaceCwd);
  const fullRef = await assertBranchExists(opts.workspaceCwd, targetBranch);
  const range = `${baseRef}...${fullRef}`;
  const pathArgs = validatedPaths.length > 0 ? ['--', ...validatedPaths] : [];

  const statResult = await runWorktreeStatusNoExec(opts.workspaceCwd, [
    '--literal-pathspecs',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--stat',
    range,
    ...pathArgs,
  ]);
  const statCapped = truncateText(statResult.stdout.trimEnd(), maxChars);

  if (validatedPaths.length === 0) {
    return {
      targetBranch,
      baseRef,
      stat: statCapped.text,
      diff: '',
      truncated: statCapped.truncated,
    };
  }

  const diffResult = await runWorktreeStatusNoExec(opts.workspaceCwd, [
    '--literal-pathspecs',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    range,
    ...pathArgs,
  ]);
  const diffCapped = truncateText(diffResult.stdout.trimEnd(), maxChars);

  return {
    targetBranch,
    baseRef,
    stat: statCapped.text,
    diff: diffCapped.text,
    truncated: statCapped.truncated || diffCapped.truncated,
    paths: validatedPaths,
  };
}

/**
 * Safely copy selected file paths from a peer's worker branch into the caller's
 * isolated branch worktree. Rejects the entire batch if any requested path has
 * uncommitted local modifications, staged changes, or untracked/ignored files
 * in `callerWorktreePath`.
 */
export async function applyWorkerPatch(
  opts: ApplyWorkerPatchOptions,
): Promise<ApplyWorkerPatchResult> {
  const targetBranch = validateDiffBranchName(opts.targetBranch);
  const validatedPaths = normalizeValidatedPaths(
    opts.paths,
    opts.callerWorktreePath,
  );
  if (validatedPaths.length === 0) {
    throw new Error('`paths` must include at least one relative file path.');
  }

  await assertIsolatedBranchWorktree(
    opts.callerWorktreePath,
    opts.workspaceMode,
    opts.mainWorkspaceCwd,
  );

  const fullRef = await assertBranchExists(
    opts.callerWorktreePath,
    targetBranch,
  );

  for (const filePath of validatedPaths) {
    await assertNoLocalSymlinkComponents(opts.callerWorktreePath, filePath);
    let stdout: string;
    try {
      ({ stdout } = await runWorktreeStatusNoExec(opts.callerWorktreePath, [
        '--literal-pathspecs',
        'ls-tree',
        '-z',
        fullRef,
        '--',
        filePath,
      ]));
    } catch {
      throw new Error(
        `Path "${filePath}" does not exist on branch "${targetBranch}".`,
      );
    }
    const entries = stdout.split('\0').filter((line) => line.length > 0);
    if (entries.length === 0) {
      throw new Error(
        `Path "${filePath}" does not exist on branch "${targetBranch}".`,
      );
    }
    if (entries.length !== 1) {
      throw new Error(
        `Path "${filePath}" on branch "${targetBranch}" matched ${entries.length} entries; only single regular files are allowed.`,
      );
    }
    const entry = entries[0]!;
    const tabIdx = entry.indexOf('\t');
    const header = tabIdx >= 0 ? entry.slice(0, tabIdx) : '';
    const entryPath = tabIdx >= 0 ? entry.slice(tabIdx + 1) : '';
    if (entryPath !== filePath) {
      throw new Error(
        `Path "${filePath}" on branch "${targetBranch}" did not match an exact file path (got "${entryPath}").`,
      );
    }
    const [mode, objType] = header.split(' ');
    if (objType !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      throw new Error(
        `Path "${filePath}" on branch "${targetBranch}" is not a regular file (mode=${mode ?? 'unknown'}, type=${objType ?? 'unknown'}).`,
      );
    }
  }

  const statusResult = await runWorktreeStatusNoExec(opts.callerWorktreePath, [
    '--literal-pathspecs',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignored=matching',
    '--',
    ...validatedPaths,
  ]);
  const dirtyPaths = parsePorcelainZDirtyPaths(statusResult.stdout);
  if (dirtyPaths.length > 0) {
    throw new Error(
      `Refusing to apply patch: uncommitted local modifications exist in caller worktree for: ${dirtyPaths.join(', ')}`,
    );
  }

  await runWorktreeStatusNoExec(opts.callerWorktreePath, [
    '--literal-pathspecs',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.alternateRefsCommand=',
    'checkout',
    fullRef,
    '--',
    ...validatedPaths,
  ]);

  return {
    targetBranch,
    appliedPaths: validatedPaths,
  };
}
