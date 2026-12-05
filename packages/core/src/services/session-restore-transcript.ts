/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord } from './chatRecordingService.js';

const debugLogger = createDebugLogger('SESSION');

export interface SessionLoadOptions {
  /** Propagate transcript read errors other than ENOENT. */
  throwOnNonEnoentError?: boolean;
}

/** Preserve whether the read can be used to seed derived transcript state. */
export async function readSessionRestoreTranscript(
  filePath: string,
  { throwOnNonEnoentError }: SessionLoadOptions,
): Promise<{ records: ChatRecord[]; sourceReadComplete: boolean }> {
  let sourceReadComplete = true;
  try {
    const records = await jsonl.read<ChatRecord>(filePath, {
      throwOnNonEnoentError,
      onIncompleteRead: () => {
        sourceReadComplete = false;
      },
    });
    return { records, sourceReadComplete };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      if (throwOnNonEnoentError) throw error;
      debugLogger.error('Error reading session file:', error);
    }
    return { records: [], sourceReadComplete };
  }
}
