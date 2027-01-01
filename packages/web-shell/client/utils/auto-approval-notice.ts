/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from './random-uuid.js';

export function shouldShowAutoApprovalNotice(
  previousMode: string | undefined,
  nextMode: string,
  planMode: boolean,
): boolean {
  return !planMode && nextMode === 'auto' && previousMode !== 'auto';
}

export function buildAutoApprovalNoticeEvent(text: string): {
  type: 'status';
  promptId: string;
  text: string;
} {
  return {
    type: 'status',
    promptId: `local-command:${randomUUID()}`,
    text,
  };
}
