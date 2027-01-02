/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';
import {
  getComposerTagSerialized,
  type ComposerReferenceDraft,
  type InlineTagPlacement,
} from '../utils/composerTag';
import { tablePreviewSamples } from '../utils/table-preview';

const MAX_KNOWN_PREVIEW_TEXTS = 64;

// Record matches even before a preview is clipped. The composer can remount
// between edits, when it no longer has the original annotation.
// Restoring inline tags on mobile can shift character offsets.
export function previewValueIndices(text: string, known: ReadonlySet<string>) {
  if (
    !known.size ||
    (!text.includes('"values"') && !/]\s*}\s*]\s*,/.test(text))
  )
    return undefined;
  const previews = [...known];
  const values = new Set(previews.flatMap(tablePreviewSamples));
  const indices = tablePreviewSamples(text).flatMap((sample, index) => {
    const matches = sample.startsWith('"values":')
      ? values.has(sample)
      : previews.some((preview) => preview.includes(sample));
    return matches ? [index] : [];
  });
  return indices.length ? indices : undefined;
}

export function rememberPreviewTexts(
  target: Set<string>,
  annotations: readonly DaemonInputAnnotation[] | undefined,
  draft?: ComposerReferenceDraft | null,
): void {
  if (Array.isArray(draft?.previewValueIndices)) {
    const values = tablePreviewSamples(draft.text);
    for (const index of draft.previewValueIndices) {
      if (!Number.isInteger(index)) continue;
      const sample = values[index];
      if (sample) target.add(sample);
    }
  }
  for (const annotation of annotations ?? []) {
    if (annotation?.reference?.kind === 'table-selection' && annotation.text) {
      target.add(annotation.text);
    }
  }
  while (target.size > MAX_KNOWN_PREVIEW_TEXTS) {
    const oldest = target.values().next().value;
    if (oldest === undefined) break;
    target.delete(oldest);
  }
}

export function rememberPreviewSelectionTexts(
  target: Set<string>,
  annotations: readonly DaemonInputAnnotation[] | undefined,
): void {
  for (const annotation of annotations ?? []) {
    if (
      annotation?.reference?.kind === 'preview-selection' &&
      annotation.text
    ) {
      target.add(annotation.text);
    }
  }
  while (target.size > MAX_KNOWN_PREVIEW_TEXTS) {
    const oldest = target.values().next().value;
    if (oldest === undefined) break;
    target.delete(oldest);
  }
}

export function collectPreviewTexts(
  restored: ReadonlySet<string>,
  tags: readonly WebShellComposerTag[],
  inlineTags: readonly InlineTagPlacement[],
  restoredSelections: ReadonlySet<string> = new Set(),
): string[] {
  const texts = new Set([...restored, ...restoredSelections]);
  for (const tag of tags) {
    if (tag.kind === 'table-selection' || tag.kind === 'preview-selection') {
      texts.add(getComposerTagSerialized(tag));
    }
  }
  for (const { tag } of inlineTags) {
    if (tag.kind === 'table-selection' || tag.kind === 'preview-selection') {
      texts.add(getComposerTagSerialized(tag));
    }
  }
  return [...texts];
}
