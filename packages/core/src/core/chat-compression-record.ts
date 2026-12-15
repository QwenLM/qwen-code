/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type {
  ChatCompressionRecordPayload,
  ChatRecordingService,
} from '../services/chatRecordingService.js';
import { withoutCompactionTranscriptHint } from '../services/compaction-transcript-hint.js';
import { getApiHistoryPromptId } from '../services/session-api-history.js';
import { usageHistory } from '../telemetry/usage-history.js';
import { CompressionStatus } from './turn.js';
import { getStartupContextLength } from './environmentContext.js';
import { requestInspector } from './request-inspector.js';

/**
 * Fan one compaction record out to the restore observer, the transcript
 * recorder, and the session usage history.
 */
export async function recordChatCompressionFanout(
  payload: ChatCompressionRecordPayload,
  observer:
    | ((payload: ChatCompressionRecordPayload) => Promise<void>)
    | undefined,
  recorder: Pick<ChatRecordingService, 'recordChatCompression'> | undefined,
  config: Config,
): Promise<void> {
  if (observer) {
    const compressedHistory = [
      ...withoutCompactionTranscriptHint(payload.compressedHistory),
    ];
    const promptIds = compressedHistory.map(
      (content) => getApiHistoryPromptId(content) ?? null,
    );
    await observer({
      ...payload,
      compressedHistory,
      contextPrefixLength: getStartupContextLength(compressedHistory, {
        includeCompressed: true,
      }),
      ...(promptIds.some(Boolean) ? { promptIds } : {}),
    });
  }
  recorder?.recordChatCompression(payload);
  usageHistory(config)?.mark('compression');
  if (payload.info.compressionStatus === CompressionStatus.COMPRESSED) {
    requestInspector(config)?.recordCompression({
      triggerReason: payload.info.triggerReason,
      originalTokenCount: payload.info.originalTokenCount,
      newTokenCount: payload.info.newTokenCount,
      originalTokenCountIsEstimated: payload.info.originalTokenCountIsEstimated,
      newTokenCountIsEstimated: payload.info.newTokenCountIsEstimated,
    });
  }
}
