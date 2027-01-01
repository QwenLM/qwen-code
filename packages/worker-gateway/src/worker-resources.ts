/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkerResourceSnapshot } from './types.js';

function bytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function directorySpace(body: Record<string, unknown>) {
  const diskFreeBytes = body['diskFreeBytes'];
  return body['allowed'] === true &&
    body['exists'] === true &&
    body['isDirectory'] === true &&
    bytes(diskFreeBytes)
    ? { diskFreeBytes }
    : {};
}

export function sanitizeResources(
  value: unknown,
  rootCount: number,
  now: number,
): WorkerResourceSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const {
    arch,
    cpuCount,
    cpuPercent,
    totalMemoryBytes,
    availableMemoryBytes,
    singleRootFreeBytes,
  } = value as Record<string, unknown>;
  const fields = {
    ...(typeof arch === 'string' &&
      /^(arm|arm64|ia32|loong64|mips|mipsel|ppc|ppc64|riscv64|s390|s390x|x64)$/.test(
        arch,
      ) && { arch }),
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
    ...(rootCount === 1 &&
      bytes(singleRootFreeBytes) && { singleRootFreeBytes }),
  };
  return Object.keys(fields).length
    ? { ...fields, sampledAt: new Date(now).toISOString() }
    : undefined;
}
