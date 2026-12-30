/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realpathNearestExisting } from '../utils/paths.js';

export const EXECUTION_POLICY_ENABLED_ENV =
  'QWEN_CODE_EXECUTION_POLICY_ENABLED';
export const EXECUTION_POLICY_FILESYSTEM_ENV =
  'QWEN_CODE_EXECUTION_POLICY_FILESYSTEM';
export const EXECUTION_POLICY_WRITABLE_PATHS_ENV =
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_PATHS';
export const EXECUTION_POLICY_TEMP_DIR_ENV =
  'QWEN_CODE_EXECUTION_POLICY_TEMP_DIR';
export const EXECUTION_POLICY_BWRAP_PATH_ENV =
  'QWEN_CODE_EXECUTION_POLICY_BWRAP_PATH';

export const EXECUTION_POLICY_OPERATOR_ENV_KEYS = Object.freeze([
  EXECUTION_POLICY_ENABLED_ENV,
  EXECUTION_POLICY_FILESYSTEM_ENV,
  EXECUTION_POLICY_WRITABLE_PATHS_ENV,
  EXECUTION_POLICY_TEMP_DIR_ENV,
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
 * Host runtimes (such as `qwen serve` or managed sandbox orchestrators) can
 * configure read-only root filesystem isolation with explicit session-scoped
 * writable paths without coupling the engine to any deployment layout.
 */
export interface CommandExecutionPolicy {
  readonly enabled: boolean;
  readonly filesystem: ExecutionPolicyFilesystem;
  readonly writablePaths: readonly string[];
  readonly tempDir?: string;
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

function assertValidPathString(value: string, label: string): void {
  if (!value || value.includes('\0') || !path.isAbsolute(value)) {
    throw new Error(
      `Invalid ${label} "${value}": must be an absolute path without NUL bytes.`,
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
  assertValidPathString(rawPath, label);
  const canonical = canonicalize(rawPath);
  if (isRootPath(canonical)) {
    throw new Error(
      `Invalid ${label} "${rawPath}": filesystem root cannot be writable under read-only execution policy.`,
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

  const rawWritable = env[EXECUTION_POLICY_WRITABLE_PATHS_ENV] ?? '';
  const writablePaths = rawWritable
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const rawTempDir = env[EXECUTION_POLICY_TEMP_DIR_ENV]?.trim();
  const rawBwrapPath = env[EXECUTION_POLICY_BWRAP_PATH_ENV]?.trim();

  return Object.freeze({
    enabled: true,
    filesystem: 'read-only',
    writablePaths: Object.freeze(writablePaths),
    ...(rawTempDir ? { tempDir: rawTempDir } : {}),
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
  assertValidPathString(requested, 'bwrapPath');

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

/**
 * Wrap a child command launch with the active command execution policy.
 *
 * - When disabled (the default), returns the launch unchanged with zero OS
 *   probing or side effects across Linux, macOS, and Windows.
 * - When enabled on Linux, wraps the command in Bubblewrap (`bwrap`) with a
 *   read-only root filesystem, explicit writable bind mounts, isolated
 *   `/dev/shm`, and `--unshare-user --cap-drop ALL --unshare-pid --die-with-parent`.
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

  assertValidPathString(launch.cwd, 'cwd');
  const canonicalCwd = deps.canonicalizePath(launch.cwd);

  const uniqueWritablePaths: string[] = [];
  const seenWritable = new Set<string>();
  for (const rawWritable of policy.writablePaths) {
    const canonical = normalizeWritablePath(
      rawWritable,
      'writablePaths entry',
      deps.canonicalizePath,
    );
    if (!seenWritable.has(canonical)) {
      seenWritable.add(canonical);
      uniqueWritablePaths.push(canonical);
    }
  }

  const canonicalTempDir = policy.tempDir
    ? normalizeWritablePath(policy.tempDir, 'tempDir', deps.canonicalizePath)
    : undefined;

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
