/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { sanitizeBoundedText } from '@qwen-code/qwen-code-core/utils/github-prs.js';

const execFileAsync = promisify(execFile);

export const AUTOFIX_HOTSPOT_DEFAULT_BASE_REF = 'origin/main';
export const AUTOFIX_HOTSPOT_GIT_TIMEOUT_MS = 2_500;
const AUTOFIX_HOTSPOT_MAX_TIMEOUT_MS = 30_000;
const AUTOFIX_HOTSPOT_GIT_MAX_BUFFER = 4 * 1024 * 1024;
const AUTOFIX_HOTSPOT_MAX_CONCURRENT_PROBES = 4;
const AUTOFIX_HOTSPOT_DEFAULT_MAX_SHARED_FILES = 20;
const AUTOFIX_HOTSPOT_MAX_FILE_DISPLAY_LENGTH = 240;
const AUTOFIX_HOTSPOT_MAX_REF_LENGTH = 256;
const AUTOFIX_HOTSPOT_MAX_WORKTREE_PATH_LENGTH = 4096;

const DISALLOWED_REF_CHARS_RE = /[\s~^:?*[\]\\]/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;

export interface AutofixFleetCollisionGroupSummary {
  groupKey: string;
  prKeys: string[];
  sharedFiles: string[];
  activePrKey: string | null;
}

export interface AutofixHotspotPrTarget {
  prKey: string;
  worktreePath: string;
  /** Base ref to diff against (defaults to `'origin/main'`). */
  baseRef?: string;
  /** Optional clone/repo scope key so distinct repos never collide on shared relative paths. */
  repoKey?: string;
}

export interface AutofixHotspotPrFilesEntry {
  prKey: string;
  files: readonly string[];
  repoKey?: string;
}

export interface ListWorktreeChangedFilesInput {
  worktreePath: string;
  baseRef?: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type GitDiffNameOnlyRunner = (input: {
  worktreePath: string;
  baseRef: string;
  timeoutMs: number;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}) => Promise<string[] | undefined>;

export interface ComputeHotspotCollisionGroupsOptions {
  activePrKeys?: ReadonlySet<string>;
  maxSharedFilesPerGroup?: number;
}

export interface DetectAutofixHotspotCollisionsOptions
  extends ComputeHotspotCollisionGroupsOptions {
  defaultBaseRef?: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  /** Test seam overriding live `git diff` execution. */
  listChangedFiles?: GitDiffNameOnlyRunner;
}

export interface AutofixHotspotCollisionResult {
  groupKeyByPrKey: Map<string, string>;
  collisionGroups: AutofixFleetCollisionGroupSummary[];
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isSafeGitBaseRef(ref: string): boolean {
  if (
    !ref ||
    ref.length > AUTOFIX_HOTSPOT_MAX_REF_LENGTH ||
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.startsWith('.') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.endsWith('.lock') ||
    ref.includes('..') ||
    ref.includes('//') ||
    ref.includes('@{') ||
    hasControlChars(ref) ||
    DISALLOWED_REF_CHARS_RE.test(ref)
  ) {
    return false;
  }
  const segments = ref.split('/');
  for (const segment of segments) {
    if (!segment || segment.startsWith('.') || segment.endsWith('.lock')) {
      return false;
    }
  }
  return true;
}

function isSafeWorktreePath(worktreePath: string): boolean {
  return (
    typeof worktreePath === 'string' &&
    worktreePath.length > 0 &&
    worktreePath.length <= AUTOFIX_HOTSPOT_MAX_WORKTREE_PATH_LENGTH &&
    !hasControlChars(worktreePath) &&
    path.isAbsolute(worktreePath)
  );
}

function normalizeDiffPathKey(rawPath: string): string | undefined {
  if (!rawPath || rawPath.includes('\0')) return undefined;
  let normalized = rawPath.replace(/^(\.[\\/])+/, '');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX_RE.test(normalized)
  ) {
    return undefined;
  }
  const segments = normalized.split(/[\\/]/);
  if (segments.some((seg) => !seg || seg === '..' || seg === '.')) {
    return undefined;
  }
  normalized = segments.join('/');
  return normalized || undefined;
}

function parseNullDelimitedDiffPaths(stdout: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of stdout.split('\0')) {
    const normalized = normalizeDiffPathKey(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function clampTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return AUTOFIX_HOTSPOT_GIT_TIMEOUT_MS;
  }
  const rounded = Math.floor(timeoutMs);
  if (rounded < 1) return AUTOFIX_HOTSPOT_GIT_TIMEOUT_MS;
  return Math.min(rounded, AUTOFIX_HOTSPOT_MAX_TIMEOUT_MS);
}

/**
 * Reads the changed repository-relative paths of a live worktree via
 * `execFile('git', [...NO_EXEC_CONFIG, 'diff', '--name-only', '-z', '<base>...HEAD', '--'])`.
 * Fails open to `undefined` on any validation, timeout, abort, or git error
 * so hotspot detection can never stall repair scheduling.
 */
export async function listWorktreeChangedFiles(
  input: ListWorktreeChangedFilesInput,
): Promise<string[] | undefined> {
  if (input.signal?.aborted) return undefined;
  const baseRef = (input.baseRef ?? AUTOFIX_HOTSPOT_DEFAULT_BASE_REF).trim();
  if (!isSafeWorktreePath(input.worktreePath) || !isSafeGitBaseRef(baseRef)) {
    return undefined;
  }
  const timeout = clampTimeoutMs(input.timeoutMs);
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        ...NO_EXEC_CONFIG,
        'diff',
        '--name-only',
        '--no-renames',
        '-z',
        `${baseRef}...HEAD`,
        '--',
      ],
      {
        cwd: input.worktreePath,
        timeout,
        maxBuffer: AUTOFIX_HOTSPOT_GIT_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        killSignal: 'SIGKILL',
        env: gitEnv(input.env),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    return parseNullDelimitedDiffPaths(stdout);
  } catch {
    return undefined;
  }
}

