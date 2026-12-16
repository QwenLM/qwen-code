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

const STARTED_BANNER_RE =
  /^Background shell(?:\s+(\S+))?\s+started\b(?:\s*\(pid\s+(\d+)\))?/i;
const PID_LINE_RE = /^pid:\s*(\d+)\s*$/im;
const OUTPUT_FILE_LINE_RE =
  /^(?:output file|Output snapshot[^:\n]*):\s*(.+)$/im;
const BANNER_ENVELOPE_RE =
  /^Background shell(?:\s+(\S+))?\s+started\b(?:\s*\(pid\s+(\d+)\))?\.$/i;
const OUTPUT_FILE_ENVELOPE_RE =
  /^(?:output file|Output snapshot at promote time saved to):\s*(.+)$/i;

export function isBackgroundShellBannerLine(line: string): boolean {
  return BANNER_ENVELOPE_RE.test(line);
}

export function isBackgroundShellPidLine(line: string): boolean {
  return PID_LINE_RE.test(line);
}

export function isBackgroundShellOutputFileLine(line: string): boolean {
  return OUTPUT_FILE_ENVELOPE_RE.test(line);
}

export function parseBackgroundShellMeta(
  tool: ACPToolCall,
): BackgroundShellMeta | undefined {
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return undefined;
  const raw = typeof tool.rawOutput === 'string' ? tool.rawOutput.trim() : '';
  const banner = STARTED_BANNER_RE.exec(raw);
  const legacy = Boolean(banner && !banner[1]);
  const pid = banner?.[2] ?? (legacy ? PID_LINE_RE.exec(raw)?.[1] : undefined);
  const outputFile = legacy
    ? OUTPUT_FILE_LINE_RE.exec(raw)?.[1]?.trim()
    : undefined;
  return { taskId, pid, outputFile };
}
