/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import {
  readSessionFollowupSidecar,
  removeSessionFollowupSidecar,
  sessionFollowupSidecarPathForTranscript,
  type SessionFollowupSidecar,
} from '@qwen-code/qwen-code-core/services/session-followup-sidecar.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { BridgeRestoredSession } from '../acp-session-bridge.js';

const FRESHNESS_TAIL_BYTES = 256 * 1024;

export interface RestoredFollowupSuggestion {
  sessionId: string;
  promptId: string;
  daemonPromptId?: string;
  suggestion: string;
  suggestions?: string[];
}

function isFollowupSuggestionsDisabled(options: {
  workspaceCwd: string;
  workspaceTrusted: boolean;
  environment?: Readonly<NodeJS.ProcessEnv>;
}): boolean {
  if (!options.environment) return false;
  try {
    const loaded = readSettingsSnapshot(options.workspaceCwd, {
      environment: options.environment,
      workspaceTrusted: options.workspaceTrusted,
    });
    return loaded.merged.ui?.enableFollowupSuggestions === false;
  } catch {
    return false;
  }
}

function isNonForegroundUserRecord(record: Record<string, unknown>): boolean {
  const subtype = record['subtype'];
  if (typeof subtype === 'string' && subtype.length > 0) {
    return true;
  }
  return (
    record['backgroundTurn'] !== undefined || record['isSidechain'] === true
  );
}

async function readTranscriptTailLines(
  transcriptPath: string,
): Promise<string[] | 'missing' | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(transcriptPath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return [];
    const start = Math.max(0, stat.size - FRESHNESS_TAIL_BYTES);
    const length = stat.size - start;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        length - offset,
        start + offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const text = buffer.toString('utf8', 0, offset);
    const lines = text.split('\n');
    // Drop the potentially truncated first line when reading mid-file.
    if (start > 0 && lines.length > 0) {
      lines.shift();
    }
    return lines;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'missing'
      : undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export type FollowupSidecarFreshness = 'fresh' | 'stale' | 'unknown';

/**
 * Verifies that `sidecar` still matches the session's latest completed
 * foreground `end_turn` in the persisted transcript tail. Rewinds, session
 * clears, newer foreground turns and non-`end_turn` outcomes are `stale`; an
 * unreadable transcript or a tail that never reaches the sidecar's turn is
 * `unknown`, which callers must treat as not restorable without deleting.
 */
export async function isFollowupSidecarFresh(
  transcriptPath: string,
  sidecar: SessionFollowupSidecar,
): Promise<FollowupSidecarFreshness> {
  const lines = await readTranscriptTailLines(transcriptPath);
  if (lines === undefined) return 'unknown';
  if (lines === 'missing' || lines.length === 0) return 'stale';

  let sawCompletion = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    const type = record['type'];

    if (type === 'system') {
      const subtype = record['subtype'];
      if (subtype === 'rewind' || subtype === 'session_clear') {
        return 'stale';
      }
      if (subtype === 'turn_result') {
        const payload = record['systemPayload'];
        if (typeof payload !== 'object' || payload === null) return 'stale';
        const p = payload as Record<string, unknown>;
        const completed =
          p['state'] === 'completed' && p['stopReason'] === 'end_turn';
        if (sidecar.daemonPromptId !== undefined) {
          return p['promptId'] === sidecar.daemonPromptId && completed
            ? 'fresh'
            : 'stale';
        }
        if (!sawCompletion && !completed) return 'stale';
        sawCompletion = true;
      }
      continue;
    }

    if (type === 'user') {
      if (isNonForegroundUserRecord(record)) {
        continue;
      }
      // The first foreground user record owns the latest turn. A daemon
      // sidecar must have matched its turn_result before reaching it; a
      // sidecar without a daemon prompt id must belong to this exact turn.
      return sidecar.daemonPromptId === undefined &&
        sawCompletion &&
        record['promptId'] === sidecar.promptId
        ? 'fresh'
        : 'stale';
    }

    if (
      type === 'assistant' &&
      sidecar.daemonPromptId === undefined &&
      record['isSidechain'] !== true
    ) {
      sawCompletion = true;
    }
  }

  return 'unknown';
}

/**
 * Reads and verifies the persisted follow-up suggestion for an idle session
 * load. Returns `undefined` (omitting the field from the load response) when
 * disabled by settings, missing, invalid, or stale against the transcript tail.
 */
export async function readRestoredFollowupSuggestion(options: {
  sessionService: Pick<SessionService, 'getSessionTranscriptPath'>;
  sessionId: string;
  storageSessionId: string;
  workspaceCwd: string;
  workspaceTrusted: boolean;
  environment?: NodeJS.ProcessEnv;
}): Promise<RestoredFollowupSuggestion | undefined> {
  try {
    if (typeof options.sessionService.getSessionTranscriptPath !== 'function') {
      return undefined;
    }
    const transcriptPath = options.sessionService.getSessionTranscriptPath(
      options.storageSessionId,
    );
    const sidecarPath = sessionFollowupSidecarPathForTranscript(transcriptPath);
    const sidecar = readSessionFollowupSidecar(sidecarPath);
    if (!sidecar) return undefined;
    if (
      sidecar.sessionId !== options.sessionId &&
      sidecar.sessionId !== options.storageSessionId
    ) {
      return undefined;
    }
    if (
      isFollowupSuggestionsDisabled({
        workspaceCwd: options.workspaceCwd,
        workspaceTrusted: options.workspaceTrusted,
        environment: options.environment,
      })
    ) {
      return undefined;
    }
    const freshness = await isFollowupSidecarFresh(transcriptPath, sidecar);
    if (freshness !== 'fresh') {
      if (freshness === 'stale') removeSessionFollowupSidecar(sidecarPath);
      return undefined;
    }
    return {
      sessionId: options.sessionId,
      promptId: sidecar.promptId,
      ...(sidecar.daemonPromptId !== undefined
        ? { daemonPromptId: sidecar.daemonPromptId }
        : {}),
      suggestion: sidecar.suggestion,
      ...(sidecar.suggestions.length > 0
        ? { suggestions: [...sidecar.suggestions] }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function withFollowupSuggestion<T extends BridgeRestoredSession>(
  session: T,
  followupSuggestion: RestoredFollowupSuggestion | undefined,
): T | (T & { followupSuggestion: RestoredFollowupSuggestion }) {
  if (followupSuggestion === undefined) return session;
  return { ...session, followupSuggestion };
}
