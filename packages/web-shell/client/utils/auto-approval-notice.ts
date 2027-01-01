/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from './random-uuid';

interface AutoApprovalNoticeAction {
  type: 'status';
  promptId: string;
  text: string;
  clearActiveText: false;
}

export function dispatchAutoApprovalNotice(
  dispatch: (actions: AutoApprovalNoticeAction[]) => void,
  text: string,
) {
  dispatch([
    {
      type: 'status',
      promptId: `local-command:${randomUUID()}`,
      text,
      clearActiveText: false,
    },
  ]);
}

export function shouldShowAutoApprovalNotice(
  previousMode: string | undefined,
  nextMode: string,
  planMode: boolean,
): boolean {
  return !planMode && nextMode === 'auto' && previousMode !== 'auto';
}
