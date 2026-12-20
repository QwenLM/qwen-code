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
const PID_LINE_RE = /^pid:[ \t]*(\d+)[ \t]*\r?$/im;
const BANNER_ENVELOPE_RE =
  /^Background shell(?:\s+(\S+))?\s+started\b(?:\s*\(pid\s+(\d+)\))?\.$/i;
const OUTPUT_FILE_ENVELOPE_RE =
  /^(?:output file|Output snapshot at promote time saved to):[ \t]*([^ \t\r\n].*)$/im;
const LEGACY_HEADER_PREFIX_RE =
  /^(?:id:|status file:|To check whether this process is still running,|To inspect:)/;

export function isBackgroundShellBannerLine(line: string): boolean {
  return BANNER_ENVELOPE_RE.test(line);
}

export function isBackgroundShellPidLine(line: string): boolean {
  return PID_LINE_RE.test(line);
}

export function isBackgroundShellOutputFileLine(line: string): boolean {
  return OUTPUT_FILE_ENVELOPE_RE.test(line);
}

function isLegacyHeaderLine(line: string): boolean {
  return (
    LEGACY_HEADER_PREFIX_RE.test(line) ||
    isBackgroundShellPidLine(line) ||
    isBackgroundShellOutputFileLine(line)
  );
}

function legacyEnvelopeHeader(raw: string): string {
  const lines = raw.split(/\r?\n/);
  let end = 1;
  while (end < lines.length && isLegacyHeaderLine(lines[end]!)) end += 1;
  return lines.slice(0, end).join('\n');
}

export function parseBackgroundShellMeta(
  tool: ACPToolCall,
): BackgroundShellMeta | undefined {
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return undefined;
  const raw = typeof tool.rawOutput === 'string' ? tool.rawOutput.trim() : '';
  const banner = STARTED_BANNER_RE.exec(raw);
  const legacy = Boolean(banner && !banner[1]);
  const legacyHeader = legacy ? legacyEnvelopeHeader(raw) : '';
  const pid =
    banner?.[2] ?? (legacy ? PID_LINE_RE.exec(legacyHeader)?.[1] : undefined);
  const outputFile = legacy
    ? OUTPUT_FILE_ENVELOPE_RE.exec(legacyHeader)?.[1]?.trim()
    : undefined;
  return { taskId, pid, outputFile };
}
