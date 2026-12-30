/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { accessSync, constants, mkdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSubpath, realpathNearestExisting } from '../utils/paths.js';

export const EXECUTION_POLICY_ENABLED_ENV =
  'QWEN_CODE_EXECUTION_POLICY_ENABLED';
export const EXECUTION_POLICY_FILESYSTEM_ENV =
  'QWEN_CODE_EXECUTION_POLICY_FILESYSTEM';
export const EXECUTION_POLICY_WRITABLE_PATHS_ENV =
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_PATHS';
export const EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV =
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS';
export const EXECUTION_POLICY_WRITABLE_ROOTS_ENV =
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_ROOTS';
export const EXECUTION_POLICY_TEMP_DIR_ENV =
  'QWEN_CODE_EXECUTION_POLICY_TEMP_DIR';
export const EXECUTION_POLICY_TEMP_CWD_SUBDIR_ENV =
  'QWEN_CODE_EXECUTION_POLICY_TEMP_CWD_SUBDIR';
export const EXECUTION_POLICY_BWRAP_PATH_ENV =
  'QWEN_CODE_EXECUTION_POLICY_BWRAP_PATH';

export const EXECUTION_POLICY_OPERATOR_ENV_KEYS = Object.freeze([
  EXECUTION_POLICY_ENABLED_ENV,
  EXECUTION_POLICY_FILESYSTEM_ENV,
  EXECUTION_POLICY_WRITABLE_PATHS_ENV,
  EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV,
  EXECUTION_POLICY_WRITABLE_ROOTS_ENV,
  EXECUTION_POLICY_TEMP_DIR_ENV,
  EXECUTION_POLICY_TEMP_CWD_SUBDIR_ENV,
  EXECUTION_POLICY_BWRAP_PATH_ENV,
] as const);

const SCRUBBED_CONTROL_PLANE_ENV_KEYS = Object.freeze([
  ...EXECUTION_POLICY_OPERATOR_ENV_KEYS,
  'QWEN_SERVER_TOKEN',
  'QWEN_DAEMON_TOKEN',
  'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
] as const);

const DEFAULT_BWRAP_PATH = '/usr/bin/bwrap';
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['', '0', 'false', 'no', 'off']);

export type ExecutionPolicyFilesystem = 'read-only';

/**
 * Generic, OS-agnostic declarative command execution policy.
 *
 * Supports both static absolute writable paths and session-relative `cwd`
 * subdirectories so a single multi-session host process can isolate each
 * session's writable directories without coupling the engine to any specific
 * deployment layout.
 */
export interface CommandExecutionPolicy {
  readonly enabled: boolean;
  readonly filesystem: ExecutionPolicyFilesystem;
  readonly writablePaths: readonly string[];
  /** Relative subdirectories under each command's `cwd` granted write access. */
  readonly writableCwdSubdirs?: readonly string[];
  /**
   * Optional root prefixes that `cwd` must remain within when expanding
   * `writableCwdSubdirs` or `tempCwdSubdir`.
   */
  readonly writableRootPrefixes?: readonly string[];
  readonly tempDir?: string;
  /** Relative subdirectory under `cwd` bind-mounted onto `/tmp`. */
  readonly tempCwdSubdir?: string;
  readonly bwrapPath?: string;
  readonly failClosed: boolean;
}

export interface CommandLaunchSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
}

export interface WrappedCommandLaunch {
  readonly executable: string;
  readonly args: string[];
  readonly env: Record<string, string | undefined>;
  readonly isolated: boolean;
}

export interface ExecutionPolicyRuntimeDeps {
  readonly platform?: NodeJS.Platform;
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly statSync?: typeof statSync;
  readonly accessSync?: typeof accessSync;
  readonly mkdirSync?: typeof mkdirSync;
  readonly canonicalizePath?: (filePath: string) => string;
}