function deriveScopeKey(prKey: string, repoKey?: string): string {
  const explicit =
    typeof repoKey === 'string' ? repoKey.trim().toLowerCase() : '';
  if (explicit) return explicit;
  const hashIndex = prKey.lastIndexOf('#');
  if (hashIndex > 0) {
    const prefix = prKey.slice(0, hashIndex).trim().toLowerCase();
    if (prefix) return prefix;
  }
  return 'default';
}

function sanitizeDisplayFilePath(rawPath: string): string {
  const cleaned = sanitizeBoundedText(
    rawPath,
    AUTOFIX_HOTSPOT_MAX_FILE_DISPLAY_LENGTH,
  );
  if (cleaned) return cleaned;
  const digest = createHash('sha256')
    .update(rawPath)
    .digest('hex')
    .slice(0, 12);
  return `<sanitized-path:${digest}>`;
}

function buildCollisionGroupKey(
  scopeKey: string,
  sortedSharedFileKeys: readonly string[],
): string {
  // Hash over the canonical shared hotspot file set rather than the member PR
  // list so members of an unchanged cluster share a deterministic key. When
  // membership changes alter the shared set (and thus the key), the
  // concurrency gate also checks the latest configured group membership.
  const digest = createHash('sha256')
    .update(`${scopeKey}\0${sortedSharedFileKeys.join('\0')}`)
    .digest('hex')
    .slice(0, 12);
  return `hotspot:${digest}`;
}

/**
 * Pure connected-component grouping of active PRs that touch shared hotspot
 * files (files modified by >= 2 live PRs within the same repository scope).
 */
export function computeHotspotCollisionGroups(
  entries: readonly AutofixHotspotPrFilesEntry[],
  options: ComputeHotspotCollisionGroupsOptions = {},
): AutofixHotspotCollisionResult {
  const maxSharedFiles =
    options.maxSharedFilesPerGroup !== undefined &&
    Number.isInteger(options.maxSharedFilesPerGroup) &&
    options.maxSharedFilesPerGroup > 0
      ? options.maxSharedFilesPerGroup
      : AUTOFIX_HOTSPOT_DEFAULT_MAX_SHARED_FILES;

  const byScope = new Map<string, Map<string, Set<string>>>();
  for (const entry of entries) {
    const prKey = entry.prKey.trim();
    if (!prKey) continue;
    const scopeKey = deriveScopeKey(prKey, entry.repoKey);
    let prFilesMap = byScope.get(scopeKey);
    if (!prFilesMap) {
      prFilesMap = new Map<string, Set<string>>();
      byScope.set(scopeKey, prFilesMap);
    }
    let fileSet = prFilesMap.get(prKey);
    if (!fileSet) {
      fileSet = new Set<string>();
      prFilesMap.set(prKey, fileSet);
    }
    for (const rawFile of entry.files) {
      const normalized = normalizeDiffPathKey(rawFile);
      if (normalized) fileSet.add(normalized);
    }
  }

  const groupKeyByPrKey = new Map<string, string>();
  const collisionGroups: AutofixFleetCollisionGroupSummary[] = [];

  for (const scopeKey of [...byScope.keys()].sort(compareCodeUnits)) {
    const prFilesMap = byScope.get(scopeKey)!;
    const fileToPrKeys = new Map<string, string[]>();
    for (const prKey of [...prFilesMap.keys()].sort(compareCodeUnits)) {
      const files = prFilesMap.get(prKey)!;
      for (const file of files) {
        let list = fileToPrKeys.get(file);
        if (!list) {
          list = [];
          fileToPrKeys.set(file, list);
        }
        list.push(prKey);
      }
    }

    const hotspotFiles = new Map<string, string[]>();
    const adjacency = new Map<string, Set<string>>();
    for (const [file, prKeys] of fileToPrKeys) {
      if (prKeys.length < 2) continue;
      hotspotFiles.set(file, prKeys);
      for (const a of prKeys) {
        let neighbors = adjacency.get(a);
        if (!neighbors) {
          neighbors = new Set<string>();
          adjacency.set(a, neighbors);
        }
        for (const b of prKeys) {
          if (a !== b) neighbors.add(b);
        }
      }
    }

    const visited = new Set<string>();
    const nodes = [...adjacency.keys()].sort(compareCodeUnits);
    for (const startNode of nodes) {
      if (visited.has(startNode)) continue;
      const component: string[] = [];
      const queue: string[] = [startNode];
      visited.add(startNode);
      while (queue.length > 0) {
        const current = queue.shift()!;
        component.push(current);
        const neighbors = [...(adjacency.get(current) ?? [])].sort(
          compareCodeUnits,
        );
        for (const next of neighbors) {
          if (!visited.has(next)) {
            visited.add(next);
            queue.push(next);
          }
        }
      }
      if (component.length < 2) continue;

      component.sort(compareCodeUnits);
      const componentSet = new Set(component);
      const componentSharedCounts: Array<{ file: string; count: number }> = [];
      for (const [file, prKeys] of hotspotFiles) {
        let count = 0;
        for (const prKey of prKeys) {
          if (componentSet.has(prKey)) count += 1;
        }
        if (count >= 2) {
          componentSharedCounts.push({ file, count });
        }
      }
      if (componentSharedCounts.length === 0) continue;

      const canonicalSharedKeys = componentSharedCounts
        .map((item) => item.file)
        .sort(compareCodeUnits);
      const groupKey = buildCollisionGroupKey(scopeKey, canonicalSharedKeys);

      componentSharedCounts.sort(
        (a, b) => b.count - a.count || compareCodeUnits(a.file, b.file),
      );
      const sharedFiles: string[] = [];
      const seenDisplay = new Set<string>();
      for (const item of componentSharedCounts) {
        if (sharedFiles.length >= maxSharedFiles) break;
        const display = sanitizeDisplayFilePath(item.file);
        if (seenDisplay.has(display)) continue;
        seenDisplay.add(display);
        sharedFiles.push(display);
      }

      let activePrKey: string | null = null;
      if (options.activePrKeys) {
        for (const prKey of component) {
          if (options.activePrKeys.has(prKey)) {
            activePrKey = prKey;
            break;
          }
        }
      }

      for (const prKey of component) {
        groupKeyByPrKey.set(prKey, groupKey);
      }
      collisionGroups.push({
        groupKey,
        prKeys: component,
        sharedFiles,
        activePrKey,
      });
    }
  }

  collisionGroups.sort(
    (a, b) =>
      b.prKeys.length - a.prKeys.length ||
      compareCodeUnits(a.groupKey, b.groupKey),
  );

  return { groupKeyByPrKey, collisionGroups };
}

