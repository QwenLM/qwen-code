/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InlineTagPlacement } from '../utils/composerTag';
import type { WebShellComposerTag } from '../customization';
import type { ComposerSubmitMetadata } from './composer-submission';

export function isCodexTag(tag: WebShellComposerTag): boolean {
  return tag.id === 'builtin:codex';
}

export function isPreviewSelectionTag(tag: WebShellComposerTag): boolean {
  return tag.kind === 'preview-selection';
}

/** Strip just the selected chip, keeping literal command arguments and other attachments. */
export function resolveCodexShellInput(
  submitted: string,
  text: string,
  metadata?: ComposerSubmitMetadata,
) {
  if (!metadata?.shellMode || !metadata.codexTags?.some(isCodexTag)) {
    return { text };
  }
  const prefixLength = submitted.length - text.length;
  const chip = metadata.inputAnnotations?.find(
    ({ reference, start, end }) =>
      reference?.id === 'builtin:codex' &&
      start > prefixLength &&
      submitted.slice(start, end) === '@codex',
  );
  if (!chip) {
    // Older composers serialize the top tag immediately after the bang.
    return { text: text.replace(/^!@codex(?=\s|$)/, '!') };
  }
  return {
    chip,
    text:
      text.slice(0, chip.start - prefixLength) +
      text.slice(chip.end - prefixLength),
  };
}

function normalizeStoredCodexTag(
  tag: WebShellComposerTag,
): WebShellComposerTag {
  const metadata =
    tag.metadata &&
    typeof tag.metadata === 'object' &&
    !Array.isArray(tag.metadata)
      ? (tag.metadata as Record<string, unknown>)
      : undefined;
  const sessionId = metadata?.['sessionId'];
  const cwd = metadata?.['cwd'];
  return {
    ...tag,
    metadata:
      typeof sessionId === 'string' && typeof cwd === 'string'
        ? { sessionId, cwd }
        : undefined,
  };
}

type DraftTags = {
  inlineTags: InlineTagPlacement[];
  tags: WebShellComposerTag[];
};

export function hasCodexReference(draft: DraftTags): boolean {
  return (
    draft.tags.some(isCodexTag) ||
    draft.inlineTags.some(({ tag }) => isCodexTag(tag))
  );
}

export function normalizeDraftTags(
  saved: DraftTags,
  persistFiles = true,
): DraftTags {
  const mixed = hasCodexReference(saved);
  function storedTag(
    tag: WebShellComposerTag,
  ): WebShellComposerTag | undefined {
    if (isCodexTag(tag)) return normalizeStoredCodexTag(tag);
    if (isPreviewSelectionTag(tag)) return tag;
    if (tag.kind === 'file' && persistFiles) return tag;
    if (!mixed) return undefined;
    // Keep the chip removable and the mixed selection invalid without storing its payload.
    const { id, kind, label, value, serialized } = tag;
    return { id, kind, label, value, serialized };
  }
  return {
    inlineTags: saved.inlineTags.flatMap((placement) => {
      const tag = storedTag(placement.tag);
      return tag ? [{ ...placement, tag }] : [];
    }),
    tags: saved.tags.flatMap((tag) => storedTag(tag) ?? []),
  };
}
