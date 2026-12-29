/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import {
  assertSandboxFileVersion,
  type SandboxFileVersion,
} from '../sandbox/file-version.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import {
  isSubpath,
  QWEN_DIR,
  realpathNearestExisting,
} from '../utils/paths.js';
import { rebuildProjectMemoryIndexLocked } from './indexer.js';
import {
  AUTO_MEMORY_ARCHIVE_DIRNAME,
  AUTO_MEMORY_INDEX_FILENAME,
  getMemoryRootTrustedAnchor,
  getProjectAutoMemoryRoots,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
  TEAM_AUTO_MEMORY_DIRNAME,
  type ProjectMemoryOwner,
} from './paths.js';
import {
  markProjectMemoryIndexPendingLocked,
  withProjectMemoryCommit,
} from './project-commit.js';
import {
  diagnoseAutoMemoryTopicFrontmatter,
  formatAutoMemoryTopicFrontmatterError,
} from './structured-scan.js';
import { resolveTrustedMemoryRoot } from './trusted-memory-filesystem.js';
import type { AutoMemoryScope } from './types.js';

const debugLogger = createDebugLogger('PROJECT_MEMORY_WRITE');

function indexWriteError(scope: AutoMemoryScope): string {
  return `The ${scope} MEMORY.md index is generated automatically. Write a topic file.`;
}

const INDEX_WRITE_ERROR = indexWriteError('project');

function nestedIndexWriteError(): string {
  return `Memory topic files cannot be named ${AUTO_MEMORY_INDEX_FILENAME}: that basename is reserved for the generated index at every depth, so this file would not be indexed. Rename the topic file.`;
}

export interface ManagedMemoryWriteGuardOptions {
  owner?: ProjectMemoryOwner;
  followAliases?: boolean;
}

function managedMemoryRoots(
  projectRoot: string,
  options: ManagedMemoryWriteGuardOptions = {},
): Array<{ scope: AutoMemoryScope; root: string }> {
  const followAliases = options.followAliases ?? true;
  const roots: Array<{ scope: AutoMemoryScope; root: string }> = [];
  const seen = new Set<string>();
  const add = (scope: AutoMemoryScope, root: string): void => {
    const key = path.resolve(root);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ scope, root });
  };
  // Mirror the scanner: it injects from getProjectAutoMemoryRoots(), which
  // includes the repo-local `<projectRoot>/.qwen/memory` root (and an imported
  // root) in addition to the configured project root.
  for (const root of getProjectAutoMemoryRoots(
    projectRoot,
    true,
    options.owner,
  )) {
    add('project', root);
  }
  add('user', getUserAutoMemoryRoot());
  add(
    'team',
    followAliases
      ? getTeamAutoMemoryRoot(projectRoot)
      : path.join(projectRoot, QWEN_DIR, TEAM_AUTO_MEMORY_DIRNAME),
  );
  return roots;
}

type ManagedMemoryCandidateKind =
  | 'index'
  | 'archive'
  | 'nested-index'
  | 'topic';

function resolveManagedMemoryCandidate(
  filePath: string,
  projectRoot: string,
  options: ManagedMemoryWriteGuardOptions = {},
): { scope: AutoMemoryScope; kind: ManagedMemoryCandidateKind } | undefined {
  // The scanner indexes any name ending in `.md`, but `path.extname('.md')` is ''.
  if (!path.basename(filePath).endsWith('.md')) {
    return undefined;
  }
  const followAliases = options.followAliases ?? true;
  for (const { scope, root } of managedMemoryRoots(projectRoot, options)) {
    const relative = resolveManagedMemoryRelativePath(
      root,
      filePath,
      followAliases,
    );
    if (!relative) continue;
    if (
      isIndex(
        path.join(root, AUTO_MEMORY_INDEX_FILENAME),
        filePath,
        followAliases,
      )
    ) {
      return { scope, kind: 'index' };
    }
    const segments = relative.split(path.sep);
    if (
      segments.length > 1 &&
      segments[0]?.toLowerCase() === AUTO_MEMORY_ARCHIVE_DIRNAME
    ) {
      return { scope, kind: 'archive' };
    }
    // The scanner excludes the index basename case-sensitively at every depth
    // (before collecting skipped files), so a nested MEMORY.md is never indexed.
    if (path.basename(filePath) === AUTO_MEMORY_INDEX_FILENAME) {
      return { scope, kind: 'nested-index' };
    }
    return { scope, kind: 'topic' };
  }
  return undefined;
}

export function isManagedMemoryTopicPath(
  filePath: string,
  projectRoot: string,
  options: ManagedMemoryWriteGuardOptions = {},
): boolean {
  return (
    resolveManagedMemoryCandidate(filePath, projectRoot, options)?.kind ===
    'topic'
  );
}

function resolveManagedMemoryRelativePath(
  root: string,
  filePath: string,
  followAliases = true,
): string | undefined {
  if (followAliases) {
    const resolvedRoot = realpathNearestExisting(root);
    const resolvedFile = realpathNearestExisting(filePath);
    if (isSubpath(resolvedRoot, resolvedFile)) {
      return path.relative(resolvedRoot, resolvedFile);
    }
  }
  if (isSubpath(root, filePath)) {
    return path.relative(root, filePath);
  }
  return undefined;
}

export function getProjectMemoryWriteRoot(
  root: string,
  filePath: string,
  followAliases = true,
): string | undefined {
  if (
    isSubpath(root, filePath) ||
    (followAliases &&
      isSubpath(
        realpathNearestExisting(root),
        realpathNearestExisting(filePath),
      ))
  ) {
    return root;
  }
  return undefined;
}

