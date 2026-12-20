/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useRef } from 'react';

export interface PromptLinkDraftAttribution {
  readonly linkId: string;
  readonly appliedText: string;
  readonly previousDraft?: string;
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
  reconcileDraftText(text: string): void;
  resolve(
    submittedText: string,
    current: PromptLinkSubmitTarget,
  ): PromptLinkSubmissionMeta | undefined;
  restoreResolved(linkId: string | undefined): void;
}

function releasesDraftAttribution(
  attribution: PromptLinkDraftAttribution,
  trimmed: string,
): boolean {
  if (trimmed === '') return true;
  return (
    attribution.previousDraft !== undefined &&
    trimmed === attribution.previousDraft.trim() &&
    trimmed !== attribution.appliedText.trim()
  );
}

export function resolvePromptLinkAttribution(
  attribution: PromptLinkDraftAttribution | null,
  submittedText: string,
  current: PromptLinkSubmitTarget,
): PromptLinkSubmissionMeta | undefined {
  if (!attribution) return undefined;
  const trimmed = submittedText.trim();
  if (!trimmed || /^[!/]/.test(trimmed)) return undefined;
  if (current.sourceVersion !== attribution.sourceVersion) return undefined;
  const currentCwd = current.cwd ?? current.workspaceCwd;
  if (currentCwd !== attribution.cwd) return undefined;
  if (
    attribution.sessionId !== undefined &&
    current.sessionId !== attribution.sessionId
  ) {
    return undefined;
  }
  if (releasesDraftAttribution(attribution, trimmed)) return undefined;
  return {
    promptLinkId: attribution.linkId,
    promptLinkEdited: trimmed !== attribution.appliedText.trim(),
  };
}

export function usePromptLinkAttribution(): PromptLinkAttributionController {
  const ref = useRef<PromptLinkDraftAttribution | null>(null);
  const lastResolvedRef = useRef<{
    attribution: PromptLinkDraftAttribution;
    linkId: string;
  } | null>(null);

  const arm = useCallback((attribution: PromptLinkDraftAttribution) => {
    const previous = ref.current;
    if (
      previous &&
      previous.linkId === attribution.linkId &&
      previous.appliedText === attribution.appliedText &&
      previous.sourceVersion === attribution.sourceVersion &&
      previous.sessionId === attribution.sessionId &&
      previous.cwd === attribution.cwd &&
      previous.previousDraft !== undefined
    ) {
      ref.current = { ...attribution, previousDraft: previous.previousDraft };
      return;
    }
    ref.current = attribution;
  }, []);

  const clear = useCallback(() => {
    ref.current = null;
  }, []);

  const reconcileDraftText = useCallback((text: string) => {
    const attribution = ref.current;
    if (attribution && releasesDraftAttribution(attribution, text.trim())) {
      ref.current = null;
    }
  }, []);

  const resolve = useCallback(
    (submittedText: string, current: PromptLinkSubmitTarget) => {
      const attribution = ref.current;
      const resolved = resolvePromptLinkAttribution(
        attribution,
        submittedText,
        current,
      );
      if (attribution) {
        lastResolvedRef.current = resolved
          ? { attribution, linkId: resolved.promptLinkId }
          : null;
      }
      ref.current = null;
      return resolved;
    },
    [],
  );

  const restoreResolved = useCallback((linkId: string | undefined) => {
    if (
      linkId &&
      ref.current === null &&
      lastResolvedRef.current?.linkId === linkId
    ) {
      ref.current = lastResolvedRef.current.attribution;
      lastResolvedRef.current = null;
    }
  }, []);

  return useMemo(
    () => ({ arm, clear, reconcileDraftText, resolve, restoreResolved }),
    [arm, clear, reconcileDraftText, resolve, restoreResolved],
  );
}
