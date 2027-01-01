/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface PersonalWorkerResources {
  readonly arch?: string;
  readonly cpuCount?: number;
  readonly cpuPercent?: number;
  readonly totalMemoryBytes?: number;
  readonly availableMemoryBytes?: number;
  readonly singleRootFreeBytes?: number;
  readonly sampledAt?: string;
}

function bytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function normalizeResources(
  value: unknown,
): PersonalWorkerResources | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const {
    arch,
    cpuCount,
    cpuPercent,
    totalMemoryBytes,
    availableMemoryBytes,
    singleRootFreeBytes,
    sampledAt,
  } = value as Record<string, unknown>;
  return {
    ...(typeof arch === 'string' && /^[a-z0-9_]{1,16}$/.test(arch) && { arch }),
    ...(typeof cpuCount === 'number' &&
      Number.isInteger(cpuCount) &&
      cpuCount > 0 &&
      cpuCount <= 65536 && { cpuCount }),
    ...(typeof cpuPercent === 'number' &&
      cpuPercent >= 0 &&
      cpuPercent <= 100 && { cpuPercent }),
    ...(bytes(totalMemoryBytes) &&
      totalMemoryBytes > 0 && { totalMemoryBytes }),
    ...(bytes(availableMemoryBytes) &&
      (!bytes(totalMemoryBytes) ||
        availableMemoryBytes <= totalMemoryBytes) && { availableMemoryBytes }),
    ...(bytes(singleRootFreeBytes) && { singleRootFreeBytes }),
    ...(typeof sampledAt === 'string' &&
      Number.isFinite(Date.parse(sampledAt)) && { sampledAt }),
  };
}

export function normalizeDirectoryProbe(result: Record<string, unknown>) {
  const { exists, isDirectory, allowed, canonicalPath, reason, diskFreeBytes } =
    result;
  return {
    exists: exists === true,
    isDirectory: isDirectory === true,
    allowed: allowed === true,
    ...(typeof canonicalPath === 'string' && { canonicalPath }),
    ...(typeof reason === 'string' && { reason }),
    ...(exists === true &&
      isDirectory === true &&
      allowed === true &&
      bytes(diskFreeBytes) && { diskFreeBytes }),
  };
}
