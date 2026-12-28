/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  IDLE_HOOK_EVENTS,
  type ServeHookHealthStatus,
  type ServeHookSource,
} from '@qwen-code/acp-bridge/status';

export function hookFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function hookBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function hookShell(value: unknown): 'bash' | 'powershell' | undefined {
  return value === 'bash' || value === 'powershell' ? value : undefined;
}

export function hookSource(value: unknown): ServeHookSource {
  return value === 'project' ||
    value === 'user' ||
    value === 'system' ||
    value === 'extensions' ||
    value === 'session'
    ? value
    : 'session';
}

export function hookEventName(value: unknown): string {
  return typeof value === 'string' && Object.hasOwn(IDLE_HOOK_EVENTS, value)
    ? value
    : 'unknown';
}

const healthStatuses = new Set(['ok', 'warning', 'broken']);
const healthCodes = new Set([
  'missing_executable',
  'missing_script',
  'platform_path_mismatch',
  'legacy_ms_timeout',
]);

export function sanitizeHookHealthForWire(
  health: ServeHookHealthStatus | undefined,
  preserveMessage: boolean,
): ServeHookHealthStatus | undefined {
  if (!health || !healthStatuses.has(health.status)) return undefined;
  const codeIsKnown = health.code === undefined || healthCodes.has(health.code);
  const code = codeIsKnown ? health.code : undefined;
  const message =
    codeIsKnown &&
    typeof health.message === 'string' &&
    (preserveMessage || code === 'legacy_ms_timeout')
      ? health.message
      : undefined;
  return {
    status: health.status,
    ...(code ? { code } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}
