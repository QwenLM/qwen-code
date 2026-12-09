/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import path from 'node:path';
import { pathHasRedirectorHop } from './paths.js';
import {
  DEFAULT_WORKTREE_ROOT_SEGMENTS,
  parseWorktreeRoot,
} from './worktree-root.js';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildWorktreeDirRegex(segments: readonly string[]): RegExp {
  const joined = segments.map(escapeRegex).join('[\\\\/]');
  return new RegExp(`^(.*)[\\\\/]${joined}[\\\\/][^\\\\/]+$`);
}

const WORKTREE_DIR_RE = buildWorktreeDirRegex(DEFAULT_WORKTREE_ROOT_SEGMENTS);

function normalizeForComparison(value: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? value.toLowerCase()
    : value;
}

function isLinkedWorktreeOfBase(
  candidateWorktreeDir: string,
  candidateBaseDir: string,
  localOnly: boolean,
): boolean {
  const worktreeGit = path.join(candidateWorktreeDir, '.git');
  const baseGitDir = path.join(candidateBaseDir, '.git');
  if (
    localOnly &&
    (pathHasRedirectorHop(worktreeGit, true) ||
      pathHasRedirectorHop(baseGitDir, true))
  ) {
    return false;
  }

  try {
    // A linked git worktree stores a `.git` file whose gitdir points at
    // `<base>/.git/worktrees/<name>`. Submodules also have `.git` files but
    // their gitdir points at `.git/modules/…`, so verify the target actually
    // lives under the base's worktrees/ layout to avoid widening the bound
    // root for submodules or unrelated repositories.
    const gitFileStat = fs.lstatSync(worktreeGit);
    if (!gitFileStat.isFile()) {
      return false;
    }
    if (!fs.existsSync(baseGitDir)) {
      return false;
    }
    const gitFileContent = fs.readFileSync(worktreeGit, 'utf8').trim();
    const gitdirMatch = gitFileContent.match(/^gitdir:\s*(.+)$/);
    if (!gitdirMatch?.[1]) return false;
    const resolvedGitdir = path.resolve(candidateWorktreeDir, gitdirMatch[1]);
    const worktreesDir = path.join(baseGitDir, 'worktrees');
    return (
      resolvedGitdir.startsWith(worktreesDir + path.sep) ||
      resolvedGitdir.startsWith(worktreesDir + '/')
    );
  } catch {
    return false;
  }
}

function finalizeBaseMatch(resolved: string, base: string): string {
  if (!base) {
    return path.parse(resolved).root;
  }
  // `C:\.qwen\worktrees\x` captures `C:`, which is drive-relative, not `C:\`.
  if (/^[A-Za-z]:$/.test(base)) {
    return `${base}${path.sep}`;
  }
  return base;
}

/**
 * Session cwd may be a worktree (`<root>/<worktree.root>/<slug>`, default
 * `<root>/.qwen/worktrees/<slug>`). Artifact consumers (`GET /file`,
 * SessionArtifactStore) always resolve workspacePath against the bound
 * workspace root, so producers must strip that suffix.
 *
 * Custom worktree roots are only stripped when the matched base is proved to be
 * the session's repository root (either matching explicit `repoRoot`, or
 * verified on disk as a linked worktree `.git` file under a parent repository),
 * so a normal repository living under `<parent>/<worktree.root>/<repo>` never
 * widens its workspace root to `<parent>`.
 *
 * Both sides of a comparison should use the same path namespace: either both
 * realpath'd or both unresolved. Mixing them on macOS (`/var` vs `/private/var`)
 * makes a valid file look like it escaped the workspace.
 */
export function resolveBoundWorkspaceRoot(
  targetDir: string,
  worktreeRoot?: string,
  repoRoot?: string,
  localOnly = false,
): string {
  const resolved = path.resolve(targetDir);
  // Rank both the dedicated default `.qwen/worktrees/<slug>` suffix and any
  // verified custom `worktree.root/<slug>` suffix by longest stripped root
  // (most segments). This preserves legacy `.qwen/worktrees/<slug>` under
  // `worktree.root: "worktrees"` (2 > 1 -> `<repo>`) while also stripping
  // nested custom `sub/.qwen/worktrees/<slug>` to `<repo>` (3 > 2).
  let best: { base: string; segmentCount: number } | null = null;
  const defaultMatch = resolved.match(WORKTREE_DIR_RE);
  if (defaultMatch) {
    best = {
      base: finalizeBaseMatch(resolved, defaultMatch[1] ?? ''),
      segmentCount: DEFAULT_WORKTREE_ROOT_SEGMENTS.length,
    };
  }
  if (worktreeRoot !== undefined) {
    try {
      const parsed = parseWorktreeRoot(worktreeRoot);
      if (!parsed.isDefault) {
        const customMatch = resolved.match(
          buildWorktreeDirRegex(parsed.segments),
        );
        if (customMatch) {
          const base = finalizeBaseMatch(resolved, customMatch[1] ?? '');
          const verified =
            repoRoot !== undefined
              ? normalizeForComparison(path.resolve(base)) ===
                normalizeForComparison(path.resolve(repoRoot))
              : isLinkedWorktreeOfBase(resolved, base, localOnly);
          if (
            verified &&
            (!best || parsed.segments.length > best.segmentCount)
          ) {
            best = { base, segmentCount: parsed.segments.length };
          }
        }
      }
    } catch {
      // Invalid worktree.root — do not strip a custom prefix.
    }
  }
  return best ? best.base : resolved;
}

/**
 * Convert an absolute file path into the root-relative posix workspacePath
 * that the daemon store and `GET /file` understand. Returns null when the
 * file is outside the bound workspace root (including the root itself).
 *
 * This helper does not apply write_file's extension whitelist. Callers that
 * only auto-record selected kinds must filter first.
 */
export function toCanonicalWorkspaceArtifactPath(
  absoluteFilePath: string,
  targetDir: string,
  worktreeRoot?: string,
  repoRoot?: string,
  localOnly = false,
): string | null {
  const baseDir = resolveBoundWorkspaceRoot(
    targetDir,
    worktreeRoot,
    repoRoot,
    localOnly,
  );
  const relativePath = path.relative(baseDir, path.resolve(absoluteFilePath));
  if (
    !relativePath ||
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    return null;
  }
  return relativePath.split(path.sep).join('/');
}
