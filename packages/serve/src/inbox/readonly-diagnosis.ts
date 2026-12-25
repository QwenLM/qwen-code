/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isTurnResultRecordPayload } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';

export const RESTRICTED_READONLY_PLAYBOOK_ID = 'diagnose_pr_readonly' as const;
export const MAX_READONLY_DIAGNOSIS_SUMMARY_CHARS = 512;
export const READONLY_DIAGNOSIS_FALLBACK_SUMMARY =
  'Read-only PR diagnosis completed; inspect the session transcript for details.';

const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/gu;
const WHITESPACE_RE = /\s+/g;

export function sanitizeReadOnlyDiagnosisSummary(
  raw: string | undefined,
): string {
  if (typeof raw !== 'string') return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
  const normalized = raw
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim();
  if (!normalized) return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
  const chars = Array.from(normalized);
  if (chars.length <= MAX_READONLY_DIAGNOSIS_SUMMARY_CHARS) {
    return normalized;
  }
  return `${chars.slice(0, MAX_READONLY_DIAGNOSIS_SUMMARY_CHARS - 1).join('')}…`;
}

interface TranscriptLine {
  uuid?: string;
  parentUuid?: string | null;
  sessionId?: string;
  cwd?: string;
  type?: string;
  subtype?: string;
  promptId?: string;
  message?: {
    role?: string;
    parts?: Array<{ text?: unknown; thought?: unknown }>;
  };
  systemPayload?: unknown;
}

function readBoundedRegularTranscript(path: string): string | undefined {
  const flags =
    constants.O_RDONLY |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size <= 0 ||
      stat.size > MAX_TRANSCRIPT_BYTES
    ) {
      return undefined;
    }
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const n = readSync(fd, buffer, total, buffer.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total === 0 || total > MAX_TRANSCRIPT_BYTES) return undefined;
    const slice = buffer.subarray(0, total);
    if (slice.includes(0)) return undefined;
    return slice.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function extractAssistantText(row: TranscriptLine): string | undefined {
  if (
    row.type !== 'assistant' ||
    row.message?.role !== 'model' ||
    !Array.isArray(row.message.parts)
  ) {
    return undefined;
  }
  const chunks: string[] = [];
  for (const part of row.message.parts) {
    if (
      part &&
      typeof part === 'object' &&
      !part.thought &&
      typeof part.text === 'string'
    ) {
      chunks.push(part.text);
    }
  }
  const joined = chunks.join('');
  return joined.trim().length > 0 ? joined : undefined;
}

export function readVerifiedReadOnlyDiagnosisSummary(
  runtime: WorkspaceRuntime,
  proof: { sessionId: string; promptId: string; turnId: string },
): string {
  if (
    !proof.sessionId ||
    !proof.promptId ||
    !proof.turnId ||
    proof.promptId === proof.turnId
  ) {
    return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
  }
  let transcriptPath: string;
  try {
    transcriptPath = runWithWorkspaceRuntimeStorage(runtime, () =>
      createWorkspaceRuntimeSessionService(runtime).getSessionTranscriptPath(
        proof.sessionId,
      ),
    );
  } catch {
    return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
  }
  const raw = readBoundedRegularTranscript(transcriptPath);
  if (!raw) return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;

  const lines = raw.split('\n');
  if (lines.at(-1) === '') lines.pop();

  const records: TranscriptLine[] = [];
  const byUuid = new Map<string, TranscriptLine>();
  for (const line of lines) {
    if (!line) return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
    }
    const row = parsed as TranscriptLine;
    records.push(row);
    if (typeof row.uuid === 'string' && row.uuid.length > 0) {
      if (byUuid.has(row.uuid)) return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
      byUuid.set(row.uuid, row);
    }
  }

  const matches = records.filter(
    (row) =>
      row.sessionId === proof.sessionId &&
      row.cwd === runtime.workspaceCwd &&
      row.type === 'system' &&
      row.subtype === 'turn_result' &&
      row.promptId === proof.turnId &&
      isTurnResultRecordPayload(row.systemPayload) &&
      row.systemPayload.promptId === proof.promptId &&
      row.systemPayload.state === 'completed' &&
      row.systemPayload.stopReason === 'end_turn',
  );
  if (matches.length !== 1) return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
  const turnResult = matches[0]!;

  // Walk the verified parentUuid chain from turn_result -> optional
  // branch_checkpoint/session_source -> assistant -> user(promptId === turnId).
  let cursor =
    typeof turnResult.parentUuid === 'string'
      ? byUuid.get(turnResult.parentUuid)
      : undefined;
  let hops = 0;
  while (
    cursor &&
    hops < 4 &&
    cursor.sessionId === proof.sessionId &&
    cursor.cwd === runtime.workspaceCwd &&
    cursor.type === 'system' &&
    (cursor.subtype === 'branch_checkpoint' ||
      cursor.subtype === 'session_source')
  ) {
    cursor =
      typeof cursor.parentUuid === 'string'
        ? byUuid.get(cursor.parentUuid)
        : undefined;
    hops++;
  }

  if (
    cursor &&
    cursor.sessionId === proof.sessionId &&
    cursor.cwd === runtime.workspaceCwd &&
    cursor.type === 'assistant'
  ) {
    const user =
      typeof cursor.parentUuid === 'string'
        ? byUuid.get(cursor.parentUuid)
        : undefined;
    if (
      user &&
      user.sessionId === proof.sessionId &&
      user.cwd === runtime.workspaceCwd &&
      user.type === 'user' &&
      user.promptId === proof.turnId
    ) {
      const assistantText = extractAssistantText(cursor);
      if (assistantText) {
        return sanitizeReadOnlyDiagnosisSummary(assistantText);
      }
    }
  }

  if (
    isTurnResultRecordPayload(turnResult.systemPayload) &&
    typeof turnResult.systemPayload.resultText === 'string' &&
    turnResult.systemPayload.resultText.trim().length > 0
  ) {
    return sanitizeReadOnlyDiagnosisSummary(
      turnResult.systemPayload.resultText,
    );
  }

  return READONLY_DIAGNOSIS_FALLBACK_SUMMARY;
}
