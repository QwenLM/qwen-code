/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { EditorView } from 'codemirror';
import type { FilePreviewLocation } from '../terminal/TerminalLinks';
import { getImageMimeTypeFromPath } from './artifactUtils';

export function filePreviewLocationAnchor(
  doc: { lines: number; line(line: number): { from: number; to: number } },
  location: FilePreviewLocation | undefined,
): number | undefined {
  if (!location || location.line < 1 || location.line > doc.lines) {
    return undefined;
  }
  const line = doc.line(location.line);
  return Math.min(
    line.to,
    Math.max(line.from, line.from + (location.column ?? 1) - 1),
  );
}

export function applyFilePreviewLocation(
  view: EditorView,
  location: FilePreviewLocation | undefined,
) {
  const anchor = filePreviewLocationAnchor(view.state.doc, location);
  if (anchor === undefined) return;
  view.dispatch({
    selection: { anchor },
    effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
  });
}

export function locatedPreviewKind(tab: {
  workspacePath: string;
  previewMimeType?: string;
  previewData?: { type: string };
  location?: FilePreviewLocation;
}): 'source' | undefined {
  if (
    !tab.location ||
    tab.previewData ||
    tab.previewMimeType?.startsWith('image/') ||
    getImageMimeTypeFromPath(tab.workspacePath)
  ) {
    return undefined;
  }
  return 'source';
}
