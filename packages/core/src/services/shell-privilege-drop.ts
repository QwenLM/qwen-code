/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';

export const SHELL_UID_ENV = 'QWEN_CODE_SHELL_UID';
export const SHELL_GID_ENV = 'QWEN_CODE_SHELL_GID';

const MAX_POSITIVE_ID = 2_147_483_647;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const SETPRIV_CANDIDATES = ['/usr/bin/setpriv', '/bin/setpriv'] as const;
const OPERATOR_ENV_KEYS = new Set([
  SHELL_UID_ENV,
  SHELL_GID_ENV,
  'QWEN_CODE_PROTECT_EXTENSION_CONTEXT',
]);

export interface ShellPrivilegeDropConfig {
  readonly uid: number;
  readonly gid: number;
}

export interface ShellPrivilegeDropLaunch {
  readonly executable: string;
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

export interface ShellPrivilegeDropDeps {
  readonly platform?: NodeJS.Platform;
  readonly getuid?: () => number;
  readonly getgid?: () => number;
  readonly geteuid?: () => number;
  readonly getegid?: () => number;
  readonly setprivPath?: string | null;
}

export class ShellPrivilegeDropError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShellPrivilegeDropError';
  }
}

function readEnvCI(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  let found: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== upper || value === undefined) continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (found !== undefined && found !== trimmed) {
      throw new ShellPrivilegeDropError(`Conflicting values for ${name}.`);
    }
    found = trimmed;
  }
  return found;
}

function parsePositiveId(name: string, raw: string): number {
  if (!POSITIVE_INT_RE.test(raw)) {
    throw new ShellPrivilegeDropError(
      `Invalid ${name}="${raw}": must be a positive base-10 integer.`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_POSITIVE_ID) {
    throw new ShellPrivilegeDropError(
      `Invalid ${name}="${raw}": exceeds 32-bit signed integer limit.`,
    );
  }
  return value;
}

export function parseShellPrivilegeDropConfig(
  env: NodeJS.ProcessEnv = process.env,
): ShellPrivilegeDropConfig | null {
  const rawUid = readEnvCI(env, SHELL_UID_ENV);
  const rawGid = readEnvCI(env, SHELL_GID_ENV);
  if (rawUid === undefined && rawGid === undefined) return null;
  if (rawUid === undefined || rawGid === undefined) {
    throw new ShellPrivilegeDropError(
      `${SHELL_UID_ENV} and ${SHELL_GID_ENV} must both be set.`,
    );
  }
  return {
    uid: parsePositiveId(SHELL_UID_ENV, rawUid),
    gid: parsePositiveId(SHELL_GID_ENV, rawGid),
  };
}

function stripOperatorEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(copy)) {
    if (OPERATOR_ENV_KEYS.has(key.toUpperCase())) {
      delete copy[key];
    }
  }
  return copy;
}

function resolveSetpriv(override?: string | null): string {
  if (override !== undefined) {
    if (!override) {
      throw new ShellPrivilegeDropError(
        `Cannot apply ${SHELL_UID_ENV}/${SHELL_GID_ENV}: setpriv not found.`,
      );
    }
    return override;
  }
  for (const candidate of SETPRIV_CANDIDATES) {
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  throw new ShellPrivilegeDropError(
    `Cannot apply ${SHELL_UID_ENV}/${SHELL_GID_ENV}: executable setpriv not found in /usr/bin/setpriv or /bin/setpriv.`,
  );
}

export function applyShellPrivilegeDrop(
  launch: ShellPrivilegeDropLaunch,
  deps: ShellPrivilegeDropDeps = {},
): { executable: string; args: string[]; env: NodeJS.ProcessEnv } {
  const config = parseShellPrivilegeDropConfig(launch.env);
  if (!config) {
    return {
      executable: launch.executable,
      args: launch.args,
      env: launch.env,
    };
  }
  const platform = deps.platform ?? os.platform();
  if (platform !== 'linux') {
    throw new ShellPrivilegeDropError(
      `${SHELL_UID_ENV}/${SHELL_GID_ENV} is only supported on Linux (got ${platform}).`,
    );
  }

  const getuid = deps.getuid ?? process.getuid;
  const getgid = deps.getgid ?? process.getgid;
  const geteuid = deps.geteuid ?? (deps.getuid ? deps.getuid : process.geteuid);
  const getegid = deps.getegid ?? (deps.getgid ? deps.getgid : process.getegid);
  if (!getuid || !getgid || !geteuid || !getegid) {
    throw new ShellPrivilegeDropError(
      'Unable to inspect process UID/GID on this platform.',
    );
  }

  const uid = getuid();
  const gid = getgid();
  const euid = geteuid();
  const egid = getegid();

  if (
    uid === config.uid &&
    euid === config.uid &&
    gid === config.gid &&
    egid === config.gid
  ) {
    const setpriv = resolveSetpriv(deps.setprivPath);
    return {
      executable: setpriv,
      args: ['--no-new-privs', '--', launch.executable, ...launch.args],
      env: stripOperatorEnv(launch.env),
    };
  }

  if (euid !== 0) {
    throw new ShellPrivilegeDropError(
      `Cannot drop to ${config.uid}:${config.gid} while running as non-root ${uid}:${gid} (euid ${euid}).`,
    );
  }

  const setpriv = resolveSetpriv(deps.setprivPath);
  // ponytail: set HOME=cwd and numeric USER/LOGNAME instead of hand-parsing /etc/passwd.
  const childEnv = stripOperatorEnv(launch.env);
  childEnv['HOME'] = launch.cwd;
  childEnv['USER'] = String(config.uid);
  childEnv['LOGNAME'] = String(config.uid);

  return {
    executable: setpriv,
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
    env: childEnv,
  };
}