export function projectMemoryIndexWriteError(
  memoryRoot: string,
  filePath: string,
  followAliases = true,
): string | undefined {
  const root = getProjectMemoryWriteRoot(memoryRoot, filePath, followAliases);
  return root &&
    isIndex(
      path.join(root, AUTO_MEMORY_INDEX_FILENAME),
      filePath,
      followAliases,
    )
    ? INDEX_WRITE_ERROR
    : undefined;
}

export function managedMemoryIndexWriteError(
  filePath: string,
  projectRoot: string,
  options: ManagedMemoryWriteGuardOptions = {},
): string | undefined {
  const followAliases = options.followAliases ?? true;
  for (const { scope, root } of managedMemoryRoots(projectRoot, options)) {
    if (
      getProjectMemoryWriteRoot(root, filePath, followAliases) &&
      isIndex(
        path.join(root, AUTO_MEMORY_INDEX_FILENAME),
        filePath,
        followAliases,
      )
    ) {
      return indexWriteError(scope);
    }
  }
  return undefined;
}

export function managedMemoryTopicWriteError(
  filePath: string,
  content: string,
  projectRoot: string,
  options: ManagedMemoryWriteGuardOptions = {},
): string | undefined {
  const candidate = resolveManagedMemoryCandidate(
    filePath,
    projectRoot,
    options,
  );
  if (
    !candidate ||
    candidate.kind === 'index' ||
    candidate.kind === 'archive'
  ) {
    return undefined;
  }
  if (candidate.kind === 'nested-index') {
    return nestedIndexWriteError();
  }
  const issue = diagnoseAutoMemoryTopicFrontmatter(content);
  return issue ? formatAutoMemoryTopicFrontmatterError(issue) : undefined;
}

function isIndex(
  indexPath: string,
  candidate: string,
  followAliases = true,
): boolean {
  return (
    path.relative(indexPath.toLowerCase(), candidate.toLowerCase()) === '' ||
    (followAliases &&
      path.relative(
        realpathNearestExisting(indexPath),
        realpathNearestExisting(candidate),
      ) === '')
  );
}

function assertTopicVersion(
  root: string,
  resolvedRoot: string,
  filePath: string,
  expected: SandboxFileVersion | null,
): void {
  const resolvedFile = realpathNearestExisting(filePath);
  if (resolvedFile === resolvedRoot || !isSubpath(resolvedRoot, resolvedFile)) {
    throw new Error(
      'Project memory topic must resolve inside its memory directory.',
    );
  }
  if (isIndex(path.join(root, AUTO_MEMORY_INDEX_FILENAME), filePath)) {
    throw new Error(INDEX_WRITE_ERROR);
  }
  if (lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Project memory topic is a symbolic link.');
  }
  assertSandboxFileVersion(filePath, expected);
}

async function resolveWriteRoot(
  root: string,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  return (
    (await resolveTrustedMemoryRoot(
      root,
      getMemoryRootTrustedAnchor(root, owner),
    )) ?? realpathNearestExisting(root)
  );
}

export async function commitProjectMemoryWrite(
  root: string,
  filePath: string,
  expected: SandboxFileVersion | null | undefined,
  content: string | Buffer,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  if (expected === undefined)
    throw new Error('Missing project memory topic version.');
  await withProjectMemoryCommit(
    root,
    async () => {
      const resolvedRoot = await resolveWriteRoot(root, owner);
      assertTopicVersion(root, resolvedRoot, filePath, expected);
      const isTopic = path.extname(filePath) === '.md';
      if (isTopic) await markProjectMemoryIndexPendingLocked(root, owner);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      assertTopicVersion(root, resolvedRoot, filePath, expected);
      await atomicWriteFile(filePath, content, { noFollow: true });
      if (!isTopic) return;
      try {
        await rebuildProjectMemoryIndexLocked(root, owner);
      } catch (error) {
        debugLogger.warn(
          'Project memory topic saved, but index rebuild failed:',
          error,
        );
      }
    },
    owner,
  );
}

export async function commitProjectMemoryWrites(
  root: string,
  changes: ReadonlyArray<{
    path: string;
    expected: SandboxFileVersion | null;
    content: string;
  }>,
  options: {
    owner?: ProjectMemoryOwner;
    assertTarget?: () => void;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  if (changes.length === 0) return;
  const assertTarget = () => {
    options.signal?.throwIfAborted();
    options.assertTarget?.();
  };
  assertTarget();
  await withProjectMemoryCommit(
    root,
    async () => {
      assertTarget();
      const resolvedRoot = await resolveWriteRoot(root, options.owner);
      const validate = (change: (typeof changes)[number]) => {
        const resolved = realpathNearestExisting(change.path);
        if (
          path.extname(change.path) !== '.md' ||
          !path.isAbsolute(change.path) ||
          resolved !== path.join(resolvedRoot, path.relative(root, change.path))
        ) {
          throw new Error(`Invalid project memory topic path: ${change.path}`);
        }
        assertTopicVersion(root, resolvedRoot, change.path, change.expected);
        return resolved.toLowerCase();
      };
      const seen = new Set<string>();
      for (const change of changes) {
        const key = validate(change);
        if (seen.has(key)) {
          throw new Error(
            `Duplicate project memory topic path: ${change.path}`,
          );
        }
        seen.add(key);
      }
      assertTarget();
      await markProjectMemoryIndexPendingLocked(root, options.owner);
      for (const change of changes) {
        await fs.mkdir(path.dirname(change.path), { recursive: true });
        assertTarget();
        validate(change);
        await atomicWriteFile(change.path, change.content, { noFollow: true });
      }
      await rebuildProjectMemoryIndexLocked(root, options.owner);
    },
    options.owner,
  );
}
