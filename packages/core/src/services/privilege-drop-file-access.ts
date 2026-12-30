/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseShellPrivilegeDropConfig,
  type ShellPrivilegeDropConfig,
} from './shell-privilege-drop.js';

const MAX_SYMLINK_HOPS = 40;

export type PrivilegeDropFileMode = 'read' | 'write';

export interface PrivilegeDropFileStat {
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  isDirectory(): boolean;
  isSymbolicLink?(): boolean;
}

export interface PrivilegeDropFileAccessDeps {
  platform?: NodeJS.Platform;
  getuid?: () => number;
  getgid?: () => number;
  geteuid?: () => number;
  getegid?: () => number;
  getgroups?: () => readonly number[];
  pid?: number;
  ppid?: number;
  cwd?: () => string;
  statSync?: (filePath: string) => PrivilegeDropFileStat;
  lstatSync?: (filePath: string) => PrivilegeDropFileStat;
  realpathSync?: (filePath: string) => string;
  readlinkSync?: (filePath: string) => string;
}

interface ProcessIdentity {
  readonly realUid: number;
  readonly effectiveUid: number;
  readonly realGid: number;
  readonly effectiveGid: number;
  readonly groups: readonly number[] | undefined;
}

interface WalkResult {
  readonly denied: boolean;
  readonly resolvedPath?: string;
}

