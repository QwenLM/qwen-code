/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type ChannelAttendance = 'human' | readonly string[];

export function isChannelAttendanceKeys(
  value: unknown,
): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (key: unknown) => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key),
    )
  );
}

export function readChannelAttendance(
  value: unknown,
): ChannelAttendance | undefined {
  return value === 'human' || isChannelAttendanceKeys(value)
    ? value
    : undefined;
}
