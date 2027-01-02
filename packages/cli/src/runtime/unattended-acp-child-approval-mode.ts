/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The daemon and the ACP session share one resolver. Serve cannot import CLI,
// so the implementation lives in the serve package and this path re-exports it.
export {
  resolveUnattendedAcpChildApprovalMode,
  tryParseApprovalModePin,
  type ResolveUnattendedAcpChildApprovalModeOptions,
} from '@qwen-code/serve/runtime/unattended-acp-child-approval-mode.js';
