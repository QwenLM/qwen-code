/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
} from 'react';
import type { PromptFile, PromptImage } from '../../adapters/promptTypes';
import {
  clearComposerDraftIfMatches,
  type ComposerSubmitCommit,
  type ComposerSubmitMetadata,
  type EditorHandle,
} from '../../hooks/useComposerCore';
import { parseReplyQuotesFromMessage } from '../../utils/reply-quote';
import { restoreManagedPendingDraft } from './managed-input';
import type { PendingPrompt } from './managed-pending-prompt';

export type ManagedComposerSubmit = (
  overrideText?: string,
  commit?: ComposerSubmitCommit,
  images?: PromptImage[],
  files?: PromptFile[],
  metadata?: ComposerSubmitMetadata,
  options?: { retryTurn?: boolean },
) => void;

export function submitRetriedTurn(
  submit: ManagedComposerSubmit,
  text: string,
): void {
  submit(text, undefined, undefined, undefined, undefined, { retryTurn: true });
}

export function clearAcceptedManagedDraft(
  attempt: PendingPrompt,
  draftKey: string | undefined,
  editor: EditorHandle | null,
  selectedSessionId: string | undefined,
  setText: (text: string) => void,
): void {
  if (attempt.draftFromComposer === true) return;
  const drafts = [
    attempt.draftText ?? parseReplyQuotesFromMessage(attempt.text).body,
    attempt.text,
  ];
  for (const draft of drafts) {
    if (draft !== undefined) clearComposerDraftIfMatches(draftKey, draft);
  }
  if (
    selectedSessionId === attempt.sessionId &&
    editor &&
    drafts.includes(editor.getText())
  ) {
    editor.clear();
    editor.clearAttachments?.();
    setText('');
  }
}

export function restorePendingSnapshots(
  editor: EditorHandle | null,
  current: PendingPrompt,
) {
  if (!current.snapshots) return;
  editor?.addTags(
    current.snapshots.map(({ id, value, start, end }) => ({
      id,
      value,
      kind: 'table-selection',
      serialized: current.text.slice(start, end),
    })),
    { placement: 'top' },
  );
}

export function useRestorePendingDraft(
  pendingHere: PendingPrompt | undefined,
  canRestore: boolean,
  composerRef: MutableRefObject<EditorHandle | null>,
  setText: (text: string) => void,
  allowSnapshots = false,
) {
  const snapshotsAllowedRef = useRef(allowSnapshots);
  snapshotsAllowedRef.current = allowSnapshots;
  const restoredKeyRef = useRef<string | undefined>(undefined);
  const restorePendingDraft = useCallback(
    (
      current: PendingPrompt,
      includeSnapshots = snapshotsAllowedRef.current,
    ) => {
      setText(restoreManagedPendingDraft(composerRef.current, current));
      if (includeSnapshots) {
        restorePendingSnapshots(composerRef.current, current);
      }
    },
    [composerRef, setText],
  );
  useLayoutEffect(() => {
    if (!pendingHere) {
      restoredKeyRef.current = undefined;
      return;
    }
    if (!canRestore || !composerRef.current) return;
    // Queue support can arrive after the body. Replay chips before Retry paints.
    const key = JSON.stringify([
      pendingHere.idempotencyKey,
      Boolean(pendingHere.snapshots?.length && allowSnapshots),
    ]);
    if (restoredKeyRef.current === key) return;
    restoredKeyRef.current = key;
    restorePendingDraft(pendingHere);
  }, [
    pendingHere,
    canRestore,
    composerRef,
    allowSnapshots,
    restorePendingDraft,
  ]);
  return restorePendingDraft;
}
