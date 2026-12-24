/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Private keys and values shared with `qwen serve`. They move to
// @qwen-code/acp-protocol once it defines them.
export const REQUESTED_SESSION_ID_META_KEY = 'qwen-code/sessionId';
export const PRIVATE_PARENT_CAPABILITY_META_KEY =
  'qwen-code/private-parent-capability';
export const CHANNEL_LIVENESS_META_KEY = 'qwen.daemon.channelLiveness';
export const CHANNEL_LIVENESS_VERSION = 1;
export const TOOL_GUARD_READY_META_KEY = 'qwen-code/external-tool-guard-ready';
export const TOOL_GUARD_REQUIRED_VALUE = 'required-v1';
export const MODE_UPDATE_NOTIFICATION = 'qwen/notify/session/mode-update';

export const PRIVATE_PARENT_CAPABILITY_ENV = 'QWEN_CODE_PRIVATE_ACP_CAPABILITY';
export const TOOL_GUARD_ENV = 'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD';
export const TOOL_GUARD_PROVIDER_ENV =
  'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER';
