/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';

/**
 * Latest generated follow-up suggestion for a session, stored beside its
 * transcript at `<chatsDir>/<sessionId>.followup.json`. Written after a
 * completed `end_turn` generates a follow-up suggestion and removed as soon
 * as a new foreground turn starts, the session rewinds, or the session is
 * deleted. Readers still verify freshness against the transcript tail so an
 * unclean shutdown or out-of-band turn cannot resurface a stale suggestion.
 */
export interface SessionFollowupSidecar {
  version: 1;
  sessionId: string;
  promptId: string;
  daemonPromptId?: string;
  suggestion: string;
  suggestions: string[];
  updatedAt: number;
}

export const SESSION_FOLLOWUP_SIDECAR_SUFFIX = '.followup.json';
export const MAX_SESSION_FOLLOWUP_SIDECAR_BYTES = 16 * 1024;
export const MAX_FOLLOWUP_SUGGESTION_TEXT_LENGTH = 4096;
export const MAX_FOLLOWUP_SUGGESTION_ITEMS = 3;

export function sessionFollowupSidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_FOLLOWUP_SIDECAR_SUFFIX}`);
}

export function sessionFollowupSidecarPathForTranscript(
  transcriptPath: string,
): string {
  const suffix = '.jsonl';
  const base = transcriptPath.endsWith(suffix)
    ? transcriptPath.slice(0, -suffix.length)
    : transcriptPath;
  return `${base}${SESSION_FOLLOWUP_SIDECAR_SUFFIX}`;
}

export function parseSessionFollowupSidecar(
  value: unknown,
): SessionFollowupSidecar | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record['version'] !== 1) return undefined;
  const sessionId =
    typeof record['sessionId'] === 'string' ? record['sessionId'].trim() : '';
  const promptId =
    typeof record['promptId'] === 'string' ? record['promptId'].trim() : '';
  if (!sessionId || !promptId) return undefined;

  const rawDaemonPromptId = record['daemonPromptId'];
  let daemonPromptId: string | undefined;
  if (rawDaemonPromptId !== undefined) {
    if (typeof rawDaemonPromptId !== 'string' || !rawDaemonPromptId.trim()) {
      return undefined;
    }
    daemonPromptId = rawDaemonPromptId.trim();
  }

  const rawSuggestion = record['suggestion'];
  if (
    typeof rawSuggestion !== 'string' ||
    rawSuggestion.length > MAX_FOLLOWUP_SUGGESTION_TEXT_LENGTH
  ) {
    return undefined;
  }

  const rawSuggestions = record['suggestions'];
  if (!Array.isArray(rawSuggestions)) return undefined;
  const suggestions: string[] = [];
  for (const item of rawSuggestions) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > MAX_FOLLOWUP_SUGGESTION_TEXT_LENGTH
    ) {
      return undefined;
    }
    suggestions.push(item);
    if (suggestions.length > MAX_FOLLOWUP_SUGGESTION_ITEMS) return undefined;
  }

  if (rawSuggestion.length === 0 && suggestions.length === 0) {
    return undefined;
  }

  const updatedAt = record['updatedAt'];
  if (
    typeof updatedAt !== 'number' ||
    !Number.isFinite(updatedAt) ||
    Math.abs(updatedAt) > 8.64e15
  ) {
    return undefined;
  }

  return {
    version: 1,
    sessionId,
    promptId,
    ...(daemonPromptId !== undefined ? { daemonPromptId } : {}),
    suggestion: rawSuggestion,
    suggestions,
    updatedAt,
  };
}

export function readSessionFollowupSidecar(
  filePath: string,
): SessionFollowupSidecar | undefined {
  let raw: string;
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SESSION_FOLLOWUP_SIDECAR_BYTES) {
      return undefined;
    }
    raw = fs.readFileSync(fd, 'utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return parseSessionFollowupSidecar(parsed);
}

/** Best-effort: a failed sidecar write must not break follow-up delivery. */
export function writeSessionFollowupSidecar(
  filePath: string,
  data: Omit<SessionFollowupSidecar, 'version'>,
): boolean {
  const validated = parseSessionFollowupSidecar({ version: 1, ...data });
  if (!validated) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
      mode: 0o600,
      noFollow: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function removeSessionFollowupSidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

export function moveSessionFollowupSidecar(from: string, to: string): void {
  let stats: fs.Stats | undefined;
  try {
    stats = fs.lstatSync(from, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stats?.isFile()) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    if (code !== 'EXDEV') throw error;
    let raw: string;
    let fd: number | undefined;
    try {
      fd = openSyncNoFollow(from, { nonBlocking: true });
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_SESSION_FOLLOWUP_SIDECAR_BYTES) {
        return;
      }
      raw = fs.readFileSync(fd, 'utf8');
    } catch {
      return;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort descriptor cleanup.
        }
      }
    }
    atomicWriteFileSync(to, raw, { mode: 0o600, noFollow: true });
    try {
      fs.unlinkSync(from);
    } catch (unlinkError) {
      try {
        fs.rmSync(to, { force: true });
      } catch {
        // Best-effort rollback of destination copy.
      }
      throw unlinkError;
    }
  }
}
