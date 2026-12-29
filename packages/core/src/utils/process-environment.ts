/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Read a single own entry using Windows environment name matching. */
export function readOwnEnvironmentEntry<T>(
  env: Readonly<Record<string, T>> | undefined,
  name: string,
): T | undefined {
  if (!env) return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  if (process.platform !== 'win32') return undefined;
  const canonical = name.toUpperCase();
  const key = Object.keys(env).find(
    (entry) => entry.toUpperCase() === canonical,
  );
  return key === undefined ? undefined : env[key];
}
