/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ChatCompressionRecordPayload } from '../services/chatRecordingService.js';
import {
  buildCompactionTranscriptHint,
  RESUME_TRAILER,
} from '../services/compaction-transcript-hint.js';
import { UsageHistory } from '../telemetry/usage-history.js';
import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';
import { recordChatCompressionFanout } from './chat-compression-record.js';
import { wrapSystemReminder } from './environmentContext.js';

const summaryWithHint = `Summary body.\n\n${buildCompactionTranscriptHint(
  '/tmp/chats/s.jsonl',
)}\n\n${RESUME_TRAILER}`;

/** Startup prelude, hint-bearing Summary, its ack, then a real user turn. */
const compactedHistory = (): Content[] => {
  const turn: Content = { role: 'user', parts: [{ text: 'next question' }] };
  markApiHistoryPrompt(turn, 'p-1');
  return [
    { role: 'user', parts: [{ text: wrapSystemReminder('startup context') }] },
    { role: 'user', parts: [{ text: summaryWithHint }] },
    {
      role: 'model',
      parts: [{ text: 'Got it. Thanks for the additional context!' }],
    },
    turn,
  ];
};

const payload = () =>
  ({
    info: { compressionStatus: 'COMPRESSED' },
    compressedHistory: compactedHistory(),
  }) as unknown as ChatCompressionRecordPayload;

it('fans a compaction record to the observer, recorder and usage history', async () => {
  const config = { getSessionId: () => 's' } as Config;
  const history = new UsageHistory(config, 's');
  const observer = vi.fn().mockResolvedValue(undefined);
  const recorder = { recordChatCompression: vi.fn() };
  const p = payload();
  await recordChatCompressionFanout(p, observer, recorder, config);
  expect(observer).toHaveBeenCalledOnce();
  const seen = observer.mock.calls[0][0] as ChatCompressionRecordPayload;
  expect(seen.compressedHistory).toHaveLength(4);
  expect(seen.compressedHistory[1]?.parts?.[0]?.text).toBe(
    `Summary body.\n\n${RESUME_TRAILER}`,
  );
  // includeCompressed counts the prelude plus the Summary/ack pair, not the
  // prelude alone.
  expect(seen.contextPrefixLength).toBe(3);
  expect(seen.promptIds).toEqual([null, null, null, 'p-1']);
  expect(p.compressedHistory[1]?.parts?.[0]?.text).toBe(summaryWithHint);
  expect(recorder.recordChatCompression).toHaveBeenCalledWith(p);
  expect(history.snapshot().usageHistory.minutes[0]?.compression).toBe(1);
});

it('still records and marks compression when no observer is installed', async () => {
  const config = { getSessionId: () => 's2' } as Config;
  const history = new UsageHistory(config, 's2');
  const recorder = { recordChatCompression: vi.fn() };
  const p = payload();
  await recordChatCompressionFanout(p, undefined, recorder, config);
  expect(recorder.recordChatCompression).toHaveBeenCalledWith(p);
  expect(history.snapshot().usageHistory.minutes[0]?.compression).toBe(1);
});
