/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';

export const SHELL_UID_ENV = 'QWEN_CODE_SHELL_UID';
export const SHELL_GID_ENV = 'QWEN_CODE_SHELL_GID';

const OPERATOR_ENV_KEYS_TO_STRIP = new Set([
  SHELL_UID_ENV,
  SHELL_GID_ENV,
  'QWEN_CODE_REDACT_EXTENSION_PATHS',
  'QWEN_CODE_PROTECT_EXTENSION_CONTEXT',
]);

const STRICT_POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const MAX_INT32 = 2_147_483_647;
const SETPRIV_CANDIDATES = ['/usr/bin/setpriv', '/bin/setpriv'] as const;

export class ShellPrivilegeDropError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShellPrivilegeDropError';
  }
}

export interface ShellPrivilegeDropConfig {
  readonly uid: number;
  readonly gid: number;
}

export interface ShellPrivilegeDropLaunch {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface ShellPrivilegeDropResult {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface ShellPrivilegeDropDeps {
  platform?: NodeJS.Platform;
  getuid?: () => number;
  geteuid?: () => number;
  getgid?: () => number;
  getegid?: () => number;
  getgroups?: () => readonly number[];
  setprivPath?: string | null;
  passwdReader?: () => string | null;
}

function parsePositiveInt32(raw: string, envName: string): number {
  if (!STRICT_POSITIVE_INT_RE.test(raw)) {
    throw new ShellPrivilegeDropError(
      `Invalid ${envName} value "${raw}": must be a positive base-10 integer (1..${MAX_INT32}); 0 (root) is not allowed.`,
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_INT32) {
    throw new ShellPrivilegeDropError(
      `Invalid ${envName} value "${raw}": exceeds maximum signed 32-bit integer (${MAX_INT32}).`,
    );
  }
  return parsed;
}

function readEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  upperName: string,
): string | undefined {
  let found: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== upperName) {
      continue;
    }
    const value = env[key];
    if (value === undefined || value === '') {
      continue;
    }
    if (found !== undefined && found !== value) {
      throw new ShellPrivilegeDropError(
        `Conflicting ${upperName} environment values detected.`,
      );
    }
    found = value;
  }
  return found;
}

function isPrivilegeDropEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return upper === SHELL_UID_ENV || upper === SHELL_GID_ENV;
}

export function withProcessPrivilegeDropEnv(
  env: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sourceEntries: Array<[string, string]> = [];
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (isPrivilegeDropEnvKey(key) && value !== undefined && value !== '') {
      sourceEntries.push([key, value]);
    }
  }
  if (sourceEntries.length === 0) {
    return env;
  }
  const result: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(result)) {
    if (isPrivilegeDropEnvKey(key)) {
      delete result[key];
    }
  }
  for (const [key, value] of sourceEntries) {
    result[key] = value;
  }
  return result;
}

export function parseShellPrivilegeDropConfig(
  env: NodeJS.ProcessEnv = process.env,
): ShellPrivilegeDropConfig | null {
  const rawUid = readEnvCaseInsensitive(env, SHELL_UID_ENV);
  const rawGid = readEnvCaseInsensitive(env, SHELL_GID_ENV);
  const hasUid = rawUid !== undefined;
  const hasGid = rawGid !== undefined;

  if (!hasUid && !hasGid) {
    return null;
  }

  if (!hasUid || !hasGid) {
    throw new ShellPrivilegeDropError(
      `${SHELL_UID_ENV} and ${SHELL_GID_ENV} must both be set when enabling shell privilege drop.`,
    );
  }

  return {
    uid: parsePositiveInt32(rawUid, SHELL_UID_ENV),
    gid: parsePositiveInt32(rawGid, SHELL_GID_ENV),
  };
}

function stripOperatorEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(copy)) {
    if (OPERATOR_ENV_KEYS_TO_STRIP.has(key.toUpperCase())) {
      delete copy[key];
    }
  }
  return copy;
}

