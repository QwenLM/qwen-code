/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { lstat, mkdtemp } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { realpathNearestExisting } from '@qwen-code/qwen-code-core/utils/paths.js';
import { isFullyQualifiedPath } from '@qwen-code/settings/config/storage-paths-lite.js';
import { isContainedRelative } from '@qwen-code/settings/utils/path-containment.js';

export type WorkspaceRuntimeProvenance =
  | 'existing'
  | 'managed-scratch'
  | 'live-conversation'
  | 'standby-bound';

/** Filesystem identity captured when the daemon accepts its private root. */
export interface ManagedScratchRoot {
  readonly canonicalRoot: string;
  readonly device: number;
  readonly inode: number;
}

/** Compares already-canonical paths using the host platform's case rules. */
const isSamePath = (left: string, right: string): boolean =>
  process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;

/** Tests strict path containment without relying on string prefixes. */
const isWithinRoot = (candidate: string, root: string): boolean => {
  const rel = relative(root, candidate);
  return rel.length > 0 && isContainedRelative(rel);
};

/** Returns whether a canonical path is a daemon-shaped direct scratch child. */
export function isManagedScratchChild(
  canonicalCwd: string,
  canonicalRoot: string,
): boolean {
  return (
    isSamePath(dirname(canonicalCwd), canonicalRoot) &&
    /^scratch-.+/.test(basename(canonicalCwd))
  );
}

/**
 * Protects the scratch root from workspace nesting while allowing retained
 * `scratch-*` children to be registered again as ordinary workspaces.
 */
export function isScratchRootCompatible(
  canonicalCwd: string,
  canonicalRoot: string,
): boolean {
  if (isSamePath(canonicalCwd, canonicalRoot)) return false;
  if (isManagedScratchChild(canonicalCwd, canonicalRoot)) return true;
  return (
    !isWithinRoot(canonicalCwd, canonicalRoot) &&
    !isWithinRoot(canonicalRoot, canonicalCwd)
  );
}

/** Rejects roots that another user or a path substitution could control. */
function validateRootStats(stats: Stats): void {
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error('Managed scratch root must be a non-symlink directory');
  }
  if (
    process.platform !== 'win32' &&
    typeof process.getuid === 'function' &&
    stats.uid !== process.getuid()
  ) {
    throw new Error('Managed scratch root must be owned by the daemon user');
  }
  if (process.platform !== 'win32' && (stats.mode & 0o077) !== 0) {
    throw new Error(
      'Managed scratch root must be accessible only to its owner',
    );
  }
}

// Restates core's `hasVerifiableInode()` (packages/core/src/utils/
// file-identity.ts) rather than importing it: this module is loaded from the
// serve entry, and a core barrel import would pull the whole core module
// graph into that bundle closure — the same trade-off
// conversation-directory-identity.ts documents for its restatement.
function hasVerifiableInode(ino: number): boolean {
  return Number(ino) !== 0;
}

/** Check both spellings before startup creates anything or restart stops a daemon. */
function planScratchRoot(
  input: string,
  startupWorkspaceCwds: readonly string[],
  reservedRootFor?: (candidate: string) => string | undefined,
) {
  const checkLocation = (candidate: string) => {
    const reserved = reservedRootFor?.(candidate);
    if (reserved !== undefined) {
      throw new Error(
        `Managed scratch root ${JSON.stringify(candidate)} is reserved for Conversations at ${JSON.stringify(reserved)}.`,
      );
    }
    const conflict = startupWorkspaceCwds.find(
      (cwd) => !isScratchRootCompatible(cwd, candidate),
    );
    if (conflict !== undefined) {
      throw new Error(
        `Managed scratch root ${JSON.stringify(candidate)} conflicts with startup workspace ${JSON.stringify(conflict)}.`,
      );
    }
  };

  // Check both the requested path and its existing prefix before mkdir can
  // create a directory through a symlink. Verify the actual location again
  // after creating and identifying the root.
  const root = resolve(input);
  checkLocation(root);
  const projected = realpathNearestExisting(root);
  if (!isSamePath(projected, root)) checkLocation(projected);
  return { root, checkLocation };
}

function inspectScratchRoot(
  { root, checkLocation }: ReturnType<typeof planScratchRoot>,
  before: Stats,
): ManagedScratchRoot {
  validateRootStats(before);
  const canonicalRoot = realpathSync.native(root);
  const after = lstatSync(canonicalRoot);
  validateRootStats(after);
  if (!hasVerifiableInode(after.ino)) {
    throw new Error(
      'Managed scratch root identity cannot be verified on this volume',
    );
  }
  if (before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('Managed scratch root identity changed during validation');
  }
  checkLocation(canonicalRoot);
  return {
    canonicalRoot,
    device: after.dev,
    inode: after.ino,
  };
}

/** Create a private directory and record its identity for later requests. */
export function prepareManagedScratchRoot(
  input: string,
  startupWorkspaceCwds: readonly string[],
  reservedRootFor?: (candidate: string) => string | undefined,
): ManagedScratchRoot {
  const plan = planScratchRoot(input, startupWorkspaceCwds, reservedRootFor);
  mkdirSync(plan.root, { recursive: true, mode: 0o700 });
  return inspectScratchRoot(plan, lstatSync(plan.root));
}

function validateExplicitPath(input: string): void {
  if (
    typeof input !== 'string' ||
    !isFullyQualifiedPath(input) ||
    input.includes('\0')
  ) {
    throw new TypeError(
      'Invalid --scratch-root: expected a fully qualified absolute path without NUL.',
    );
  }
}

/** Read-only preflight. Only the replacement daemon may create a missing root. */
export function validateRestartScratchRoot(
  input: string,
  startupWorkspaceCwds: readonly string[],
  reservedRootFor: (candidate: string) => string | undefined,
): void {
  validateExplicitPath(input);
  const plan = planScratchRoot(input, startupWorkspaceCwds, reservedRootFor);
  const before = lstatSync(plan.root, { throwIfNoEntry: false });
  if (before) inspectScratchRoot(plan, before);
}

/** Validate an operator-supplied root before the daemon opens a listener. */
export function prepareExplicitScratchRoot(
  input: string,
  startupWorkspaceCwds: readonly string[],
  reservedRootFor: (candidate: string) => string | undefined,
): ManagedScratchRoot {
  validateExplicitPath(input);
  try {
    return prepareManagedScratchRoot(
      input,
      startupWorkspaceCwds,
      reservedRootFor,
    );
  } catch (error) {
    throw new Error(
      `Invalid --scratch-root: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** Verifies that the accepted path still names the original private root. */
async function revalidateManagedScratchRoot(
  root: ManagedScratchRoot,
): Promise<void> {
  const stats = await lstat(root.canonicalRoot);
  validateRootStats(stats);
  if (stats.dev !== root.device || stats.ino !== root.inode) {
    throw new Error('Managed scratch root identity changed');
  }
  const canonical = realpathSync.native(root.canonicalRoot);
  if (!isSamePath(canonical, root.canonicalRoot)) {
    throw new Error('Managed scratch root canonical path changed');
  }
}

/** Atomically creates one private, canonical direct child of the accepted root. */
export async function createManagedScratchDirectory(
  root: ManagedScratchRoot,
): Promise<string> {
  await revalidateManagedScratchRoot(root);
  const created = await mkdtemp(join(root.canonicalRoot, 'scratch-'));
  const canonical = realpathSync.native(created);
  if (!isManagedScratchChild(canonical, root.canonicalRoot)) {
    throw new Error('Managed scratch directory escaped its accepted root');
  }
  await revalidateManagedScratchRoot(root);
  return canonical;
}
