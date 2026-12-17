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
  const source = record['messageSource'];
  if (typeof source === 'string' && source !== 'user' && source !== 'default') {
    return true;
  }
  return record['isBackgroundTurn'] === true;
}

async function readTranscriptTailLines(
  transcriptPath: string,
): Promise<string[] | undefined> {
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
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Verifies that `sidecar` still matches the session's latest completed
 * foreground `end_turn` in the persisted transcript tail. Fails closed on
 * missing/unreadable transcripts, rewinds, session clears, newer foreground
 * turns, or non-`end_turn` outcomes.
 */
export async function isFollowupSidecarFresh(
  transcriptPath: string,
  sidecar: SessionFollowupSidecar,
): Promise<boolean> {
  const lines = await readTranscriptTailLines(transcriptPath);
  if (!lines || lines.length === 0) return false;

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
        return false;
      }
      if (subtype === 'turn_result') {
        const payload = record['systemPayload'];
        if (typeof payload !== 'object' || payload === null) return false;
        const p = payload as Record<string, unknown>;
        const state = p['state'];
        const stopReason = p['stopReason'];
        const promptId = p['promptId'];
        if (sidecar.daemonPromptId !== undefined) {
          if (promptId !== sidecar.daemonPromptId) {
            return false;
          }
          return state === 'completed' && stopReason === 'end_turn';
        }
        return state === 'completed' && stopReason === 'end_turn';
      }
      continue;
    }

    if (type === 'user') {
      if (isNonForegroundUserRecord(record)) {
        continue;
      }
      // Reached a foreground user message before any matching turn_result (e.g.
      // an interrupted or newer prompt started after the sidecar was written).
      return false;
    }

    if (type === 'assistant' && sidecar.daemonPromptId === undefined) {
      return true;
    }
  }

  return false;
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
    if (
      isFollowupSuggestionsDisabled({
        workspaceCwd: options.workspaceCwd,
        workspaceTrusted: options.workspaceTrusted,
        environment: options.environment,
      })
    ) {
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
    const fresh = await isFollowupSidecarFresh(transcriptPath, sidecar);
    if (!fresh) {
      removeSessionFollowupSidecar(sidecarPath);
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
