/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stat } from 'node:fs/promises';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord } from './chatRecordingService.js';
import { getSessionTranscriptMaxIndexBytes } from './session-transcript-compactor.js';
import { SessionTranscriptTooLargeError } from './session-transcript-limits.js';

/** Forks materialize their full source, so they cannot use a partial index. */
export async function readSessionForkSource(
  filePath: string,
  sessionId: string,
): Promise<ChatRecord[]> {
  let snapshotSize: number;
  try {
    ({ size: snapshotSize } = await stat(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const maxBytes = getSessionTranscriptMaxIndexBytes();
  if (snapshotSize > maxBytes) {
    throw new SessionTranscriptTooLargeError(sessionId, snapshotSize, maxBytes);
  }
  return jsonl.read<ChatRecord>(filePath, { snapshotSize });
}
