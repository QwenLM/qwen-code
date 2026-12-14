/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';
import { backgroundShellTaskId } from '../../adapters/toolClassification';
import { formatShellTaskSummary } from '../composer/composerTaskHelpers';
import { extractText } from './toolFormatting';

export interface BackgroundShellMeta {
  taskId: string;
  pid?: string;
  outputFile?: string;
  summary: string;
  command: string;
  remainingOutput: string;
}

const BACKGROUND_BANNER_WITH_TASK_RE =
  /^Background shell\s+(\S+)\s+started(?:\s+\(pid\s+(\d+)\))?\.$/i;
const BACKGROUND_BANNER_RE = /^Background shell started\.$/i;
const PROMOTED_BANNER_RE = /^Promoted to background:\s*(\S+)\s*$/i;
const CLI_GUIDANCE_LINE_RE =
  /^(?:To inspect:|Status file(?:\s*\([^)]*\))?:|To check status without reading|To stop the now-background process:|Process has already exited;\s*no\s+`?task_stop`?\s+needed|Status:\s+.*\bPID:)/i;
const CLI_TUI_HINT_FRAGMENT_RE =
  /Background tasks dialog|focus the footer Background tasks pill|↓ \+ Enter on the footer pill/i;
const STRUCTURED_ID_LINE_RE = /^id:\s*(\S+)\s*$/;
const STRUCTURED_PID_LINE_RE = /^pid:\s*(\d+)\s*$/;
const STRUCTURED_OUTPUT_FILE_RE =
  /^(?:output file|Output snapshot at promote time saved to):\s*(.+?)\s*$/i;
const PID_INLINE_RE = /\bPID:\s*(\d+)\b/i;

function isBannerLine(line: string): boolean {
  return (
    BACKGROUND_BANNER_RE.test(line) ||
    BACKGROUND_BANNER_WITH_TASK_RE.test(line) ||
    PROMOTED_BANNER_RE.test(line)
  );
}

export function parseBackgroundShellMeta(
  tool: ACPToolCall,
): BackgroundShellMeta | undefined {
  const taskId = backgroundShellTaskId(tool);
  if (!taskId) return undefined;

  const rawText =
    typeof tool.rawOutput === 'string'
      ? tool.rawOutput
      : extractText(tool) || '';
  const rawLines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let pid: string | undefined;
  let outputFile: string | undefined;
  const remainingLines: string[] = [];

  const isEnvelopeMetadataLine = (line: string) =>
    isBannerLine(line) ||
    CLI_GUIDANCE_LINE_RE.test(line) ||
    CLI_TUI_HINT_FRAGMENT_RE.test(line) ||
    Boolean(STRUCTURED_ID_LINE_RE.exec(line)) ||
    Boolean(STRUCTURED_PID_LINE_RE.exec(line)) ||
    Boolean(STRUCTURED_OUTPUT_FILE_RE.exec(line));
  const hasEnvelopeMarker = rawLines.some(
    (line) =>
      isBannerLine(line) ||
      CLI_GUIDANCE_LINE_RE.test(line) ||
      CLI_TUI_HINT_FRAGMENT_RE.test(line),
  );
  const allLinesAreEnvelope =
    rawLines.length > 0 && rawLines.every(isEnvelopeMetadataLine);

  for (const line of rawLines) {
    if (isBannerLine(line)) {
      const started = BACKGROUND_BANNER_WITH_TASK_RE.exec(line);
      if (started?.[2]) pid ??= started[2];
      continue;
    }
    if (CLI_GUIDANCE_LINE_RE.test(line)) continue;
    if (CLI_TUI_HINT_FRAGMENT_RE.test(line)) continue;
    if (allLinesAreEnvelope) {
      const idMatch = STRUCTURED_ID_LINE_RE.exec(line);
      if (idMatch) {
        if (idMatch[1] !== taskId) remainingLines.push(line);
        continue;
      }
      const pidMatch = STRUCTURED_PID_LINE_RE.exec(line);
      if (pidMatch) {
        pid ??= pidMatch[1];
        continue;
      }
      const outputMatch = STRUCTURED_OUTPUT_FILE_RE.exec(line);
      if (outputMatch) {
        outputFile ??= outputMatch[1];
        continue;
      }
    }
    remainingLines.push(line);
  }
  if (hasEnvelopeMarker && !pid) {
    const inlinePid = PID_INLINE_RE.exec(rawText);
    if (inlinePid) pid = inlinePid[1];
  }

  const command =
    typeof tool.args?.command === 'string' ? tool.args.command : '';
  const description =
    typeof tool.args?.description === 'string' ? tool.args.description : '';

  return {
    taskId,
    pid,
    outputFile,
    summary: formatShellTaskSummary(command, description) || taskId,
    command: command.trim(),
    remainingOutput: remainingLines.join('\n'),
  };
}
