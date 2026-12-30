/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from './random-uuid';

export function shouldShowAutoApprovalNotice(
  previousMode: string | undefined,
  nextMode: string,
  planMode: boolean,
): boolean {
  return !planMode && nextMode === 'auto' && previousMode !== 'auto';
}

export function createAutoApprovalNotice(
  previousMode: string | undefined,
  nextMode: string,
  planMode: boolean,
  text: string,
): { promptId: string; text: string } | undefined {
  return shouldShowAutoApprovalNotice(previousMode, nextMode, planMode)
    ? { promptId: `local-command:${randomUUID()}`, text }
    : undefined;
}
