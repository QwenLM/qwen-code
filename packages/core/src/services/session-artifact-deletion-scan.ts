/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { closeLineReader, parseLineTolerant } from '../utils/jsonl-utils.js';
import { ARTIFACT_RECORD_SUBTYPES } from '../utils/transcript-records.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  getWebPreviewSnapshotId,
  isSessionArtifactRecord,
  rebuildSessionArtifactSnapshot,
  type PersistedSessionArtifact,
} from './session-artifact-persistence.js';

const ARTIFACT_SUBTYPE_MARKERS: readonly string[] = [
  ...ARTIFACT_RECORD_SUBTYPES,
];

/**
 * Pre-filter for JSONL lines before calling `JSON.parse`: transcript lines are
 * written by `JSON.stringify`, which leaves ASCII letters and `_` literal, so
 * raw subtype markers reject non-artifact lines and `\uXXXX`-escaped ANSI
 * noise while still matching `}{`-glued records.
 */
export function lineMayContainArtifactRecord(line: string): boolean {
  return (
    line.length > 0 &&
    ARTIFACT_SUBTYPE_MARKERS.some((subtype) => line.includes(subtype))
  );
}

async function hasAnyArtifactSnapshotOnDisk(
  runtimeBaseDir: string,
): Promise<boolean> {
  const snapshotsDir = path.join(runtimeBaseDir, 'artifacts', 'snapshots');
  let dir: fs.Dir | undefined;
  try {
    dir = await fs.promises.opendir(snapshotsDir);
    const firstEntry = await dir.read();
    return firstEntry !== null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    // Fail-safe: unexpected filesystem errors must not skip snapshot
    // reclamation; fall back to streaming the transcript.
    return true;
  } finally {
    await dir?.close().catch(() => undefined);
  }
}

export async function collectSessionArtifactSnapshotsForDeletion(
  filePath: string,
  sessionId: string,
  runtimeBaseDir: string,
): Promise<PersistedSessionArtifact[]> {
  if (!(await hasAnyArtifactSnapshotOnDisk(runtimeBaseDir))) {
    return [];
  }

  const artifacts = new Map<string, PersistedSessionArtifact>();
  let stream: fs.ReadStream | undefined;
  let lines: readline.Interface | undefined;
  try {
    stream = fs.createReadStream(filePath);
    lines = readline.createInterface({
      input: stream,
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (!lineMayContainArtifactRecord(line)) {
        continue;
      }
      for (const record of parseLineTolerant<ChatRecord>(line, filePath)) {
        if (record.sessionId !== sessionId || !isSessionArtifactRecord(record))
          continue;
        for (const artifact of rebuildSessionArtifactSnapshot(
          [record],
          sessionId,
        )?.artifacts ?? []) {
          const id = getWebPreviewSnapshotId(artifact);
          if (id) artifacts.set(id, artifact);
        }
      }
    }
  } catch {
    // Unreadable history must not prevent deleting the session. Keep files
    // whose ownership cannot be established instead of scanning other projects.
  } finally {
    await closeLineReader(lines, stream);
  }
  return [...artifacts.values()];
}
