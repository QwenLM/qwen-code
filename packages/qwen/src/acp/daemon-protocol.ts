/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Private values and environment variables shared with `qwen serve` that
// @qwen-code/acp-protocol does not define yet. The `_meta` keys come from
// @qwen-code/acp-protocol/child/meta-keys.js.
export const CHANNEL_LIVENESS_VERSION = 1;
export const TOOL_GUARD_REQUIRED_VALUE = 'required-v1';

export const PRIVATE_PARENT_CAPABILITY_ENV = 'QWEN_CODE_PRIVATE_ACP_CAPABILITY';
export const TOOL_GUARD_ENV = 'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD';
export const TOOL_GUARD_PROVIDER_ENV =
  'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER';