function getErrnoCode(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

function normalizePosixPath(filePath: string): string {
  const normalized = path.posix.normalize(filePath);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function isSameOrDescendant(targetPath: string, prefix: string): boolean {
  return targetPath === prefix || targetPath.startsWith(`${prefix}/`);
}

function isBlockedProcPath(
  normalizedPath: string,
  pid: number,
  ppid: number,
): boolean {
  if (
    isSameOrDescendant(normalizedPath, '/proc/self') ||
    isSameOrDescendant(normalizedPath, '/proc/thread-self')
  ) {
    return true;
  }
  if (pid > 0 && isSameOrDescendant(normalizedPath, `/proc/${pid}`)) {
    return true;
  }
  if (ppid > 0 && isSameOrDescendant(normalizedPath, `/proc/${ppid}`)) {
    return true;
  }
  return false;
}

function hasPosixPerm(
  stat: PrivilegeDropFileStat,
  targetUid: number,
  targetGid: number,
  bit: 4 | 2 | 1,
): boolean {
  if (stat.uid === targetUid) {
    return (stat.mode & (bit << 6)) !== 0;
  }
  if (stat.gid === targetGid) {
    return (stat.mode & (bit << 3)) !== 0;
  }
  return (stat.mode & bit) !== 0;
}

function isTargetAllowed(
  stat: PrivilegeDropFileStat,
  config: ShellPrivilegeDropConfig,
  mode: PrivilegeDropFileMode,
): boolean {
  if (mode === 'read') {
    if (stat.isDirectory()) {
      return (
        hasPosixPerm(stat, config.uid, config.gid, 4) &&
        hasPosixPerm(stat, config.uid, config.gid, 1)
      );
    }
    return hasPosixPerm(stat, config.uid, config.gid, 4);
  }

  if (stat.isDirectory()) {
    return (
      hasPosixPerm(stat, config.uid, config.gid, 2) &&
      hasPosixPerm(stat, config.uid, config.gid, 1)
    );
  }
  return hasPosixPerm(stat, config.uid, config.gid, 2);
}

function readProcessIdentity(
  deps?: PrivilegeDropFileAccessDeps,
): ProcessIdentity | null {
  const hasSyntheticIdentity =
    deps?.getuid !== undefined ||
    deps?.geteuid !== undefined ||
    deps?.getgid !== undefined ||
    deps?.getegid !== undefined;

  const realUid = deps?.getuid
    ? deps.getuid()
    : deps?.geteuid
      ? deps.geteuid()
      : typeof process.getuid === 'function'
        ? process.getuid()
        : undefined;
  const effectiveUid = deps?.geteuid
    ? deps.geteuid()
    : deps?.getuid
      ? realUid
      : typeof process.geteuid === 'function'
        ? process.geteuid()
        : undefined;
  const realGid = deps?.getgid
    ? deps.getgid()
    : deps?.getegid
      ? deps.getegid()
      : typeof process.getgid === 'function'
        ? process.getgid()
        : undefined;
  const effectiveGid = deps?.getegid
    ? deps.getegid()
    : deps?.getgid
      ? realGid
      : typeof process.getegid === 'function'
        ? process.getegid()
        : undefined;
  const groups = deps?.getgroups
    ? deps.getgroups()
    : hasSyntheticIdentity
      ? realGid !== undefined
        ? [realGid]
        : undefined
      : typeof process.getgroups === 'function'
        ? process.getgroups()
        : undefined;

  if (
    realUid === undefined ||
    effectiveUid === undefined ||
    realGid === undefined ||
    effectiveGid === undefined
  ) {
    return null;
  }

  return {
    realUid,
    effectiveUid,
    realGid,
    effectiveGid,
    groups,
  };
}

function walkAndCheckPath(
  inputPath: string,
  mode: PrivilegeDropFileMode,
  config: ShellPrivilegeDropConfig,
  enforceDac: boolean,
  pid: number,
  ppid: number,
  lstatSync: (filePath: string) => PrivilegeDropFileStat,
  readlinkSync: ((filePath: string) => string) | undefined,
  alreadyCheckedLexical?: string,
): WalkResult {
  let rootStat: PrivilegeDropFileStat;
  try {
    rootStat = lstatSync('/');
  } catch {
    return { denied: true };
  }
  if (!rootStat.isDirectory()) {
    return { denied: true };
  }

  const dirStack: Array<{ path: string; stat: PrivilegeDropFileStat }> = [
    { path: '/', stat: rootStat },
  ];
  const queue = inputPath
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');

  let hops = 0;

  while (queue.length > 0) {
    const parent = dirStack[dirStack.length - 1]!;
    if (
      enforceDac &&
      (!parent.stat.isDirectory() ||
        !hasPosixPerm(parent.stat, config.uid, config.gid, 1))
    ) {
      return { denied: true };
    }

    const segment = queue.shift()!;
    if (segment === '..') {
      if (dirStack.length > 1) {
        dirStack.pop();
      }
      if (isBlockedProcPath(dirStack[dirStack.length - 1]!.path, pid, ppid)) {
        return { denied: true };
      }
      continue;
    }

    const nextPath =
      parent.path === '/' ? `/${segment}` : `${parent.path}/${segment}`;
    if (isBlockedProcPath(nextPath, pid, ppid)) {
      return { denied: true };
    }

    let stat: PrivilegeDropFileStat;
    try {
      stat = lstatSync(nextPath);
    } catch (error) {
      if (getErrnoCode(error) !== 'ENOENT') {
        return { denied: true };
      }

      const remainingLexical = normalizePosixPath(
        [nextPath, ...queue].join('/'),
      );
      if (isBlockedProcPath(remainingLexical, pid, ppid)) {
        return { denied: true };
      }

      if (queue.includes('..')) {
        if (remainingLexical === alreadyCheckedLexical) {
          return { denied: false, resolvedPath: remainingLexical };
        }
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          return { denied: true };
        }
        dirStack.length = 1;
        queue.length = 0;
        queue.push(
          ...remainingLexical
            .split('/')
            .filter((part) => part.length > 0 && part !== '.'),
        );
        continue;
      }

      if (!enforceDac) {
        return { denied: false, resolvedPath: remainingLexical };
      }

      if (mode === 'read') {
        return { denied: false, resolvedPath: remainingLexical };
      }

      const canWriteParent =
        hasPosixPerm(parent.stat, config.uid, config.gid, 2) &&
        hasPosixPerm(parent.stat, config.uid, config.gid, 1);
      return {
        denied: !canWriteParent,
        resolvedPath: remainingLexical,
      };
    }

    if (stat.isSymbolicLink?.() === true) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS || !readlinkSync) {
        return { denied: true };
      }

      let linkTarget: string;
      try {
        linkTarget = readlinkSync(nextPath);
      } catch {
        return { denied: true };
      }

      if (!linkTarget || linkTarget.includes('\0')) {
        return { denied: true };
      }

      const resolvedTarget = path.posix.isAbsolute(linkTarget)
        ? normalizePosixPath(linkTarget)
        : normalizePosixPath(path.posix.resolve(parent.path, linkTarget));
      if (isBlockedProcPath(resolvedTarget, pid, ppid)) {
        return { denied: true };
      }

      const targetSegments = linkTarget
        .split('/')
        .filter((part) => part.length > 0 && part !== '.');
      if (path.posix.isAbsolute(linkTarget)) {
        dirStack.length = 1;
      }
      queue.unshift(...targetSegments);
      continue;
    }

    if (queue.length > 0 && !stat.isDirectory()) {
      return { denied: true };
    }
    dirStack.push({ path: nextPath, stat });
  }

  const target = dirStack[dirStack.length - 1]!;
  if (isBlockedProcPath(target.path, pid, ppid)) {
    return { denied: true };
  }
  if (!enforceDac) {
    return { denied: false, resolvedPath: target.path };
  }

  return {
    denied: !isTargetAllowed(target.stat, config, mode),
    resolvedPath: target.path,
  };
}

/**
 * Returns true when `QWEN_CODE_SHELL_UID` / `QWEN_CODE_SHELL_GID` privilege
 * drop is configured (or misconfigured, in which case enforcement fails
 * closed). Returns false when neither env var is set so default users incur
 * zero behavioral or performance impact.
 */
export function isPrivilegeDropFileEnforcementActive(
  env: NodeJS.ProcessEnv = process.env,
  _deps?: PrivilegeDropFileAccessDeps,
): boolean {
  try {
    return parseShellPrivilegeDropConfig(env) !== null;
  } catch {
    return true;
  }
}

