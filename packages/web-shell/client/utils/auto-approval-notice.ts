/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function shouldShowAutoApprovalNotice(
  previousMode: string | undefined,
  nextMode: string,
  planMode: boolean,
): boolean {
  return !planMode && nextMode === 'auto' && previousMode !== 'auto';
}
