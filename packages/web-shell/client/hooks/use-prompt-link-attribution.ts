/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useRef } from 'react';
import type { PromptLinkFillMarker } from '../utils/prompt-link-fill';

export interface PromptLinkDraftAttribution {
  readonly linkId: string;
  readonly appliedText: string;
  readonly fillToken: string;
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
  reconcileFillMarkers(markers: readonly PromptLinkFillMarker[]): void;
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

interface PromptLinkAttributionEntry {
  attribution: PromptLinkDraftAttribution;
  token: string;
  active: boolean;
}

export function usePromptLinkAttribution(): PromptLinkAttributionController {
  const entriesRef = useRef<PromptLinkAttributionEntry[]>([]);
  const lastResolvedRef = useRef<{
    entries: PromptLinkAttributionEntry[];
    linkId: string;
  } | null>(null);

  const arm = useCallback((attribution: PromptLinkDraftAttribution) => {
    entriesRef.current.push({
      attribution,
      token: attribution.fillToken,
      active: true,
    });
  }, []);

  const clear = useCallback(() => {
    entriesRef.current = [];
    lastResolvedRef.current = null;
  }, []);

  const reconcileFillMarkers = useCallback(
    (markers: readonly PromptLinkFillMarker[]) => {
      for (const marker of markers) {
        for (let i = entriesRef.current.length - 1; i >= 0; i -= 1) {
          const entry = entriesRef.current[i]!;
          if (entry.token === marker.token) {
            entry.active = marker.active;
            break;
          }
        }
      }
    },
    [],
  );

  const resolve = useCallback(
    (submittedText: string, current: PromptLinkSubmitTarget) => {
      const entries = entriesRef.current;
      let active: PromptLinkDraftAttribution | null = null;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]!;
        if (entry.active) {
          active = entry.attribution;
          break;
        }
      }
      const resolved = resolvePromptLinkAttribution(
        active,
        submittedText,
        current,
      );
      if (entries.length > 0) {
        lastResolvedRef.current = resolved
          ? {
              entries: entries.map((entry) => ({ ...entry })),
              linkId: resolved.promptLinkId,
            }
          : null;
      }
      entriesRef.current = [];
      return resolved;
    },
    [],
  );

  const restoreResolved = useCallback((linkId: string | undefined) => {
    if (
      linkId &&
      entriesRef.current.length === 0 &&
      lastResolvedRef.current?.linkId === linkId
    ) {
      entriesRef.current = lastResolvedRef.current.entries.map((entry) => ({
        ...entry,
      }));
      lastResolvedRef.current = null;
    }
  }, []);

  return useMemo(
    () => ({
      arm,
      clear,
      reconcileFillMarkers,
      resolve,
      restoreResolved,
    }),
    [arm, clear, reconcileFillMarkers, resolve, restoreResolved],
  );
}
