/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  compactSessionTranscript,
  inspectSessionTranscriptCompaction,
  reapStaleCompactionTemps,
} from '@qwen-code/qwen-code-core/services/session-transcript-compactor.js';

/** Preventive threshold: half the 1 GiB index cap, before a session bricks. */
export const TRANSCRIPT_COMPACT_MIN_BYTES = 512 * 1024 * 1024;
/** At most two rewrites per pass so a sweep cannot turn into an IO storm. */
export const TRANSCRIPT_COMPACT_MAX_PER_PASS = 2;

const SESSION_TRANSCRIPT_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
const TRANSCRIPT_COMPACT_MARKER = '.transcript-compact';

/** Throttle marker for one runtime base's transcript-compact sweep. */
export function getTranscriptCompactMarkerPath(
  qwenDir: string,
  runtimeBaseDir: string,
): string {
  const key = createHash('sha256')
    .update(runtimeBaseDir)
    .digest('hex')
    .slice(0, 16);
  return join(qwenDir, `${TRANSCRIPT_COMPACT_MARKER}-${key}`);
}

export interface TranscriptCompactSweepOptions {
  /** Chats directories (active and archive) of one runtime base. */
  readonly chatsDirs: readonly string[];
  readonly runtimeBaseDir: string;
  readonly liveSessionIds: ReadonlySet<string>;
  /** Defaults to the preventive 512 MiB threshold. */
  readonly minBytes?: number;
  readonly signal?: AbortSignal;
  readonly onWarning?: (message: string) => void;
}

export interface TranscriptCompactSweepResult {
  scanned: number;
  compacted: number;
  savedBytes: number;
}

/**
 * Preventive sweep over historical transcripts that still carry inline
 * attribution snapshots. Live sessions, busy writers, and transcripts without
 * reclaimable redundancy are skipped silently; a refusal never aborts the
 * remaining candidates.
 */
export async function runTranscriptCompactSweep(
  options: TranscriptCompactSweepOptions,
): Promise<TranscriptCompactSweepResult> {
  const minBytes = options.minBytes ?? TRANSCRIPT_COMPACT_MIN_BYTES;
  // Reap crash leftovers first, outside the rewrite budget: a pass that
  // exhausts its quota must still clear stale scratch files in every dir.
  for (const chatsDir of options.chatsDirs) {
    await reapStaleCompactionTemps(chatsDir);
  }
  let scanned = 0;
  let compacted = 0;
  let savedBytes = 0;
  for (const chatsDir of options.chatsDirs) {
    if (compacted >= TRANSCRIPT_COMPACT_MAX_PER_PASS) break;
    let entries: string[];
    try {
      entries = await readdir(chatsDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (options.signal?.aborted) return { scanned, compacted, savedBytes };
      if (compacted >= TRANSCRIPT_COMPACT_MAX_PER_PASS) break;
      if (!SESSION_TRANSCRIPT_NAME.test(entry)) continue;
      const sessionId = entry.slice(0, -'.jsonl'.length);
      if (options.liveSessionIds.has(sessionId)) continue;
      const filePath = join(chatsDir, entry);
      let size: number;
      try {
        const stats = await stat(filePath);
        if (!stats.isFile() || stats.size < minBytes) {
          continue;
        }
        size = stats.size;
      } catch {
        continue;
      }
      scanned += 1;
      try {
        const inspection = await inspectSessionTranscriptCompaction(filePath);
        if (!inspection.canCompact) continue;
        const result = await compactSessionTranscript({
          filePath,
          sessionId,
          runtimeBaseDir: options.runtimeBaseDir,
          processKind: 'daemon',
          ...(options.onWarning ? { onWarning: options.onWarning } : {}),
        });
        if (result.status !== 'compacted') continue;
        compacted += 1;
        savedBytes += size - result.afterBytes;
      } catch (err) {
        options.onWarning?.(
          `transcript compact sweep skipped ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return { scanned, compacted, savedBytes };
}
