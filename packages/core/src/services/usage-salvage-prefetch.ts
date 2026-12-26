/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
  readRangeAsync,
} from '../utils/no-follow-open.js';
import type { ChatRecord } from './chatRecordingService.js';
import { resolveTranscriptStorageProject } from './usage-worktree-paths.js';

const debugLogger = createDebugLogger('USAGE_HISTORY');

export const TRANSCRIPT_HEADER_PREFETCH_BYTES = 64 * 1024;

export type TranscriptHeaderPrefetchResult =
  | { kind: 'skip' }
  | { kind: 'fallback' }
  | {
      kind: 'header';
      sessionId: string;
      project: string | null | undefined;
    };

/**
 * Reads only the initial header block of a transcript to extract `(sessionId,
 * canonicalProject)` so pre-deletion salvage can skip `summarizeTranscriptFile`
 * completely when the usage ledger already has an authoritative legacy record.
 * Falls back to full summarization below the prefetch window, on wide headers,
 * missing cwd, or empty transcripts that may still have a telemetry sidecar.
 */
export async function readTranscriptHeaderIdentityForSalvage(
  transcriptPath: string,
  retainRows: (line: string, filePath: string) => string[],
): Promise<TranscriptHeaderPrefetchResult> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await openNoFollow(transcriptPath, { nonBlocking: true }).catch(
      async (error: unknown) => {
        if (!isUnverifiableIdentityError(error)) throw error;
        return fs.promises.open(
          transcriptPath,
          (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NONBLOCK ?? 0),
        );
      },
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
      debugLogger.debug(
        `prepareUsageBeforeTranscriptDeletion: cannot open ${transcriptPath}: ${error}`,
      );
      return { kind: 'skip' };
    }
    return { kind: 'fallback' };
  }

  try {
    const st = await handle.stat();
    if (!st.isFile()) return { kind: 'skip' };
    // A zero-byte transcript may still carry records in its telemetry sidecar.
    if (st.size === 0) return { kind: 'fallback' };
    // Below the prefetch window, summarizing is cheaper than a header probe
    // whose result the caller would discard.
    if (st.size < TRANSCRIPT_HEADER_PREFETCH_BYTES) return { kind: 'fallback' };

    // Probe one byte past st.size (capped at the prefetch window) so
    // `bytesRead < toRead` proves true kernel EOF even if the file grows
    // between stat() and read().
    const toRead = Math.min(st.size + 1, TRANSCRIPT_HEADER_PREFETCH_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = await readRangeAsync(handle, buf, toRead, 0);
    const view = buf.subarray(0, bytesRead);
    const reachedEof = bytesRead < toRead;

    let lineStart = 0;
    while (lineStart < view.length) {
      const nl = view.indexOf(0x0a, lineStart);
      if (nl === -1 && !reachedEof) return { kind: 'fallback' };
      const lineEnd = nl === -1 ? view.length : nl;
      const rawLine = view.toString('utf8', lineStart, lineEnd);
      for (const line of retainRows(rawLine, transcriptPath)) {
        if (line.trim().length === 0) continue;
        const recs = jsonl.parseLineTolerant<ChatRecord>(line, transcriptPath);
        if (recs.length > 0) {
          const candidateHeader = recs[0]!;
          if (
            typeof candidateHeader.sessionId === 'string' &&
            candidateHeader.sessionId.length > 0
          ) {
            const rawCwd = candidateHeader.cwd as unknown;
            if (typeof rawCwd === 'string') {
              return {
                kind: 'header',
                sessionId: candidateHeader.sessionId,
                project: resolveTranscriptStorageProject(
                  rawCwd,
                  transcriptPath,
                ),
              };
            }
            if (rawCwd === undefined || rawCwd === null) {
              return {
                kind: 'header',
                sessionId: candidateHeader.sessionId,
                project: rawCwd,
              };
            }
          }
          return { kind: 'fallback' };
        }
      }
      if (nl === -1) break;
      lineStart = nl + 1;
    }
    return { kind: 'fallback' };
  } catch (error) {
    debugLogger.debug(
      `prepareUsageBeforeTranscriptDeletion: cannot read transcript header ${transcriptPath}: ${error}`,
    );
    return { kind: 'fallback' };
  } finally {
    await handle.close().catch(() => {});
  }
}
