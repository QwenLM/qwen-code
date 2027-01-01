/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { PromptFile } from '../adapters/promptTypes';
import {
  normalizeImageMediaType,
  normalizeTextMediaType,
  sanitizeAttachmentName,
} from '../utils/imageIngestion';

export interface AnnotatedFiles {
  displayText: string;
  paths: string[];
}

export function annotatedFiles(
  text: string,
  inputAnnotations: readonly DaemonInputAnnotation[] | undefined,
): AnnotatedFiles | undefined {
  if (!inputAnnotations || inputAnnotations.length === 0) {
    return { displayText: text.trim(), paths: [] };
  }
  const leadingWhitespace = text.length - text.trimStart().length;
  const trimmed = text.trim();
  const ranges: Array<{ start: number; end: number }> = [];
  const paths: string[] = [];
  let previousEnd = 0;
  for (const annotation of inputAnnotations) {
    const start = annotation.start - leadingWhitespace;
    const end = annotation.end - leadingWhitespace;
    const metadata = annotation.reference.metadata;
    // Local references must keep their annotations on the next-turn path.
    // Only workspace files can be converted to mid-turn attachments.
    if (metadata && typeof metadata === 'object' && 'localFile' in metadata) {
      return undefined;
    }
    const fileKind =
      metadata && typeof metadata === 'object' && 'fileKind' in metadata
        ? metadata.fileKind
        : undefined;
    if (
      annotation.reference.kind !== 'file' ||
      (fileKind !== undefined && fileKind !== 'file') ||
      !annotation.reference.value ||
      start < previousEnd ||
      start < 0 ||
      end > trimmed.length ||
      trimmed.slice(start, end) !== annotation.text
    ) {
      return undefined;
    }
    previousEnd = end;
    if (normalizeImageMediaType('', annotation.reference.value)) {
      ranges.push({ start, end });
      paths.push(annotation.reference.value);
    }
  }
  let displayText = trimmed;
  for (const range of ranges.reverse()) {
    displayText = `${displayText.slice(0, range.start)}${displayText.slice(range.end)}`;
  }
  return {
    displayText: displayText.trim(),
    paths,
  };
}

export function annotatedFile(filePath: string): PromptFile {
  const name = sanitizeAttachmentName(filePath);
  return {
    name,
    media_type:
      normalizeImageMediaType('', name) ??
      normalizeTextMediaType('', name) ??
      'application/octet-stream',
  };
}

export const queuedPromptHistoryOptions = (
  suppressInputHistory: boolean | undefined,
): { suppressInputHistory?: true } =>
  suppressInputHistory ? { suppressInputHistory: true } : {};
