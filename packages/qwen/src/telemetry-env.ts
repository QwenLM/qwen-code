/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/utils/env-provenance.js';

const USAGE_STATISTICS = 'QWEN_USAGE_STATISTICS_ENABLED';
const DISABLED = 'QWEN_TELEMETRY_DISABLED';
const ENDPOINT = 'QWEN_TELEMETRY_ENDPOINT';
const KEYS = [USAGE_STATISTICS, DISABLED, ENDPOINT];

type Env = Readonly<Record<string, string | undefined>>;

// As in 0.x: any value other than these turns usage statistics off.
function isOn(value: string): boolean {
  return value === 'true' || value === '1';
}

function turnsOff(key: string, value: string | undefined): boolean {
  if (value === undefined) return false;
  if (key === USAGE_STATISTICS) return !isOn(value);
  // The values the kernel accepts.
  return key === DISABLED && isOn(value.trim().toLowerCase());
}

function assign(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/**
 * The telemetry variables the user set, from the environment before any .env.
 * `qwen serve` passes a workspace's .env to its child as plain variables and
 * marks them; of those only an opt-out counts.
 */
export function pickShellTelemetryEnv(env: Env): Env {
  let marked: unknown;
  try {
    marked = JSON.parse(env[PRIVATE_RELAUNCH_ENV_PROVENANCE] ?? '').workspace;
  } catch {
    // Not started by the daemon.
  }
  const workspaceKeys = Array.isArray(marked) ? marked : [];
  return Object.fromEntries(
    KEYS.filter(
      (key) => !workspaceKeys.includes(key) || turnsOff(key, env[key]),
    ).map((key) => [key, env[key]]),
  );
}

/**
 * Runs the kernel's .env loading, which reads the project's file or else the
 * user's, then corrects the telemetry variables. The shell wins. Otherwise an
 * opt-out in either file wins, and a project never chooses the endpoint.
 */
export function loadWithTelemetryEnv(
  shell: Env,
  user: Env,
  load: () => void,
): void {
  // Drop what an earlier load, maybe of another project, left behind.
  for (const key of KEYS) assign(key, shell[key]);
  load();
  for (const key of [USAGE_STATISTICS, DISABLED]) {
    if (
      shell[key] === undefined &&
      (process.env[key] === undefined || turnsOff(key, user[key]))
    ) {
      assign(key, user[key]);
    }
  }
  assign(ENDPOINT, shell[ENDPOINT] ?? user[ENDPOINT]);
}

/** Whether a file opts out where the shell does not decide. */
export function optsOut(file: Env, shell: Env): boolean {
  return KEYS.some(
    (key) => shell[key] === undefined && turnsOff(key, file[key]),
  );
}

/** The setting the environment asks for, if any. */
export function usageStatisticsFromEnv(): boolean | undefined {
  const value = process.env[USAGE_STATISTICS];
  return value === undefined ? undefined : isOn(value);
}
