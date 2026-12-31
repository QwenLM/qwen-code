/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type { SessionParentResult } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { runLogger } from '@qwen-code/core';
import { asWireRecord } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export interface SessionParentHost {
  isLive(sessionId: string): boolean;
  getTranscriptPath(sessionId: string): string | undefined;
  getWorkspaceCwd(sessionId: string): string | undefined;
}

export interface SessionParentParams {
  sessionId: string;
  parentSessionId: string;
}

export interface SessionParentController {
  handle(params: SessionParentParams): Promise<SessionParentResult>;
  clearSession(sessionId: string): void;
}

function readPersistedParentSessionId(raw: string): string | undefined {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        type?: unknown;
        subtype?: unknown;
        systemPayload?: { parentSessionId?: unknown };
      };
      if (
        parsed.type === 'system' &&
        parsed.subtype === 'parent_session' &&
        typeof parsed.systemPayload?.parentSessionId === 'string' &&
        parsed.systemPayload.parentSessionId.length > 0
      ) {
        return parsed.systemPayload.parentSessionId;
      }
    } catch {
      // Ignore malformed lines.
    }
  }
  return undefined;
}

/**
 * Handles `qwen/control/session/parent` by durably recording the
 * `parent_session` system record in the child session's JSONL transcript so
 * approved-plan sub-sessions and lineage survive daemon restarts.
 */
export function createSessionParentController(
  host: SessionParentHost,
): SessionParentController {
  const persistedBySession = new Map<string, string>();
  const queueBySession = new Map<string, Promise<unknown>>();

  const serialize = async <T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = queueBySession.get(sessionId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tracked = run.then(
      () => undefined,
      () => undefined,
    );
    queueBySession.set(sessionId, tracked);
    void tracked.finally(() => {
      if (queueBySession.get(sessionId) === tracked) {
        queueBySession.delete(sessionId);
      }
    });
    return run;
  };

  return {
    async handle(params: SessionParentParams): Promise<SessionParentResult> {
      const raw = asWireRecord(params);
      const rawSessionId = raw['sessionId'];
      if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid or missing sessionId',
        );
      }
      const parentSessionId = raw['parentSessionId'];
      if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid or missing parentSessionId',
        );
      }
      const sessionId = normalizeSessionId(rawSessionId);
      if (!host.isLive(rawSessionId) && !host.isLive(sessionId)) {
        throw RequestError.invalidParams(
          undefined,
          `Session not found: ${rawSessionId}`,
        );
      }
      const liveId = host.isLive(rawSessionId) ? rawSessionId : sessionId;

      return serialize(sessionId, async () => {
        const cached = persistedBySession.get(sessionId);
        if (cached !== undefined) {
          if (cached !== parentSessionId) {
            throw RequestError.invalidParams(
              undefined,
              `Session ${rawSessionId} already has a different parentSessionId`,
            );
          }
          return {
            sessionId: rawSessionId,
            parentSessionId,
            persisted: true,
          };
        }

        const transcriptPath = host.getTranscriptPath(liveId);
        if (!transcriptPath) {
          return {
            sessionId: rawSessionId,
            parentSessionId,
            persisted: false,
          };
        }

        let existingParent: string | undefined;
        try {
          await mkdir(path.dirname(transcriptPath), { recursive: true });
          try {
            const existing = await readFile(transcriptPath, 'utf8');
            existingParent = readPersistedParentSessionId(existing);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw error;
            }
          }
        } catch (error) {
          runLogger.warn(
            `[session-parent] Failed to read transcript for ${liveId}:`,
            error,
          );
          return {
            sessionId: rawSessionId,
            parentSessionId,
            persisted: false,
          };
        }

        if (existingParent !== undefined) {
          persistedBySession.set(sessionId, existingParent);
          if (existingParent !== parentSessionId) {
            throw RequestError.invalidParams(
              undefined,
              `Session ${rawSessionId} already has a different parentSessionId`,
            );
          }
          return {
            sessionId: rawSessionId,
            parentSessionId,
            persisted: true,
          };
        }

        try {
          const record = {
            uuid: randomUUID(),
            parentUuid: null,
            sessionId: liveId,
            cwd: host.getWorkspaceCwd(liveId) ?? process.cwd(),
            timestamp: new Date().toISOString(),
            type: 'system',
            subtype: 'parent_session',
            systemPayload: { parentSessionId },
          };
          await appendFile(
            transcriptPath,
            `${JSON.stringify(record)}\n`,
            'utf8',
          );
          persistedBySession.set(sessionId, parentSessionId);
          return {
            sessionId: rawSessionId,
            parentSessionId,
            persisted: true,
          };
        } catch (error) {
          runLogger.warn(
            `[session-parent] Failed to append parent_session record for ${liveId}:`,
            error,
          );
          return {
            sessionId: rawSessionId,
            parentSessionId,
            persisted: false,
          };
        }
      });
    },

    clearSession(sessionId: string): void {
      persistedBySession.delete(normalizeSessionId(sessionId));
    },
  };
}
