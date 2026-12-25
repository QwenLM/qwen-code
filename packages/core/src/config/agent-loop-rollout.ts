/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function resolveStreamingToolDispatch(
  setting: boolean | undefined,
): boolean {
  const rawEnv =
    process.env['QWEN_CODE_ENABLE_STREAMING_TOOL_DISPATCH']?.trim();
  if (rawEnv === '1') return true;
  if (rawEnv === '0') return false;
  return setting === true;
}
