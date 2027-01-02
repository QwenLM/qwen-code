/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { basename } from 'node:path';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord } from './chatRecordingService.js';
import { SessionTranscriptTooLargeError } from './session-transcript-reader.js';

export interface SessionLoadOptions {
  /** Propagate transcript read errors other than ENOENT. */
  throwOnNonEnoentError?: boolean;
  maxBytes?: number;
}

/** Preserve whether the read can be used to seed derived transcript state. */
export async function readSessionRestoreTranscript(
  filePath: string,
  options: SessionLoadOptions,
): Promise<{ records: ChatRecord[]; sourceReadComplete: boolean }> {
  const { throwOnNonEnoentError, maxBytes } = options;
  let sourceReadComplete = true;
  try {
    const records = await jsonl.read<ChatRecord>(filePath, {
      throwOnNonEnoentError,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      onIncompleteRead: () => {
        sourceReadComplete = false;
      },
    });
    return { records, sourceReadComplete };
  } catch (error) {
    if (maxBytes !== undefined && error instanceof jsonl.JsonlTooLargeError) {
      throw new SessionTranscriptTooLargeError(
        basename(filePath, '.jsonl'),
        maxBytes + 1,
        maxBytes,
      );
    }
    throw error;
  }
}
