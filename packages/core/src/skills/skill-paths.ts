/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { QWEN_DIR, Storage } from '../config/storage.js';
import {
  DEFAULT_WORKTREE_ROOT,
  extractWorktreeFromPath,
} from '../utils/worktree-root.js';

export const PROJECT_SKILLS_RELATIVE_DIR = path.join('.qwen', 'skills');
export const ARCHIVED_SKILLS_RELATIVE_DIR = path.join(
  '.qwen',
  'archived-skills',
);
export const SKILL_FILE_NAME = 'SKILL.md';

export interface SkillProjectRootConfig {
  getProjectRoot(): string;
  getTargetDir?: () => string;
  getWorktreeRoot?: () => string | undefined;
  storage?: {
    getProjectRoot?: () => string;
  };
}

function foldsPathCase(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function normalizePathForComparison(value: string): string {
  const resolved = path.resolve(value);
  return foldsPathCase() ? resolved.toLowerCase() : resolved;
}

function isStrictlyWithinDir(candidate: string, root: string): boolean {
  const rel = path.relative(
    normalizePathForComparison(root),
    normalizePathForComparison(candidate),
  );
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function extractWorktreeRootIfInside(
  candidate: string,
  anchor: string,
  configuredWorktreeRoot?: string,
): string | null {
  if (configuredWorktreeRoot) {
    try {
      const configuredMatch = extractWorktreeFromPath(
        candidate,
        configuredWorktreeRoot,
        anchor,
      );
      if (configuredMatch) {
        return configuredMatch.worktreePath;
      }
    } catch {
      // Ignore invalid worktree.root values in defensive/test configs.
    }
  }
  const defaultMatch = extractWorktreeFromPath(
    candidate,
    DEFAULT_WORKTREE_ROOT,
    anchor,
  );
  if (defaultMatch) {
    return defaultMatch.worktreePath;
  }
  return null;
}

/**
 * Resolves the canonical project root for project-level skills across both
 * discovery (`SkillManager`) and write/maintenance paths (auto-skill review,
 * pending staging, usage tracking, curator, and `/learn`).
 *
 * When a session runs inside a workspace subdirectory (`targetDir` strictly
 * inside `storage.getProjectRoot()`), anchors project skills to the workspace
 * storage root — or, when inside a git worktree checkout under the default or
 * configured worktree root, to that worktree's root so branch-local skills
 * remain isolated from the main checkout even from nested worktree
 * subdirectories. Falls back to `config.getProjectRoot()` when:
 * - `storage` has no distinct workspace root (or matches `targetDir`),
 * - `storageRoot` is the user's home directory or global `.qwen` parent (whose
 *   skills belong to user scope rather than hiding the working directory's
 *   project skills), or
 * - `sessionRoot` is outside `storageRoot`.
 */
export function resolveSkillProjectRoot(
  config: SkillProjectRootConfig,
): string {
  const sessionRoot = config.getProjectRoot();
  const storageRoot = config.storage?.getProjectRoot?.();
  if (!sessionRoot || !storageRoot) {
    return sessionRoot;
  }
  const targetDir = config.getTargetDir?.() ?? sessionRoot;
  const normalizedStorage = normalizePathForComparison(storageRoot);
  const normalizedTarget = normalizePathForComparison(targetDir);
  const normalizedSession = normalizePathForComparison(sessionRoot);
  if (
    normalizedStorage === normalizedTarget ||
    normalizedStorage === normalizedSession
  ) {
    return sessionRoot;
  }
  const homeDir = os.homedir();
  if (
    (homeDir && normalizedStorage === normalizePathForComparison(homeDir)) ||
    normalizePathForComparison(path.join(storageRoot, QWEN_DIR)) ===
      normalizePathForComparison(Storage.getGlobalQwenDir())
  ) {
    return sessionRoot;
  }
  if (!isStrictlyWithinDir(sessionRoot, storageRoot)) {
    return sessionRoot;
  }
  const worktreePath = extractWorktreeRootIfInside(
    sessionRoot,
    storageRoot,
    config.getWorktreeRoot?.(),
  );
  if (worktreePath) {
    return worktreePath;
  }
  return storageRoot;
}

export function isConfigProjectSkillPath(
  filePath: string,
  config: SkillProjectRootConfig,
): boolean {
  const sessionRoot = config.getProjectRoot();
  const resolved = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(sessionRoot, filePath);
  return isProjectSkillPath(resolved, resolveSkillProjectRoot(config));
}

export function getProjectSkillsRoot(projectRoot: string): string {
  return path.join(projectRoot, PROJECT_SKILLS_RELATIVE_DIR);
}

export function getArchivedSkillsRoot(projectRoot: string): string {
  return path.join(projectRoot, ARCHIVED_SKILLS_RELATIVE_DIR);
}

export const PENDING_SKILLS_RELATIVE_DIR = path.join('.qwen', 'pending-skills');

/**
 * Staging root for auto-skills awaiting user confirmation. Deliberately a
 * SIBLING of `.qwen/skills/` so `loadSkillsFromDir` never discovers
 * unconfirmed skills (it scans the skills root only).
 */
export function getPendingSkillsRoot(projectRoot: string): string {
  return path.join(projectRoot, PENDING_SKILLS_RELATIVE_DIR);
}

export function isProjectSkillPath(
  filePath: string,
  projectRoot: string,
): boolean {
  const skillsRoot = path.resolve(getProjectSkillsRoot(projectRoot));
  const resolved = path.resolve(projectRoot, filePath);
  return resolved === skillsRoot || resolved.startsWith(skillsRoot + path.sep);
}

export function assertProjectSkillPath(
  targetPath: string,
  projectRoot: string,
): void {
  if (!isProjectSkillPath(targetPath, projectRoot)) {
    throw new Error(
      `Skills writes are restricted to ${getProjectSkillsRoot(projectRoot)}. ` +
        'Use the Skills UI to manage user or bundled skills.',
    );
  }
}

/**
 * Async variant that also rejects symlink traversal.
 *
 * `path.resolve()` is a purely lexical operation and does not dereference
 * symlinks. If any component of `targetPath` (or its parent chain) is a
 * symlink pointing outside the skills directory, the lexical check passes
 * but `fs.writeFile/readFile/rm` will follow the link and mutate the real
 * target. This function resolves the nearest existing ancestor to its real
 * filesystem path and verifies it still sits under the real skills root.
 */
export async function assertRealProjectSkillPath(
  targetPath: string,
  projectRoot: string,
): Promise<void> {
  // First do the cheap lexical check.
  assertProjectSkillPath(targetPath, projectRoot);

  const skillsRoot = getProjectSkillsRoot(projectRoot);

  // Resolve the real path of the skills root (it may itself be a symlink).
  let realSkillsRoot: string;
  try {
    realSkillsRoot = await fs.realpath(skillsRoot);
  } catch {
    // Skills root does not exist yet — nothing to traverse.
    return;
  }

  // Walk up from targetPath to find the nearest existing ancestor, then
  // resolve it to its real path and verify containment.
  let check = targetPath;
  for (;;) {
    try {
      const real = await fs.realpath(check);
      // Found an existing node — verify it is inside the real skills root.
      if (
        real !== realSkillsRoot &&
        !real.startsWith(realSkillsRoot + path.sep)
      ) {
        throw new Error(
          `Skills write blocked: symlink traversal detected — resolved path "${real}" ` +
            `is outside the project skills directory "${realSkillsRoot}".`,
        );
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Before treating a missing path as safe, check whether the path
        // itself exists as a dangling symlink (lstat succeeds but realpath
        // fails with ENOENT because the link target is missing). A dangling
        // symlink could be used to pre-aim a write at an arbitrary location.
        try {
          const lstatResult = await fs.lstat(check);
          if (lstatResult.isSymbolicLink()) {
            throw new Error(
              `Skills write blocked: dangling symlink detected at "${check}".`,
            );
          }
        } catch (lstatErr) {
          // lstat itself threw — re-throw only if it's not ENOENT (path truly
          // doesn't exist at all, which is safe to walk up from).
          if ((lstatErr as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw lstatErr;
          }
        }
        const parent = path.dirname(check);
        if (parent === check) {
          // Reached filesystem root without finding an existing node.
          return;
        }
        check = parent;
        continue;
      }
      throw err;
    }
  }
}

export function sanitizeSkillName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
}
