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
  validDraftReferences,
} from '../utils/composerTag';
import {
  hasCodexReference,
  isCodexTag,
  isPreviewSelectionTag,
  normalizeDraftTags,
} from './composer-codex-tags';
import {
  loadComposerDraftData,
  restorableDraftTags,
  type StoredComposerReferenceDraft,
} from './composer-draft-storage';
import {
  hasPreviewSource,
  hasPreviewTag,
  keepPreviewTags,
  withoutPreviewTags,
} from '../utils/preview-selection-tag';

export {
  hasCodexReference,
  hasPreviewSource,
  hasPreviewTag,
  isCodexTag,
  isPreviewSelectionTag,
  keepPreviewTags,
  normalizeDraftTags,
  restorableDraftTags,
  withoutPreviewTags,
};

export function draftFileReferences(draft: ComposerReferenceDraft) {
  return validDraftReferences(draft, true, hasCodexReference(draft), true);
}

export function draftInlineReferences(
  draft: StoredComposerReferenceDraft,
  persistFileReferences: boolean,
  allowCustom = false,
) {
  const codex = hasCodexReference(draft);
  return validDraftReferences(
    draft,
    persistFileReferences || codex,
    allowCustom || codex,
    true,
  );
}

export function loadDraftForEdit(
  storageKey: string | undefined,
  persistFileReferences: boolean,
): StoredComposerReferenceDraft | null {
  return loadComposerDraftData(storageKey, false, persistFileReferences);
}

export function restorableComposerDraftTags(
  storageKey: string | undefined,
  moveInlineToTop: boolean,
  persistFileReferences: boolean,
): WebShellComposerTag[] {
  const stored = loadComposerDraftData(
    storageKey,
    moveInlineToTop,
    persistFileReferences,
  );
  return stored ? restorableDraftTags(stored, persistFileReferences) : [];
}

export function hoistDraftForTouch<T extends StoredComposerReferenceDraft>(
  draft: T,
  persistFileReferences: boolean,
): T {
  return {
    ...draft,
    ...hoistInlineDraftReferences(
      draft,
      persistFileReferences || hasCodexReference(draft),
      hasCodexReference(draft),
    ),
  };
}

export function nextDraftTags(
  carryCurrentDraft: boolean,
  currentTags: WebShellComposerTag[],
  stored: StoredComposerReferenceDraft | null,
  persistFileReferences: boolean,
): WebShellComposerTag[] {
  if (carryCurrentDraft) return currentTags;
  return stored ? restorableDraftTags(stored, persistFileReferences) : [];
}

export function composerSubmissionCodexTags(
  tags: readonly WebShellComposerTag[],
  inlineTags: readonly InlineTagPlacement[],
): WebShellComposerTag[] | undefined {
  const selected = [...tags, ...inlineTags.map(({ tag }) => tag)];
  return selected.some(isCodexTag) ? selected : undefined;
}

export function isCustomDraftInlineTag(tag: WebShellComposerTag): boolean {
  return tag.kind !== 'file' && !isCodexTag(tag);
}
