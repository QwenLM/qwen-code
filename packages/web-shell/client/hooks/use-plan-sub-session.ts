/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { useTranscriptStore } from '@qwen-code/web-shell/daemon-react-sdk';
import { requestToast } from '../components/ToastHost.js';
import { subscribeTranscriptStore } from './useAppTranscriptSummary.js';

interface PendingPlan {
  requestId: string;
  toolCallId: string;
  owner: { isCurrent(): boolean };
}

export function usePlanSubSession(
  store: ReturnType<typeof useTranscriptStore>,
  open: ((sessionId: string) => void) | undefined,
  failureMessage: string,
  toastScope: HTMLElement | null,
) {
  const [pending, setPending] = useState<PendingPlan | null>(null);
  useEffect(() => {
    if (!pending) return;
    if (!open || !pending.owner.isCurrent()) {
      setPending(null);
      return;
    }
    let settled = false;
    const check = () => {
      if (settled || !pending.owner.isCurrent()) return;
      const { blocks } = store.getSnapshot();
      for (let i = blocks.length - 1; i >= 0; i--) {
        const block = blocks[i];
        if (block.kind !== 'tool' || block.toolCallId !== pending.toolCallId)
          continue;
        if (block.status === 'pending' || block.status === 'in_progress')
          return;
        settled = true;
        setPending(null);
        const result = block.rawOutput as Record<string, unknown> | undefined;
        if (
          result?.type !== 'plan_summary' ||
          result.planApprovalId !== pending.requestId
        )
          return;
        if (
          block.status === 'completed' &&
          typeof result.childSessionId === 'string' &&
          result.childSessionId
        ) {
          open(result.childSessionId);
        } else {
          requestToast('error', failureMessage, toastScope);
        }
        return;
      }
    };
    const unsubscribe = subscribeTranscriptStore(store, check);
    // A fast dispatch can reach the transcript before the vote is acknowledged.
    check();
    return unsubscribe;
  }, [store, pending, open, failureMessage, toastScope]);
  return setPending;
}
