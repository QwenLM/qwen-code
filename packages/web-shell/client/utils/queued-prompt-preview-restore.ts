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

  const removedBefore = (position: number) =>
    ranges.reduce(
      (total, range) =>
        total + Math.max(0, Math.min(position, range.end) - range.start),
      0,
    );
  const overlapsRemoved = (start: number, end: number) =>
    ranges.some((range) => start < range.end && end > range.start);
  let stripped = '';
  let cursor = 0;
  for (const range of ranges) {
    stripped += bodyText.slice(cursor, range.start);
    cursor = range.end;
  }
  stripped += bodyText.slice(cursor);
  let leadingCharsRemoved = 0;
  if (ranges[0]?.start === 0) {
    const trimmed = stripped.replace(/^\r?\n+/, '');
    leadingCharsRemoved = stripped.length - trimmed.length;
    stripped = trimmed;
  }

  const removedAnnotations = new Set(previewAnnotations);
  const adjustedAnnotations: DaemonInputAnnotation[] = [];
  for (const annotation of annotations) {
    if (removedAnnotations.has(annotation)) continue;
    const start = annotation.start - bodyStartOffset;
    const end = annotation.end - bodyStartOffset;
    if (start < 0 || overlapsRemoved(start, end)) continue;
    const adjustedStart = start - removedBefore(start) - leadingCharsRemoved;
    const adjustedEnd = end - removedBefore(end) - leadingCharsRemoved;
    if (adjustedStart < 0) continue;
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