/**
 * Evaluates whether a built-in file tool access to `filePath` in `mode`
 * (`'read'` or `'write'`) must be denied to match the dropped shell identity
 * configured via `QWEN_CODE_SHELL_UID` / `QWEN_CODE_SHELL_GID`.
 *
 * Returns `false` immediately when privilege drop is not configured.
 * When configured, always blocks `/proc/self`, `/proc/thread-self`,
 * `/proc/<pid>`, and `/proc/<ppid>` (including via symlinks), and enforces
 * exact POSIX DAC for `(uid, gid)` with zero supplementary groups whenever
 * the host process is privileged. Fails closed on misconfiguration,
 * non-Linux platforms, mismatched non-root identities, or unexpected fs errors.
 */
export function isFileAccessDeniedByPrivilegeDrop(
  filePath: string,
  mode: PrivilegeDropFileMode,
  env: NodeJS.ProcessEnv = process.env,
  deps?: PrivilegeDropFileAccessDeps,
): boolean {
  let config: ShellPrivilegeDropConfig | null;
  try {
    config = parseShellPrivilegeDropConfig(env);
  } catch {
    return true;
  }

  if (config === null) {
    return false;
  }

  const platform = deps?.platform ?? os.platform();
  if (platform !== 'linux') {
    return true;
  }

  if (!filePath || filePath.includes('\0')) {
    return true;
  }

  let rawCandidate: string;
  let lexicalPath: string;
  if (path.posix.isAbsolute(filePath)) {
    rawCandidate = filePath;
    lexicalPath = normalizePosixPath(filePath);
  } else {
    const baseCwd = deps?.cwd ? deps.cwd() : process.cwd();
    if (!baseCwd || baseCwd.includes('\0') || !path.posix.isAbsolute(baseCwd)) {
      return true;
    }
    rawCandidate = baseCwd === '/' ? `/${filePath}` : `${baseCwd}/${filePath}`;
    lexicalPath = normalizePosixPath(path.posix.resolve(baseCwd, filePath));
  }
  if (!path.posix.isAbsolute(lexicalPath)) {
    return true;
  }

  const pid = deps?.pid ?? process.pid;
  const ppid = deps?.ppid ?? process.ppid;

  if (isBlockedProcPath(lexicalPath, pid, ppid)) {
    return true;
  }

  const identity = readProcessIdentity(deps);
  if (!identity) {
    return true;
  }

  const matchesUidAndGid =
    identity.realUid === config.uid &&
    identity.effectiveUid === config.uid &&
    identity.realGid === config.gid &&
    identity.effectiveGid === config.gid;
  const hasOnlyTargetGroups =
    identity.groups !== undefined &&
    identity.groups.every((group) => group === config.gid);
  const isExactTargetIdentity = matchesUidAndGid && hasOnlyTargetGroups;
  const isPrivileged = identity.effectiveUid === 0 || identity.realUid === 0;

  if (!isExactTargetIdentity && !isPrivileged) {
    return true;
  }

  const hasCustomFs =
    deps?.statSync !== undefined ||
    deps?.lstatSync !== undefined ||
    deps?.realpathSync !== undefined ||
    deps?.readlinkSync !== undefined;
  const lstatSync =
    deps?.lstatSync ??
    deps?.statSync ??
    (hasCustomFs ? undefined : fs.lstatSync);
  const readlinkSync =
    deps?.readlinkSync ?? (hasCustomFs ? undefined : fs.readlinkSync);
  const realpathSync =
    deps?.realpathSync ?? (hasCustomFs ? undefined : fs.realpathSync);

  let resolvedRealPath: string | undefined;
  if (realpathSync) {
    try {
      const rawReal = realpathSync(lexicalPath);
      if (
        !rawReal ||
        rawReal.includes('\0') ||
        !path.posix.isAbsolute(rawReal)
      ) {
        return true;
      }
      resolvedRealPath = normalizePosixPath(rawReal);
      if (isBlockedProcPath(resolvedRealPath, pid, ppid)) {
        return true;
      }
    } catch (error) {
      if (getErrnoCode(error) !== 'ENOENT') {
        return true;
      }
    }
  }

  if (!lstatSync) {
    return true;
  }

  const enforceDac = !isExactTargetIdentity;

  const lexicalWalk = walkAndCheckPath(
    lexicalPath,
    mode,
    config,
    enforceDac,
    pid,
    ppid,
    lstatSync,
    readlinkSync,
  );
  if (lexicalWalk.denied) {
    return true;
  }

  const normalizedRawNoCollapse = rawCandidate
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/');
  const rawPathForCompare = `/${normalizedRawNoCollapse}`;
  if (rawPathForCompare !== lexicalPath) {
    const rawWalk = walkAndCheckPath(
      rawCandidate,
      mode,
      config,
      enforceDac,
      pid,
      ppid,
      lstatSync,
      readlinkSync,
      lexicalPath,
    );
    if (rawWalk.denied) {
      return true;
    }
  }

  if (
    resolvedRealPath !== undefined &&
    resolvedRealPath !== lexicalWalk.resolvedPath
  ) {
    const realWalk = walkAndCheckPath(
      resolvedRealPath,
      mode,
      config,
      enforceDac,
      pid,
      ppid,
      lstatSync,
      readlinkSync,
      lexicalPath,
    );
    if (realWalk.denied) {
      return true;
    }
  }

  return false;
}
