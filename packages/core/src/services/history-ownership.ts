/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getProjectHash, isSubpath, sanitizeCwd } from '../utils/paths.js';
import { isNodeError } from '../utils/errors.js';
import {
  isZombie,
  readLocalBootId,
  readPidNamespaceId,
} from '../utils/process-liveness.js';

function storagePrefix(cwd: string) {
  return '.history-' + getProjectHash(sanitizeCwd(path.resolve(cwd))) + '.';
}

function canonicalizeThroughAncestor(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function ownerPrefixes(cwd: string) {
  const resolved = path.resolve(cwd);
  const prefixes = new Set([storagePrefix(resolved)]);
  prefixes.add(storagePrefix(canonicalizeThroughAncestor(resolved)));
  return [...prefixes];
}

function localDomain() {
  const boot = readLocalBootId();
  const namespace = readPidNamespaceId();
  if (process.platform === 'linux' && (!boot || !namespace)) return undefined;
  return getProjectHash(JSON.stringify([os.hostname(), boot, namespace]));
}

// A unique name publishes the complete claim atomically. Foreground Serve
// instances never wait for maintenance or need to recover another owner's files.
function claim(
  root: string,
  key: string,
  kind: 'owner' | 'maintenance' | 'offline',
) {
  const dir = fs.mkdtempSync(
    path.join(
      root,
      key + kind + '-' + (localDomain() ?? 'unknown') + '-' + process.pid + '-',
    ),
  );
  const identity = fs.lstatSync(dir, { bigint: true });
  const owns = () => {
    const current = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    return (
      current?.isDirectory() === true &&
      current.ino !== 0n &&
      current.ino === identity.ino &&
      current.dev === identity.dev
    );
  };
  return {
    name: path.basename(dir),
    owns,
    release: () => {
      if (owns()) fs.rmdirSync(dir);
    },
  };
}

// A transfer can run on the owning daemon. Never exempt a recorder simply
// because it happens to be running in the same process.
const localRuntimes = new Map<string, () => boolean>();
const activeClaims = new Set<() => void>();
const HISTORY_PREFIX_PATTERN = /^\.history-[a-f0-9]{64}\./;

function releaseActiveClaimsOnExit() {
  for (const release of [...activeClaims]) {
    release();
  }
}

function pruneStaleLocalClaims(dirRoot: string) {
  const domain = localDomain();
  if (!domain) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const exitedByPid = new Map<number, boolean>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const prefix = HISTORY_PREFIX_PATTERN.exec(entry.name)?.[0];
    if (!prefix) continue;
    const owner = localClaim(entry.name.slice(prefix.length), domain);
    if (!owner || owner.pid === process.pid) continue;
    let exited = exitedByPid.get(owner.pid);
    if (exited === undefined) {
      exited = hasExited(owner.pid);
      exitedByPid.set(owner.pid, exited);
    }
    if (!exited) continue;
    try {
      fs.rmdirSync(path.join(dirRoot, entry.name));
    } catch {
      // Best-effort cleanup of confirmed-exited claim markers.
    }
  }
}

export function holdHistoryOwner(
  root: string,
  cwd: string,
  owner: 'recorder' | 'runtime' | 'offline' = 'recorder',
) {
  try {
    const resolvedRoot = path.resolve(root);
    const resolvedCwd = path.resolve(cwd);
    const canonicalRoot = canonicalizeThroughAncestor(resolvedRoot);
    const canonicalCwd = canonicalizeThroughAncestor(resolvedCwd);
    if (
      (isSubpath(resolvedCwd, resolvedRoot) ||
        isSubpath(canonicalCwd, canonicalRoot)) &&
      !fs.statSync(resolvedCwd).isDirectory()
    )
      return undefined;
    fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
    const dirRoot = fs.realpathSync.native(resolvedRoot);
    const claims: Array<ReturnType<typeof claim>> = [];
    try {
      for (const key of ownerPrefixes(resolvedCwd)) {
        claims.push(
          claim(dirRoot, key, owner === 'offline' ? 'offline' : 'owner'),
        );
      }
    } catch {
      for (const item of claims) {
        try {
          item.release();
        } catch {
          // Best-effort rollback of a partial multi-prefix claim.
        }
      }
      return undefined;
    }
    if (owner === 'runtime') {
      for (const item of claims)
        localRuntimes.set(path.join(dirRoot, item.name), item.owns);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeClaims.delete(release);
      if (activeClaims.size === 0) {
        process.off('exit', releaseActiveClaimsOnExit);
      }
      for (const item of claims) {
        localRuntimes.delete(path.join(dirRoot, item.name));
        try {
          item.release();
        } catch {
          // An unreleased claim stays conservative until process exit.
        }
      }
    };
    if (activeClaims.size === 0) {
      process.on('exit', releaseActiveClaimsOnExit);
    }
    activeClaims.add(release);
    pruneStaleLocalClaims(dirRoot);
    return release;
  } catch {
    // Publishing an owner must never make a foreground session unavailable.
    return undefined;
  }
}

function localClaim(marker: string, domain = localDomain()) {
  const match =
    /^(owner|maintenance|offline)-([a-f0-9]{64})-([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(
      marker,
    );
  if (!match || !domain || match[2] !== domain) return undefined;
  return { kind: match[1], pid: Number(match[3]) };
}

function hasExited(pid: number) {
  try {
    process.kill(pid, 0);
    return isZombie(pid);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ESRCH') return true;
    if (
      isNodeError(error) &&
      (error.code === 'EPERM' || error.code === 'EACCES')
    ) {
      return isZombie(pid);
    }
    return false;
  }
}

export class HistoryBusyError extends Error {
  constructor() {
    super('Workspace history is busy');
  }
}

export async function withHistoryMaintenance<T>(
  root: string,
  cwd: string,
  run: (assertExclusive: () => void) => Promise<T>,
  transfer?: { transcript: string },
) {
  const dirRoot = fs.realpathSync.native(path.resolve(root));
  const key = storagePrefix(cwd);
  const keys = transfer ? [key, ...ownerPrefixes(transfer.transcript)] : [key];
  const marker = claim(dirRoot, key, 'maintenance');
  try {
    const assertExclusive = () => {
      if (!marker.owns()) throw new HistoryBusyError();
      let allowRuntime = !!transfer;
      const stale: string[] = [];
      for (const entry of fs.readdirSync(dirRoot, { withFileTypes: true })) {
        const matched = keys.find((prefix) => entry.name.startsWith(prefix));
        if (!matched || entry.name === marker.name) continue;
        if (
          allowRuntime &&
          matched === key &&
          localRuntimes.get(path.join(dirRoot, entry.name))?.()
        ) {
          allowRuntime = false;
          continue;
        }
        const owner =
          entry.isDirectory() && localClaim(entry.name.slice(matched.length));
        if (!owner) throw new HistoryBusyError();
        if (transfer && matched === key && owner.kind === 'offline') continue;
        if (!hasExited(owner.pid)) throw new HistoryBusyError();
        stale.push(entry.name);
      }
      for (const name of stale) {
        try {
          fs.rmdirSync(path.join(dirRoot, name));
        } catch {
          // Best-effort cleanup of confirmed-exited claim markers.
        }
      }
    };
    assertExclusive();
    return await run(assertExclusive);
  } finally {
    marker.release();
  }
}
