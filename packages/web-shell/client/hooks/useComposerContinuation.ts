/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import type { WebShellComposerTag } from '../customization';

export interface ContinuationDraft {
  sessionId: string;
  cwd: string;
  text: string;
  reference: WebShellComposerTag;
  files: WebShellComposerTag[];
  prefilled: boolean;
}

export function useComposerContinuation(
  continuationDraft: ContinuationDraft | undefined,
  composerTags: WebShellComposerTag[],
  setComposerTags: (tags: WebShellComposerTag[]) => void,
  getText: () => string,
  setText: (text: string) => void,
) {
  const appliedContinuation = useRef<ContinuationDraft | undefined>(undefined);
  useEffect(() => {
    if (appliedContinuation.current === continuationDraft) return;
    appliedContinuation.current = continuationDraft;
    if (!continuationDraft) return;
    setComposerTags([continuationDraft.reference, ...continuationDraft.files]);
    setText(continuationDraft.text);
  }, [continuationDraft, setComposerTags, setText]);

  const previousTags = useRef(composerTags);
  useEffect(() => {
    const previous = previousTags.current;
    previousTags.current = composerTags;
    if (!continuationDraft?.prefilled) return;
    const sourceId = continuationDraft.reference.id;
    if (
      previous.some(({ id }) => id === sourceId) &&
      !composerTags.some(({ id }) => id === sourceId) &&
      getText() === continuationDraft.text
    )
      setText('');
  }, [composerTags, continuationDraft, getText, setText]);
}
