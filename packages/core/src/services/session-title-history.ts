/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord } from './chatRecordingService.js';
import { readHarnessTranscriptMetaAsync } from './harness-transcript-io.js';
import type { ProjectMembershipCheck } from './session-service-harness.js';
import { openRegularTranscriptFileWithStat } from './session-transcript-prefix-hash.js';
import {
  extractTitleTimelineFromJsonlFile,
  readSessionTitleSidecarAsync,
  readTitleTimelineIfNeeded,
  resolveHarnessTitleHistory,
  resolveSessionTitleHistoryResult,
  type SessionTitleHistoryResult,
} from './session-title-sidecar.js';

/** A title sidecar alone cannot establish session identity or project membership. */
export async function readTitleTranscriptSessionId(
  filePath: string,
  belongsToProject: ProjectMembershipCheck,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<string | undefined> {
  let handle: FileHandle | undefined;
  try {
    const opened = await openRegularTranscriptFileWithStat(filePath, {
      signal,
    });
    if (!opened) return undefined;
    handle = opened.handle;
    const [head] = await jsonl.readLines<ChatRecord>(filePath, 1, {
      stream: handle.createReadStream(maxBytes ? { end: maxBytes - 1 } : {}),
      signal,
    });
    if (
      typeof head?.sessionId !== 'string' ||
      typeof head.cwd !== 'string' ||
      head.sessionId.toLowerCase() !==
        path.basename(filePath, '.jsonl').toLowerCase() ||
      !(await belongsToProject(head.sessionId, head.cwd, signal))
    )
      return undefined;
    return head.sessionId;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function readSessionTitleHistoryForFile(options: {
  sessionId: string;
  filePath: string;
  isHarnessLocation: boolean;
  sidecarPath: string;
  belongsToProject: ProjectMembershipCheck;
  signal?: AbortSignal;
}): Promise<SessionTitleHistoryResult | undefined> {
  const { sessionId, filePath, belongsToProject, signal } = options;
  signal?.throwIfAborted();
  if (options.isHarnessLocation) {
    const meta = await readHarnessTranscriptMetaAsync(filePath, { signal });
    if (
      meta?.sessionId?.toLowerCase() !== sessionId.toLowerCase() ||
      !meta.cwd ||
      !(await belongsToProject(sessionId, meta.cwd, signal))
    )
      return undefined;
    const timeline = await extractTitleTimelineFromJsonlFile(filePath, signal, {
      harness: true,
    });
    return resolveHarnessTitleHistory(meta, timeline);
  }
  const id = await readTitleTranscriptSessionId(
    filePath,
    belongsToProject,
    signal,
  );
  signal?.throwIfAborted();
  if (id?.toLowerCase() !== sessionId.toLowerCase()) return undefined;
  const sidecar = await readSessionTitleSidecarAsync(options.sidecarPath, {
    signal,
  });
  const timeline = await readTitleTimelineIfNeeded(filePath, sidecar, signal);
  return resolveSessionTitleHistoryResult(sidecar, timeline);
}
