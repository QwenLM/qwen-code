/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const MANAGED_LOCAL_ENV_EXCLUSIONS_ENV =
  'QWEN_MANAGED_LOCAL_EXCLUDED_ENV_KEYS';

export interface ManagedLocalEnvExclusions {
  readonly prefixes: readonly string[];
  readonly names: readonly string[];
}

export function serializeManagedLocalEnvExclusions(
  exclusions: ManagedLocalEnvExclusions,
): string {
  return JSON.stringify({
    prefixes: exclusions.prefixes.map((prefix) => prefix.toUpperCase()),
    names: [...exclusions.names],
  });
}

export function scrubManagedLocalEnvExclusions(
  env: NodeJS.ProcessEnv,
  isExcluded?: (name: string) => boolean,
): void {
  if (!isExcluded) return;
  for (const key of Object.keys(env)) {
    if (isExcluded(key)) delete env[key];
  }
}

export function readManagedLocalEnvExclusionsPredicate(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
): ((name: string) => boolean) | undefined {
  const raw = env[MANAGED_LOCAL_ENV_EXCLUSIONS_ENV];
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  const prefixes = Array.isArray(record['prefixes'])
    ? record['prefixes']
        .filter(
          (value): value is string =>
            typeof value === 'string' && value.length > 0,
        )
        .map((value) => value.toUpperCase())
    : [];
  const names = Array.isArray(record['names'])
    ? record['names'].filter(
        (value): value is string =>
          typeof value === 'string' && value.length > 0,
      )
    : [];
  if (prefixes.length === 0 && names.length === 0) return undefined;
  const upperNames = names.map((name) => name.toUpperCase());
  return (name: string) => {
    const normalized = name.replace(/\./g, '_').toUpperCase();
    if (prefixes.some((prefix) => normalized.startsWith(prefix))) return true;
    return platform === 'win32'
      ? upperNames.includes(name.toUpperCase())
      : names.includes(name);
  };
}
