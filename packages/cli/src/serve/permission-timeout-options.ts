/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeOptions } from './types.js';

export type ServePermissionTimeoutOptions = Pick<
  ServeOptions,
  'permissionResponseTimeoutMs' | 'unattachedPermissionTimeoutMs'
>;

export function validateServePermissionTimeoutOptions(
  opts: ServePermissionTimeoutOptions,
): void {
  if (opts.permissionResponseTimeoutMs !== undefined) {
    if (
      !Number.isFinite(opts.permissionResponseTimeoutMs) ||
      !Number.isInteger(opts.permissionResponseTimeoutMs) ||
      opts.permissionResponseTimeoutMs < 0
    ) {
      throw new TypeError(
        `Invalid permissionResponseTimeoutMs: ${opts.permissionResponseTimeoutMs}. Must be a non-negative integer (milliseconds, 0 = disabled / wait forever).`,
      );
    }
  }
  if (opts.unattachedPermissionTimeoutMs !== undefined) {
    if (
      !Number.isFinite(opts.unattachedPermissionTimeoutMs) ||
      !Number.isInteger(opts.unattachedPermissionTimeoutMs) ||
      opts.unattachedPermissionTimeoutMs < 0
    ) {
      throw new TypeError(
        `Invalid unattachedPermissionTimeoutMs: ${opts.unattachedPermissionTimeoutMs}. Must be a non-negative integer (milliseconds, 0 = disabled / wait for a person).`,
      );
    }
  }
}

export function pickBridgePermissionTimeoutOptions(
  opts: ServePermissionTimeoutOptions,
): ServePermissionTimeoutOptions {
  return {
    ...(opts.permissionResponseTimeoutMs !== undefined
      ? { permissionResponseTimeoutMs: opts.permissionResponseTimeoutMs }
      : {}),
    ...(opts.unattachedPermissionTimeoutMs !== undefined
      ? { unattachedPermissionTimeoutMs: opts.unattachedPermissionTimeoutMs }
      : {}),
  };
}