function parseBooleanSwitch(raw: string | undefined, envKey: string): boolean {
  if (raw === undefined) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  throw new Error(
    `Invalid ${envKey} value "${raw}". Expected a boolean (0/1/true/false).`,
  );
}

function splitDelimitedList(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function assertValidAbsolutePath(value: string, label: string): void {
  if (!value || value.includes('\0') || !path.isAbsolute(value)) {
    throw new Error(
      `Invalid ${label} "${value}": must be an absolute path without NUL bytes.`,
    );
  }
}

function assertValidRelativeSubdir(value: string, label: string): void {
  if (!value || value.includes('\0') || path.isAbsolute(value)) {
    throw new Error(
      `Invalid ${label} "${value}": must be a relative subdirectory without NUL bytes.`,
    );
  }
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'));
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new Error(
      `Invalid ${label} "${value}": must stay strictly beneath cwd without ".." traversal.`,
    );
  }
}

function isRootPath(target: string): boolean {
  const parsed = path.parse(target);
  return parsed.root === target;
}

function normalizeWritablePath(
  rawPath: string,
  label: string,
  canonicalize: (filePath: string) => string,
): string {
  assertValidAbsolutePath(rawPath, label);
  const canonical = canonicalize(rawPath);
  if (isRootPath(canonical)) {
    throw new Error(
      `Invalid ${label} "${rawPath}": filesystem root cannot be writable under read-only execution policy.`,
    );
  }
  return canonical;
}

function resolveContainedSubdir(
  canonicalCwd: string,
  subdir: string,
  label: string,
  canonicalRoots: readonly string[],
  canonicalize: (filePath: string) => string,
): string {
  assertValidRelativeSubdir(subdir, label);
  if (
    canonicalRoots.length > 0 &&
    !canonicalRoots.some((root) => isSubpath(root, canonicalCwd))
  ) {
    throw new Error(
      `Command execution policy rejected ${label} for cwd "${canonicalCwd}": cwd is outside configured writableRootPrefixes.`,
    );
  }
  const candidate = path.resolve(canonicalCwd, subdir);
  const canonical = canonicalize(candidate);
  if (isRootPath(canonical) || !isSubpath(canonicalCwd, canonical)) {
    throw new Error(
      `Invalid ${label} "${subdir}": resolved path "${canonical}" escapes cwd "${canonicalCwd}".`,
    );
  }
  if (
    canonicalRoots.length > 0 &&
    !canonicalRoots.some((root) => isSubpath(root, canonical))
  ) {
    throw new Error(
      `Invalid ${label} "${subdir}": resolved path "${canonical}" escapes writableRootPrefixes.`,
    );
  }
  return canonical;
}

/**
 * Resolve operator-configured execution policy from the process environment.
 * Returns `undefined` when the policy is not enabled (default behavior).
 */
export function resolveCommandExecutionPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CommandExecutionPolicy | undefined {
  const enabled = parseBooleanSwitch(
    env[EXECUTION_POLICY_ENABLED_ENV],
    EXECUTION_POLICY_ENABLED_ENV,
  );
  if (!enabled) {
    return undefined;
  }

  const rawFs = (env[EXECUTION_POLICY_FILESYSTEM_ENV] ?? 'read-only')
    .trim()
    .toLowerCase();
  if (rawFs !== 'read-only') {
    throw new Error(
      `Unsupported ${EXECUTION_POLICY_FILESYSTEM_ENV} value "${rawFs}". Only "read-only" is supported.`,
    );
  }

  const writablePaths = splitDelimitedList(
    env[EXECUTION_POLICY_WRITABLE_PATHS_ENV],
  );
  const writableCwdSubdirs = splitDelimitedList(
    env[EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV],
  );
  const writableRootPrefixes = splitDelimitedList(
    env[EXECUTION_POLICY_WRITABLE_ROOTS_ENV],
  );
  const rawTempDir = env[EXECUTION_POLICY_TEMP_DIR_ENV]?.trim();
  const rawTempCwdSubdir = env[EXECUTION_POLICY_TEMP_CWD_SUBDIR_ENV]?.trim();
  const rawBwrapPath = env[EXECUTION_POLICY_BWRAP_PATH_ENV]?.trim();

  return Object.freeze({
    enabled: true,
    filesystem: 'read-only',
    writablePaths: Object.freeze(writablePaths),
    ...(writableCwdSubdirs.length > 0
      ? { writableCwdSubdirs: Object.freeze(writableCwdSubdirs) }
      : {}),
    ...(writableRootPrefixes.length > 0
      ? { writableRootPrefixes: Object.freeze(writableRootPrefixes) }
      : {}),
    ...(rawTempDir ? { tempDir: rawTempDir } : {}),
    ...(rawTempCwdSubdir ? { tempCwdSubdir: rawTempCwdSubdir } : {}),
    ...(rawBwrapPath ? { bwrapPath: rawBwrapPath } : {}),
    failClosed: true,
  });
}

function scrubChildEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...env };
  for (const key of SCRUBBED_CONTROL_PLANE_ENV_KEYS) {
    delete next[key];
  }
  return next;
}

function resolveVerifiedBwrapPath(
  configuredPath: string | undefined,
  deps: Required<
    Pick<
      ExecutionPolicyRuntimeDeps,
      'statSync' | 'accessSync' | 'canonicalizePath'
    >
  >,
): string {
  const requested = configuredPath?.trim() || DEFAULT_BWRAP_PATH;
  assertValidAbsolutePath(requested, 'bwrapPath');

  let canonical: string;
  try {
    canonical = deps.canonicalizePath(requested);
    const stat = deps.statSync(canonical);
    if (!stat.isFile()) {
      throw new Error(`"${canonical}" is not a regular file.`);
    }
    if ((stat.mode & 0o6000) !== 0) {
      throw new Error(
        `"${canonical}" must not have setuid or setgid mode bits.`,
      );
    }
    deps.accessSync(canonical, constants.X_OK);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Command execution policy requires an executable, non-setuid bwrap binary at "${requested}" (fail-closed): ${detail}`,
    );
  }

  return canonical;
}

function ensureDirectoryExists(dirPath: string, mkdir: typeof mkdirSync): void {
  mkdir(dirPath, { recursive: true });
}

/**
 * Wrap a child command launch with the active command execution policy.
 *
 * - When disabled (the default), returns the launch unchanged with zero OS
 *   probing or side effects across Linux, macOS, and Windows.
 * - When enabled on Linux, wraps the command in Bubblewrap (`bwrap`) with a
 *   read-only root filesystem, explicit writable bind mounts, isolated
 *   `/dev/shm`, and `--unshare-user --cap-drop ALL --die-with-parent`.
 * - When enabled on unsupported platforms (macOS/Windows) or when `bwrap` is
 *   unavailable, throws an error (fail-closed) rather than silently falling
 *   back to an unisolated shell.
 */
export function wrapCommandWithExecutionPolicy(
  launch: CommandLaunchSpec,
  explicitPolicy?: CommandExecutionPolicy,
  runtimeDeps: ExecutionPolicyRuntimeDeps = {},
): WrappedCommandLaunch {
  const processEnv = runtimeDeps.processEnv ?? process.env;
  const policy =
    explicitPolicy ?? resolveCommandExecutionPolicyFromEnv(processEnv);

  if (!policy || !policy.enabled) {
    return {
      executable: launch.executable,
      args: [...launch.args],
      env: { ...launch.env },
      isolated: false,
    };
  }

  if (policy.filesystem !== 'read-only') {
    throw new Error(
      `Unsupported command execution policy filesystem "${String(policy.filesystem)}".`,
    );
  }

  const platform = runtimeDeps.platform ?? os.platform();
  if (platform !== 'linux') {
    if (policy.failClosed) {
      throw new Error(
        `Command execution policy is not supported on platform "${platform}" (fail-closed).`,
      );
    }
    return {
      executable: launch.executable,
      args: [...launch.args],
      env: scrubChildEnv(launch.env),
      isolated: false,
    };
  }

  const deps = {
    statSync: runtimeDeps.statSync ?? statSync,
    accessSync: runtimeDeps.accessSync ?? accessSync,
    mkdirSync: runtimeDeps.mkdirSync ?? mkdirSync,
    canonicalizePath: runtimeDeps.canonicalizePath ?? realpathNearestExisting,
  };

  const bwrap = resolveVerifiedBwrapPath(policy.bwrapPath, deps);

  // Avoid double-wrapping if the caller is already launching the bwrap binary directly.
  if (launch.executable === bwrap) {
    return {
      executable: launch.executable,
      args: [...launch.args],
      env: scrubChildEnv(launch.env),
      isolated: true,
    };
  }

  assertValidAbsolutePath(launch.cwd, 'cwd');
  const canonicalCwd = deps.canonicalizePath(launch.cwd);

  const canonicalRoots = (policy.writableRootPrefixes ?? []).map((root) =>
    normalizeWritablePath(
      root,
      'writableRootPrefixes entry',
      deps.canonicalizePath,
    ),
  );

  const uniqueWritablePaths: string[] = [];
  const seenWritable = new Set<string>();
  const addWritable = (canonical: string): void => {
    if (!seenWritable.has(canonical)) {
      seenWritable.add(canonical);
      uniqueWritablePaths.push(canonical);
    }
  };

  for (const rawWritable of policy.writablePaths) {
    addWritable(
      normalizeWritablePath(
        rawWritable,
        'writablePaths entry',
        deps.canonicalizePath,
      ),
    );
  }

  for (const subdir of policy.writableCwdSubdirs ?? []) {
    const resolved = resolveContainedSubdir(
      canonicalCwd,
      subdir,
      'writableCwdSubdirs entry',
      canonicalRoots,
      deps.canonicalizePath,
    );
    ensureDirectoryExists(resolved, deps.mkdirSync);
    addWritable(resolved);
  }

  let canonicalTempDir: string | undefined;
  if (policy.tempCwdSubdir) {
    canonicalTempDir = resolveContainedSubdir(
      canonicalCwd,
      policy.tempCwdSubdir,
      'tempCwdSubdir',
      canonicalRoots,
      deps.canonicalizePath,
    );
    ensureDirectoryExists(canonicalTempDir, deps.mkdirSync);
  } else if (policy.tempDir) {
    canonicalTempDir = normalizeWritablePath(
      policy.tempDir,
      'tempDir',
      deps.canonicalizePath,
    );
    ensureDirectoryExists(canonicalTempDir, deps.mkdirSync);
  }

  // Omit `--unshare-pid --proc /proc` so bwrap works inside K8s/OCI containers
  // whose `/proc` has maskedPaths overmounts (Linux rejects mounting a fresh
  // procfs in an unprivileged userns when /proc is partially masked).
  // `--ro-bind / /` preserves the container's already-isolated `/proc`.
  const bwrapArgs: string[] = [
    '--unshare-user',
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev-bind',
    '/dev',
    '/dev',
    '--tmpfs',
    '/dev/shm',
  ];

  // Bind session tempDir onto /tmp before writablePaths so any writable path
  // under /tmp is not shadowed by the /tmp mount.
  if (canonicalTempDir) {
    bwrapArgs.push('--bind', canonicalTempDir, '/tmp');
  }

  for (const writable of uniqueWritablePaths) {
    bwrapArgs.push('--bind', writable, writable);
  }

  bwrapArgs.push(
    '--chdir',
    canonicalCwd,
    '--',
    launch.executable,
    ...launch.args,
  );

  return {
    executable: bwrap,
    args: bwrapArgs,
    env: scrubChildEnv(launch.env),
    isolated: true,
  };
}
