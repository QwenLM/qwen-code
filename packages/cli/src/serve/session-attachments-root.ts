/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  sessionAttachmentsRoots as resolveRoots,
  SESSION_ATTACHMENTS_ROOT_ENV,
} from '../runtime/session-attachments-root.js';

export {
  defaultSessionAttachmentsRoot,
  resolveConfiguredSessionAttachmentsRoot,
  SESSION_ATTACHMENTS_ROOT_ENV,
} from '../runtime/session-attachments-root.js';

export function sessionAttachmentsRoots(
  workspace: string,
  runtimeBaseDir: string,
) {
  return resolveRoots(
    workspace,
    runtimeBaseDir,
    process.env[SESSION_ATTACHMENTS_ROOT_ENV]?.trim(),
  );
}
