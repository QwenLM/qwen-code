/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { valid } from 'semver';

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;

export interface ManagedRuntimeTarget {
  runtimeVersion: string;
  serverSha256?: string;
}

export function readManagedRuntimeTarget(
  manifest: unknown,
  fallbackVersion: string,
): ManagedRuntimeTarget {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { runtimeVersion: fallbackVersion };
  }
  const record = manifest as Record<string, unknown>;
  const rawVersion = record['managedRuntimeVersion'];
  let runtimeVersion = fallbackVersion;
  if (rawVersion !== undefined && rawVersion !== null) {
    if (
      typeof rawVersion !== 'string' ||
      rawVersion.length === 0 ||
      rawVersion.length > 128 ||
      valid(rawVersion) !== rawVersion
    ) {
      throw new Error('Target CLI has an invalid managed runtime version.');
    }
    runtimeVersion = rawVersion;
  } else if (
    typeof fallbackVersion !== 'string' ||
    fallbackVersion.length === 0 ||
    fallbackVersion.length > 128 ||
    valid(fallbackVersion) !== fallbackVersion
  ) {
    throw new Error('Target CLI has an invalid managed runtime version.');
  }
  const rawSha256 = record['managedRuntimeServerSha256'];
  if (rawSha256 === undefined || rawSha256 === null) {
    return { runtimeVersion };
  }
  if (
    typeof rawSha256 !== 'string' ||
    !SHA256_HEX_PATTERN.test(rawSha256) ||
    rawVersion === undefined ||
    rawVersion === null
  ) {
    throw new Error(
      'Target CLI has an invalid managed runtime server checksum.',
    );
  }
  return { runtimeVersion, serverSha256: rawSha256 };
}
