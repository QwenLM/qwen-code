/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellComposerTag } from '../customization';
import {
  type ComposerReferenceDraft,
  type InlineTagPlacement,
  hoistInlineDraftReferences,
  isValidComposerTag,
} from '../utils/composerTag';
import { isCodexTag, normalizeDraftTags } from './composer-codex-tags';
import { findComposerDraftSession } from './composer-draft-session';

export type DraftReferenceRange = Pick<InlineTagPlacement, 'start' | 'end'>;

export type StoredComposerReferenceDraft = ComposerReferenceDraft & {
  customInlineRanges?: DraftReferenceRange[];
};

export const REFERENCE_DRAFT_PREFIX = '\0qwen-file-draft:1:';

export function hasCodexReference(draft: ComposerReferenceDraft): boolean {
  return (
    draft.tags.some(isCodexTag) ||
    draft.inlineTags.some(({ tag }) => isCodexTag(tag))
  );
}

export function restorableDraftTags(
  draft: ComposerReferenceDraft,
  persistFileReferences: boolean,
): WebShellComposerTag[] {
  const allowFiles = persistFileReferences || hasCodexReference(draft);
  return draft.tags.filter(
    (tag) => isCodexTag(tag) || (allowFiles && tag.kind === 'file'),
  );
}

export function loadComposerDraftData(
  storageKey: string | undefined,
  moveInlineToTop = false,
  persistFileReferences = false,
): StoredComposerReferenceDraft | null {
  if (!storageKey) return null;
  const tune = (draft: StoredComposerReferenceDraft) =>
    moveInlineToTop
      ? hoistInlineDraftReferences(
          draft,
          persistFileReferences || hasCodexReference(draft),
        )
      : draft;
  const shared = findComposerDraftSession(storageKey)?.content;
  if (shared) return tune(shared);
  try {
    const text = localStorage.getItem(storageKey);
    if (text === null) return null;
    if (text.startsWith(REFERENCE_DRAFT_PREFIX)) {
      const saved = JSON.parse(text.slice(REFERENCE_DRAFT_PREFIX.length));
      if (
        typeof saved.text === 'string' &&
        Array.isArray(saved.inlineTags) &&
        saved.inlineTags.every(
          (placement: InlineTagPlacement) =>
            placement &&
            Number.isInteger(placement.start) &&
            Number.isInteger(placement.end) &&
            isValidComposerTag(placement.tag),
        ) &&
        Array.isArray(saved.tags) &&
        saved.tags.every(isValidComposerTag)
      ) {
        return tune({
          ...saved,
          ...normalizeDraftTags({
            inlineTags: saved.inlineTags as InlineTagPlacement[],
            tags: saved.tags as WebShellComposerTag[],
          }),
        });
      }
    }
    return tune({ text, inlineTags: [], tags: [] });
  } catch {
    return null;
  }
}
