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

// Match statusFileGuidance and runningShellGuidance in
// core/src/tools/shell-background-guidance.ts exactly: older receipts are
// replayed alongside actual command output. The stop-line is handled by
// OUTPUT_CLI_NOISE_PATTERNS in BackgroundShellCard.tsx.
const GUIDANCE_PATTERNS = [
  /^The status file reports running\|completed\|failed\|cancelled\. Do NOT infer liveness from the output file: programs often block-buffer stdout, so an empty file is normal \(for live output, use `python -u` or `stdbuf -oL`\)\.$/,
  /^To inspect: (?:\/tasks or the interactive Background tasks dialog \(focus the footer Background tasks pill, then Enter\)|read the output file after completion or on request)\.$/,
  /^A <task-notification> for bg_[\w-]+ will arrive automatically on exit\. Do not sleep or poll\.$/,
  /^Do not sleep or poll for bg_[\w-]+\. Check the status file when needed\.$/,
  /^If you have no independent work left, (?:tell the user what is running and )?end your turn\.$/,
  /^This run cannot leave the command running: after your final answer it waits up to \d+ minutes for the command, then stops it\. If the command does not exit on its own, such as a server or watcher, stop it before your final answer\.$/,
  /^This run cannot leave the command running: your `structured_output` call ends the run and stops the command\. If the command has to finish, do not make that call yet: end your turn, wait for the notice, and make the call then\.$/,
  /^This run cannot leave the command running: your `structured_output` call ends the run and stops the command\. If the command has to finish, confirm its exit in the status file before making that call\.$/,
  /^If nothing else can progress until this command exits, end this turn by calling update_goal with status="waiting", task_id="bg_[\w-]+" and a reason\. (?:This is how to wait for the completion notification\. )?A plain reply triggers another Goal turn\. (?:Do not poll\. )?After notification, read the terminal status file once to verify the exit\. Do not wait for persistent servers or watchers\.$/,
];

export function isBackgroundShellGuidanceLine(line: string): boolean {
  return GUIDANCE_PATTERNS.some((pattern) => pattern.test(line));
}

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
    isBackgroundShellGuidanceLine(line) ||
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