function findSetpriv(): string | null {
  for (const candidate of SETPRIV_CANDIDATES) {
    try {
      if (!fs.statSync(candidate).isFile()) {
        continue;
      }
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

interface PasswdEntry {
  readonly username: string;
  readonly home: string;
}

function defaultPasswdReader(): string | null {
  try {
    return fs.readFileSync('/etc/passwd', 'utf8');
  } catch {
    return null;
  }
}

function lookupPasswdByUid(
  uid: number,
  passwdReader: () => string | null,
): PasswdEntry | null {
  let content: string | null;
  try {
    content = passwdReader();
  } catch {
    return null;
  }
  if (!content) {
    return null;
  }
  const uidStr = String(uid);
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const fields = line.split(':');
    if (fields.length < 6) {
      continue;
    }
    if (fields[2] === uidStr) {
      return {
        username: fields[0] ?? '',
        home: fields[5] ?? '',
      };
    }
  }
  return null;
}

export function applyShellPrivilegeDrop(
  launch: ShellPrivilegeDropLaunch,
  deps?: ShellPrivilegeDropDeps,
): ShellPrivilegeDropResult {
  const config = parseShellPrivilegeDropConfig(launch.env);
  if (!config) {
    return launch;
  }

  const platform = deps?.platform ?? os.platform();
  if (platform !== 'linux') {
    throw new ShellPrivilegeDropError(
      `${SHELL_UID_ENV}/${SHELL_GID_ENV} shell privilege drop is only supported on Linux (current platform: ${platform}).`,
    );
  }

  const currentUid = deps?.getuid
    ? deps.getuid()
    : typeof process.getuid === 'function'
      ? process.getuid()
      : undefined;
  const currentGid = deps?.getgid
    ? deps.getgid()
    : typeof process.getgid === 'function'
      ? process.getgid()
      : undefined;
  const hasSyntheticIdentity =
    deps?.getuid !== undefined ||
    deps?.geteuid !== undefined ||
    deps?.getgid !== undefined ||
    deps?.getegid !== undefined;
  const effectiveUid = deps?.geteuid
    ? deps.geteuid()
    : deps?.getuid
      ? currentUid
      : typeof process.geteuid === 'function'
        ? process.geteuid()
        : undefined;
  const effectiveGid = deps?.getegid
    ? deps.getegid()
    : deps?.getgid
      ? currentGid
      : typeof process.getegid === 'function'
        ? process.getegid()
        : undefined;
  const groups = deps?.getgroups
    ? deps.getgroups()
    : hasSyntheticIdentity
      ? currentGid !== undefined
        ? [currentGid]
        : undefined
      : typeof process.getgroups === 'function'
        ? process.getgroups()
        : undefined;

  if (
    currentUid === undefined ||
    effectiveUid === undefined ||
    currentGid === undefined ||
    effectiveGid === undefined
  ) {
    throw new ShellPrivilegeDropError(
      'Cannot drop shell privileges: process UID/GID inspection APIs are unavailable.',
    );
  }

  const matchesUidAndGid =
    currentUid === config.uid &&
    effectiveUid === config.uid &&
    currentGid === config.gid &&
    effectiveGid === config.gid;
  const hasOnlyTargetGroups =
    groups !== undefined && groups.every((group) => group === config.gid);
  const isExactTargetIdentity = matchesUidAndGid && hasOnlyTargetGroups;

  if (!isExactTargetIdentity && effectiveUid !== 0) {
    if (matchesUidAndGid) {
      throw new ShellPrivilegeDropError(
        `Cannot drop shell privileges to ${config.uid}:${config.gid}: non-root process holds supplementary groups [${groups ? groups.join(', ') : 'unknown'}] that cannot be cleared without root.`,
      );
    }
    throw new ShellPrivilegeDropError(
      `Cannot drop shell privileges to ${config.uid}:${config.gid} from non-root identity uid=${currentUid} euid=${effectiveUid} gid=${currentGid} egid=${effectiveGid}.`,
    );
  }

  const setprivPath =
    deps?.setprivPath !== undefined ? deps.setprivPath : findSetpriv();
  if (!setprivPath) {
    throw new ShellPrivilegeDropError(
      'Cannot drop shell privileges: executable setpriv binary not found at /usr/bin/setpriv or /bin/setpriv.',
    );
  }

  if (isExactTargetIdentity) {
    return {
      executable: setprivPath,
      args: ['--no-new-privs', '--', launch.executable, ...launch.args],
      env: stripOperatorEnv(launch.env),
    };
  }

  const passwdEntry = lookupPasswdByUid(
    config.uid,
    deps?.passwdReader ?? defaultPasswdReader,
  );
  const env = stripOperatorEnv(launch.env);
  const username = passwdEntry?.username || String(config.uid);
  env['HOME'] = passwdEntry?.home || launch.cwd;
  env['USER'] = username;
  env['LOGNAME'] = username;

  return {
    executable: setprivPath,
    args: [
      '--reuid',
      String(config.uid),
      '--regid',
      String(config.gid),
      '--clear-groups',
      '--no-new-privs',
      '--',
      launch.executable,
      ...launch.args,
    ],
    env,
  };
}
