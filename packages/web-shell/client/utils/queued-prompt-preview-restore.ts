/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../customization';

export interface RestoredPromptPreviewSelections {
  text: string;
  annotations: DaemonInputAnnotation[];
  tags: WebShellComposerTag[];
}

type PreviewReference = DaemonInputAnnotation['reference'] & {
  label?: string;
  value?: string;
  metadata?: unknown;
  serialized?: string;
  removable?: boolean;
};

function previewTagFromAnnotation(
  annotation: DaemonInputAnnotation,
): WebShellComposerTag {
  const reference = annotation.reference as PreviewReference;
  return {
    id: reference.id,
    kind: 'preview-selection',
    ...(reference.label ? { label: reference.label } : {}),
    ...(reference.value ? { value: reference.value } : {}),
    ...(reference.metadata !== undefined
      ? { metadata: reference.metadata }
      : {}),
    serialized: reference.serialized ?? annotation.text,
    removable: reference.removable ?? true,
  };
}

export function extractQueuedPromptPreviewSelections(
  bodyText: string,
  inputAnnotations: readonly DaemonInputAnnotation[] | undefined,
  bodyStartOffset: number,
): RestoredPromptPreviewSelections | null {
  const annotations = inputAnnotations ?? [];
  const previewAnnotations = annotations
    .filter(
      (annotation) =>
        annotation.type === 'reference' &&
        annotation.reference?.kind === 'preview-selection' &&
        annotation.start - bodyStartOffset >= 0 &&
        annotation.end - bodyStartOffset <= bodyText.length &&
        bodyText.slice(
          annotation.start - bodyStartOffset,
          annotation.end - bodyStartOffset,
        ) === annotation.text,
    )
    .sort((left, right) => left.start - right.start);
  if (previewAnnotations.length === 0) return null;

  const ranges: Array<{ start: number; end: number }> = [];
  for (const annotation of previewAnnotations) {
    const range = {
      start: annotation.start - bodyStartOffset,
      end: annotation.end - bodyStartOffset,
    };
    if (range.end <= range.start) continue;
    const previous = ranges[ranges.length - 1];
    if (previous && range.start < previous.end) continue;
    ranges.push(range);
  }
  if (ranges.length === 0) return null;

  const grouped: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const previous = grouped[grouped.length - 1];
    if (
      previous &&
      /^[\r\n]*$/.test(bodyText.slice(previous.end, range.start))
    ) {
      previous.end = range.end;
    } else {
      grouped.push({ start: range.start, end: range.end });
    }
  }
  const removals = grouped.map((group) => {
    let start = group.start;
    let end = group.end;
    while (start > 0 && /[\r\n]/.test(bodyText[start - 1]!)) start -= 1;
    while (end < bodyText.length && /[\r\n]/.test(bodyText[end]!)) end += 1;
    return {
      start,
      end,
      replacement:
        start > 0 &&
        end < bodyText.length &&
        (start < group.start || end > group.end)
          ? '\n'
          : '',
    };
  });
  let stripped = '';
  let cursor = 0;
  for (const removal of removals) {
    stripped += bodyText.slice(cursor, removal.start);
    stripped += removal.replacement;
    cursor = removal.end;
  }
  stripped += bodyText.slice(cursor);

  const mapOffset = (position: number): number | null => {
    let removed = 0;
    let inserted = 0;
    for (const removal of removals) {
      if (position >= removal.end) {
        removed += removal.end - removal.start;
        inserted += removal.replacement.length;
      } else if (position > removal.start) {
        return null;
      }
    }
    return position - removed + inserted;
  };
  const overlapsRemoved = (start: number, end: number) =>
    removals.some((removal) => start < removal.end && end > removal.start);
  const removedAnnotations = new Set(previewAnnotations);
  const adjustedAnnotations: DaemonInputAnnotation[] = [];
  for (const annotation of annotations) {
    if (removedAnnotations.has(annotation)) continue;
    const start = annotation.start - bodyStartOffset;
    const end = annotation.end - bodyStartOffset;
    if (start < 0 || overlapsRemoved(start, end)) continue;
    const adjustedStart = mapOffset(start);
    const adjustedEnd = mapOffset(end);
    if (adjustedStart === null || adjustedEnd === null) continue;
    adjustedAnnotations.push({
      ...annotation,
      start: adjustedStart,
      end: adjustedEnd,
    });
  }

  return {
    text: stripped,
    annotations: adjustedAnnotations,
    tags: previewAnnotations.map(previewTagFromAnnotation),
  };
}