/**
 * Probes live worktrees in bounded concurrency and groups PRs modifying shared
 * hotspot files into deterministic connected-component collision clusters.
 * Any individual worktree probe failure fails open (omits that PR from
 * collision grouping without blocking its repair or other PRs).
 */
export async function detectAutofixHotspotCollisions(
  targets: readonly AutofixHotspotPrTarget[],
  options: DetectAutofixHotspotCollisionsOptions = {},
): Promise<AutofixHotspotCollisionResult> {
  if (targets.length < 2 || options.signal?.aborted) {
    return { groupKeyByPrKey: new Map(), collisionGroups: [] };
  }

  const defaultBaseRef =
    options.defaultBaseRef ?? AUTOFIX_HOTSPOT_DEFAULT_BASE_REF;
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const runner: GitDiffNameOnlyRunner =
    options.listChangedFiles ??
    ((args) =>
      listWorktreeChangedFiles({
        worktreePath: args.worktreePath,
        baseRef: args.baseRef,
        timeoutMs: args.timeoutMs,
        env: args.env,
        signal: args.signal,
      }));

  const probed: AutofixHotspotPrFilesEntry[] = [];
  let cursor = 0;
  const workerCount = Math.min(
    AUTOFIX_HOTSPOT_MAX_CONCURRENT_PROBES,
    targets.length,
  );

  const worker = async (): Promise<void> => {
    while (cursor < targets.length && !options.signal?.aborted) {
      const idx = cursor;
      cursor += 1;
      const target = targets[idx]!;
      const prKey = target.prKey.trim();
      if (!prKey) continue;
      const baseRef = (target.baseRef ?? defaultBaseRef).trim();
      if (
        !isSafeWorktreePath(target.worktreePath) ||
        !isSafeGitBaseRef(baseRef)
      ) {
        continue;
      }
      let files: string[] | undefined;
      try {
        files = await runner({
          worktreePath: target.worktreePath,
          baseRef,
          timeoutMs,
          env: options.env,
          signal: options.signal,
        });
      } catch {
        files = undefined;
      }
      if (files && files.length > 0) {
        probed.push({
          prKey,
          files,
          ...(target.repoKey !== undefined ? { repoKey: target.repoKey } : {}),
        });
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (options.signal?.aborted) {
    return { groupKeyByPrKey: new Map(), collisionGroups: [] };
  }
  return computeHotspotCollisionGroups(probed, {
    activePrKeys: options.activePrKeys,
    maxSharedFilesPerGroup: options.maxSharedFilesPerGroup,
  });
}
