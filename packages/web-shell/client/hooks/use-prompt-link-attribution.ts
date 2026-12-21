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

export interface PromptLinkDraftChange {
  readonly previousText?: string;
  readonly historyEvent?: 'undo' | 'redo';
}

export interface PromptLinkAttributionController {
  arm(attribution: PromptLinkDraftAttribution): void;
  clear(): void;
  reconcileDraftText(text: string, change?: PromptLinkDraftChange): void;
  resolve(
    submittedText: string,
    current: PromptLinkSubmitTarget,
  ): PromptLinkSubmissionMeta | undefined;
  restoreResolved(linkId: string | undefined): void;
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
  return {
    promptLinkId: attribution.linkId,
    promptLinkEdited: trimmed !== attribution.appliedText.trim(),
  };
}

export function usePromptLinkAttribution(): PromptLinkAttributionController {
  const stackRef = useRef<PromptLinkDraftAttribution[]>([]);
  const redoGroupsRef = useRef<PromptLinkDraftAttribution[][]>([]);
  const lastResolvedRef = useRef<{
    stack: PromptLinkDraftAttribution[];
    linkId: string;
  } | null>(null);

  const arm = useCallback((attribution: PromptLinkDraftAttribution) => {
    stackRef.current.push(attribution);
    redoGroupsRef.current = [];
  }, []);

  const clear = useCallback(() => {
    stackRef.current = [];
    redoGroupsRef.current = [];
    lastResolvedRef.current = null;
  }, []);

  const reconcileDraftText = useCallback(
    (text: string, change?: PromptLinkDraftChange) => {
      const previousText = change?.previousText;
      if (change?.historyEvent === 'undo' && previousText !== undefined) {
        const stack = stackRef.current;
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          const entry = stack[i]!;
          const before = entry.previousDraft ?? '';
          if (
            entry.appliedText === previousText &&
            before === text &&
            before !== entry.appliedText
          ) {
            const popped = stack.splice(i);
            if (popped.length > 0) redoGroupsRef.current.push(popped);
            return;
          }
        }
        return;
      }
      if (change?.historyEvent === 'redo' && previousText !== undefined) {
        const groups = redoGroupsRef.current;
        const group = groups[groups.length - 1];
        if (!group || group.length === 0) return;
        const first = group[0]!;
        const last = group[group.length - 1]!;
        if (
          (first.previousDraft ?? '') === previousText &&
          last.appliedText === text
        ) {
          groups.pop();
          stackRef.current.push(...group);
        }
        return;
      }
      redoGroupsRef.current = [];
    },
    [],
  );

  const resolve = useCallback(
    (submittedText: string, current: PromptLinkSubmitTarget) => {
      const stack = stackRef.current;
      const active = stack[stack.length - 1] ?? null;
      const resolved = resolvePromptLinkAttribution(
        active,
        submittedText,
        current,
      );
      if (active) {
        lastResolvedRef.current = resolved
          ? { stack: [...stack], linkId: resolved.promptLinkId }
          : null;
      }
      stackRef.current = [];
      redoGroupsRef.current = [];
      return resolved;
    },
    [],
  );

  const restoreResolved = useCallback((linkId: string | undefined) => {
    if (
      linkId &&
      stackRef.current.length === 0 &&
      lastResolvedRef.current?.linkId === linkId
    ) {
      stackRef.current = [...lastResolvedRef.current.stack];
      redoGroupsRef.current = [];
      lastResolvedRef.current = null;
    }
  }, []);

  return useMemo(
    () => ({ arm, clear, reconcileDraftText, resolve, restoreResolved }),
    [arm, clear, reconcileDraftText, resolve, restoreResolved],
  );
}
