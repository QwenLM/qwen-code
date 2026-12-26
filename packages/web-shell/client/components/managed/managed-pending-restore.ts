/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import type { PromptFile, PromptImage } from '../../adapters/promptTypes';
import type {
  ComposerSubmitCommit,
  ComposerSubmitMetadata,
  EditorHandle,
} from '../../hooks/useComposerCore';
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

export function useRestorePendingDraft(
  pendingHere: PendingPrompt | undefined,
  canRestore: boolean,
  composerRef: MutableRefObject<EditorHandle | null>,
  setText: (text: string) => void,
) {
  const restoredKeyRef = useRef<string | undefined>(undefined);
  const restorePendingDraft = useCallback(
    (current: PendingPrompt) => {
      setText(restoreManagedPendingDraft(composerRef.current, current));
    },
    [composerRef, setText],
  );
  useEffect(() => {
    if (!pendingHere) {
      restoredKeyRef.current = undefined;
      return;
    }
    if (
      !canRestore ||
      !composerRef.current ||
      restoredKeyRef.current === pendingHere.idempotencyKey
    ) {
      return;
    }
    restoredKeyRef.current = pendingHere.idempotencyKey;
    restorePendingDraft(pendingHere);
  }, [pendingHere, canRestore, composerRef, restorePendingDraft]);
  return restorePendingDraft;
}
