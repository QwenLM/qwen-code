/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalSecretEnvVar } from '@qwen-code/qwen-code-core/utils/sanitize-child-env.js';
import { isLoaderEnvKey } from '@qwen-code/settings/config/shared-env-keys.js';

export const MANAGED_RUNTIME_PASSTHROUGH_ENV =
  'QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV';

export const MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS = 64;

const MAX_ENV_KEY_LENGTH = 128;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const BASE_INHERITED_ENV_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
] as const;

// Reserved keys governed directly by managedExtensionEnvironment or extension
// hydration; operator pass-through must not claim or override them.
const RESERVED_PASSTHROUGH_ENV_KEYS = new Set([
  'PYTHONDONTWRITEBYTECODE',
  'HOME',
  'USERPROFILE',
  'QWEN_EXTENSION_ROOT',
  'CLAUDE_PLUGIN_ROOT',
  'EXTENSIONPATH',
  'QWEN_HOME',
  'QWEN_DIR',
]);

// Internal Qwen runtime/broker/harness/daemon namespaces that must never be
// forwarded into managed extension children.
const BLOCKED_PASSTHROUGH_ENV_PREFIXES = [
  'QWEN_MANAGED_',
  'QWEN_HOSTED_',
  'QWEN_RUNTIME_',
  'QWEN_SERVER_',
  'QWEN_DAEMON_',
  'QWEN_CODE_',
  'QWEN_OAUTH_',
] as const;

// Non-secret pass-through excludes credential-bearing and model-key variables.
const SENSITIVE_PASSTHROUGH_ENV_SUFFIX =
  /(?:^|_)(?:API_KEY|ACCESS_KEY|ACCESS_KEY_ID|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|AUTH_TOKEN|BEARER)$/;

export interface ManagedExtensionEnvironmentOptions {
  readonly preserveHome?: boolean;
  readonly passthroughEnv?: readonly string[];
}

export function isAllowedManagedExtensionPassthroughEnvKey(
  key: string,
): boolean {
  if (
    key.length === 0 ||
    key.length > MAX_ENV_KEY_LENGTH ||
    !ENV_KEY_PATTERN.test(key)
  ) {
    return false;
  }
  const upper = key.toUpperCase();
  if (RESERVED_PASSTHROUGH_ENV_KEYS.has(upper)) return false;
  if (isInternalSecretEnvVar(key) || isLoaderEnvKey(key)) return false;
  if (
    BLOCKED_PASSTHROUGH_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  ) {
    return false;
  }
  if (SENSITIVE_PASSTHROUGH_ENV_SUFFIX.test(upper)) return false;
  return true;
}

export function parseManagedExtensionPassthroughEnv(
  rawValues: readonly string[],
): readonly string[] | undefined {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    for (const part of trimmed.split(',')) {
      const key = part.trim();
      if (!isAllowedManagedExtensionPassthroughEnvKey(key)) {
        return undefined;
      }
      if (!seen.has(key)) {
        seen.add(key);
        if (keys.length >= MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS) {
          return undefined;
        }
        keys.push(key);
      }
    }
  }
  return Object.freeze(keys);
}

export function resolveManagedExtensionPassthroughEnv(
  cliPassthroughEnv: readonly string[] | undefined,
  envValue: string | undefined,
): readonly string[] | undefined {
  const rawSources: string[] = [];
  if (cliPassthroughEnv && cliPassthroughEnv.length > 0) {
    rawSources.push(...cliPassthroughEnv);
  }
  if (envValue !== undefined && envValue.trim() !== '') {
    rawSources.push(envValue);
  }
  if (rawSources.length === 0) return undefined;
  const parsed = parseManagedExtensionPassthroughEnv(rawSources);
  if (!parsed) {
    throw new Error(
      'Managed Runtime worker passthrough environment allowlist is invalid.',
    );
  }
  return parsed;
}

export function managedExtensionEnvironment(
  inherited: NodeJS.ProcessEnv,
  directory: string,
  extension: Readonly<Record<string, string>> = {},
  options?: ManagedExtensionEnvironmentOptions,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of BASE_INHERITED_ENV_KEYS) {
    if (!Object.hasOwn(inherited, key)) continue;
    const value = inherited[key];
    if (typeof value === 'string') environment[key] = value;
  }
  if (options?.passthroughEnv) {
    let added = 0;
    const seen = new Set<string>();
    for (const key of options.passthroughEnv) {
      if (seen.has(key) || !isAllowedManagedExtensionPassthroughEnvKey(key)) {
        continue;
      }
      seen.add(key);
      if (added >= MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS) break;
      added++;
      if (!Object.hasOwn(inherited, key)) continue;
      const value = inherited[key];
      if (typeof value === 'string') environment[key] = value;
    }
  }
  const home = options?.preserveHome
    ? inherited['HOME'] || directory
    : directory;
  const userProfile = options?.preserveHome
    ? inherited['USERPROFILE'] || inherited['HOME'] || directory
    : directory;
  return {
    ...environment,
    HOME: home,
    USERPROFILE: userProfile,
    ...extension,
    // Package assets are immutable. Python imports must not add __pycache__
    // entries that invalidate the package before the next tool invocation, so
    // this name is reserved and every call site is pinned to `1`.
    PYTHONDONTWRITEBYTECODE: '1',
  };
}
