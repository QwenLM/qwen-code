/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { backgroundShellTaskId } from '../../adapters/toolClassification';

export interface BackgroundShellMeta {
  taskId: string;
  pid?: string;
  outputFile?: string;
}

const STARTED_PID_RE = /^Background shell\s+\S+\s+started\s*\(pid\s+(\d+)\)/i;
const LEGACY_HEADER_RE = /^Background shell started\b/i;
const PID_LINE_RE = /^pid:\s*(\d+)/im;
const OUTPUT_FILE_LINE_RE =
  /^(?:output file|Output snapshot[^:\n]*):\s*(.+)$/im;

export function parseBackgroundShellMeta(
  tool: ACPToolCall,
): BackgroundShellMeta | undefined {
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return undefined;
  const raw = typeof tool.rawOutput === 'string' ? tool.rawOutput.trim() : '';
  const legacy = LEGACY_HEADER_RE.test(raw);
  const pid =
    STARTED_PID_RE.exec(raw)?.[1] ??
    (legacy ? PID_LINE_RE.exec(raw)?.[1] : undefined);
  const outputFile = legacy
    ? OUTPUT_FILE_LINE_RE.exec(raw)?.[1]?.trim()
    : undefined;
  return { taskId, pid, outputFile };
}
