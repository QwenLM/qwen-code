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

  const arm = useCallback((attribution: PromptLinkDraftAttribution) => {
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
      const resolved = resolvePromptLinkAttribution(
        ref.current,
        submittedText,
        current,
      );
      ref.current = null;
      return resolved;
    },
    [],
  );

  return useMemo(
    () => ({ arm, clear, reconcileDraftText, resolve }),
    [arm, clear, reconcileDraftText, resolve],
  );
}
