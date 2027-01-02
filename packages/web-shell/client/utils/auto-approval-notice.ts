/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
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

export function useAutoNoticeRef(
  sessionId: string | undefined,
  currentMode: string | undefined,
) {
  const announcedRef = useRef(false);
  const sessionRef = useRef(sessionId);
  useEffect(() => {
    if (sessionRef.current !== sessionId) {
      sessionRef.current = sessionId;
      announcedRef.current = false;
    }
    if (currentMode === 'auto') {
      announcedRef.current = true;
    } else if (currentMode !== 'plan') {
      announcedRef.current = false;
    }
  }, [sessionId, currentMode]);
  return announcedRef;
}
