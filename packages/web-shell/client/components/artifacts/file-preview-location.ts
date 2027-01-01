/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { FilePreviewLocation } from '../terminal/TerminalLinks';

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
