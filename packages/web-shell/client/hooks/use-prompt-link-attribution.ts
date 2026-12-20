/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useRef } from 'react';

export interface PromptLinkDraftAttribution {
  readonly linkId: string;
  readonly appliedText: string;
  readonly sourceVersion: number;
  readonly sessionId?: string;
  readonly cwd: string;
}

export interface PromptLinkSubmissionMeta {
  readonly promptLinkId: string;
  readonly promptLinkEdited: boolean;
}

export interface PromptLinkSubmitTarget {
  readonly sourceVersion: number;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly workspaceCwd?: string;
}

export interface PromptLinkAttributionController {
  arm(attribution: PromptLinkDraftAttribution): void;
  clear(): void;
  clearIfMatches(linkId: string | undefined): void;
  resolveForSubmit(
    submittedText: string,
    current: PromptLinkSubmitTarget,
  ): PromptLinkSubmissionMeta | undefined;
}

export function resolvePromptLinkAttribution(
  attribution: PromptLinkDraftAttribution | null,
  submittedText: string,
  current: PromptLinkSubmitTarget,
): PromptLinkSubmissionMeta | undefined {
  if (!attribution) return undefined;
  const trimmed = submittedText.trim();
  if (!trimmed) return undefined;
  if (current.sourceVersion !== attribution.sourceVersion) return undefined;
  const currentCwd = current.cwd ?? current.workspaceCwd;
  if (currentCwd !== attribution.cwd) return undefined;
  if (
    attribution.sessionId !== undefined &&
    current.sessionId !== attribution.sessionId
  ) {
    return undefined;
  }
  return {
    promptLinkId: attribution.linkId,
    promptLinkEdited: trimmed !== attribution.appliedText.trim(),
  };
}

export function usePromptLinkAttribution(): PromptLinkAttributionController {
  const ref = useRef<PromptLinkDraftAttribution | null>(null);

  const arm = useCallback((attribution: PromptLinkDraftAttribution) => {
    ref.current = attribution;
  }, []);

  const clear = useCallback(() => {
    ref.current = null;
  }, []);

  const clearIfMatches = useCallback((linkId: string | undefined) => {
    if (linkId && ref.current?.linkId === linkId) {
      ref.current = null;
    }
  }, []);

  const resolveForSubmit = useCallback(
    (submittedText: string, current: PromptLinkSubmitTarget) =>
      resolvePromptLinkAttribution(ref.current, submittedText, current),
    [],
  );

  return useMemo(
    () => ({ arm, clear, clearIfMatches, resolveForSubmit }),
    [arm, clear, clearIfMatches, resolveForSubmit],
  );
}
