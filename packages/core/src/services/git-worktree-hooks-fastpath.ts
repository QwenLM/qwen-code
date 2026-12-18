/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isNodeError } from '../utils/errors.js';

/**
 * Reserved directory-name prefix for daemon standby worktrees. Because
 * `validateUserWorktreeSlug` rejects every name starting with `.`, this prefix
 * is strictly disjoint from user-chosen and agent worktree slugs.
 */
export const STANDBY_WORKTREE_PREFIX = '.standby-';

/** Returns true when a directory entry name is a reserved standby worktree. */
export function isStandbyWorktreeName(name: string): boolean {
  return name.startsWith(STANDBY_WORKTREE_PREFIX);
}

/**
 * Parses `core.hooksPath` from raw git config file content when safe to do so
 * without invoking `git config`.
 *
 * Returns:
 * - `{ kind: 'found', value: string }` when a non-empty `core.hooksPath` is
 *   unambiguously configured in `[core]` with no include/worktreeConfig directives.
 * - `{ kind: 'unset' }` when the file has no `[core]` `hooksPath` and no
 *   include/worktreeConfig directives.
 * - `{ kind: 'fallback' }` when includes, `extensions.worktreeConfig`, line
 *   continuations, or complex escaping are present and callers must defer to
 *   `git config`.
 */
export function parseGitConfigHooksPath(
  content: string,
): { kind: 'found'; value: string } | { kind: 'unset' } | { kind: 'fallback' } {
  let inCoreSection = false;
  let inExtensionsSection = false;
  let foundValue: string | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    let trailingBackslashes = 0;
    for (let i = rawLine.length - 1; i >= 0 && rawLine[i] === '\\'; i -= 1) {
      trailingBackslashes += 1;
    }
    if (trailingBackslashes % 2 === 1) {
      return { kind: 'fallback' };
    }
    const trimmed = rawLine.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith('#') ||
      trimmed.startsWith(';')
    ) {
      continue;
    }

    if (trimmed.startsWith('[')) {
      const headerMatch =
        /^\[\s*([a-zA-Z0-9-]+)(?:\s+"([^"]*)")?\s*\]\s*(?:[#;].*)?$/.exec(
          trimmed,
        );
      if (!headerMatch) {
        return { kind: 'fallback' };
      }
      const section = headerMatch[1].toLowerCase();
      const subsection = headerMatch[2];
      if (section === 'include' || section === 'includeif') {
        return { kind: 'fallback' };
      }
      inCoreSection = section === 'core' && subsection === undefined;
      inExtensionsSection =
        section === 'extensions' && subsection === undefined;
      continue;
    }

    if (!inCoreSection && !inExtensionsSection) {
      continue;
    }

    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) {
      const bareKey = trimmed.split(/[#;]/)[0]!.trim().toLowerCase();
      if (
        (inExtensionsSection && bareKey === 'worktreeconfig') ||
        (inCoreSection && bareKey === 'hookspath')
      ) {
        return { kind: 'fallback' };
      }
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
    if (inExtensionsSection) {
      if (key === 'worktreeconfig') {
        return { kind: 'fallback' };
      }
      continue;
    }
    if (key !== 'hookspath') {
      continue;
    }

    const rawValue = trimmed.slice(eqIndex + 1).trim();
    if (rawValue.includes('\\')) {
      return { kind: 'fallback' };
    }
    let parsed: string;
    if (rawValue.startsWith('"')) {
      const closingQuote = rawValue.indexOf('"', 1);
      if (closingQuote === -1) {
        return { kind: 'fallback' };
      }
      const trailing = rawValue.slice(closingQuote + 1).trim();
      if (
        trailing.length > 0 &&
        !trailing.startsWith('#') &&
        !trailing.startsWith(';')
      ) {
        return { kind: 'fallback' };
      }
      parsed = rawValue.slice(1, closingQuote).trim();
    } else {
      const commentIdx = rawValue.search(/[#;]/);
      parsed = (
        commentIdx === -1 ? rawValue : rawValue.slice(0, commentIdx)
      ).trim();
      if (parsed.includes('"')) {
        return { kind: 'fallback' };
      }
    }
    foundValue = parsed;
  }

  if (foundValue !== undefined && foundValue.length > 0) {
    return { kind: 'found', value: foundValue };
  }
  return { kind: 'unset' };
}

const LOCAL_GIT_CONFIG_FAST_MAX_BYTES = 256 * 1024;

async function resolveWorktreeGitDirsFast(
  worktreePath: string,
): Promise<{ gitDir: string; commonDir: string } | null> {
  try {
    const dotGitPath = path.join(worktreePath, '.git');
    const stat = await fs.stat(dotGitPath);
    if (stat.isDirectory()) {
      return { gitDir: dotGitPath, commonDir: dotGitPath };
    }
    if (!stat.isFile()) {
      return null;
    }
    const content = await fs.readFile(dotGitPath, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match) {
      return null;
    }
    const rawGitDir = match[1].trim();
    if (rawGitDir.length === 0) {
      return null;
    }
    const gitDir = path.isAbsolute(rawGitDir)
      ? rawGitDir
      : path.resolve(worktreePath, rawGitDir);
    let commonDir = gitDir;
    try {
      const commonRel = (
        await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')
      ).trim();
      if (commonRel.length > 0) {
        commonDir = path.isAbsolute(commonRel)
          ? commonRel
          : path.resolve(gitDir, commonRel);
      }
    } catch (error) {
      if (!(isNodeError(error) && error.code === 'ENOENT')) {
        return null;
      }
    }
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

/**
 * Reads `core.hooksPath` directly from the repository's local git config file
 * when unambiguous. Returns a non-empty hooksPath string when found, `''` when
 * provably unset in local config without includes/worktreeConfig, or `null`
 * when callers should fall back to `git config --local core.hooksPath`.
 */
export async function readLocalGitHooksPathFast(
  worktreePath: string,
): Promise<{ value: string | null; commonDir: string | null }> {
  const dirs = await resolveWorktreeGitDirsFast(worktreePath);
  if (!dirs) {
    return { value: null, commonDir: null };
  }
  try {
    const configPath = path.join(dirs.commonDir, 'config');
    const stat = await fs.stat(configPath);
    if (!stat.isFile() || stat.size > LOCAL_GIT_CONFIG_FAST_MAX_BYTES) {
      return { value: null, commonDir: dirs.commonDir };
    }
    const content = await fs.readFile(configPath, 'utf8');
    const parsed = parseGitConfigHooksPath(content);
    if (parsed.kind === 'found') {
      return { value: parsed.value, commonDir: dirs.commonDir };
    }
    if (parsed.kind === 'unset') {
      return { value: '', commonDir: dirs.commonDir };
    }
    return { value: null, commonDir: dirs.commonDir };
  } catch {
    return { value: null, commonDir: dirs.commonDir };
  }
}
