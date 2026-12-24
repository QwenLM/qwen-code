/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import type { MicrocompactMeta } from '../services/microcompaction/microcompact.js';
import { notePromptCacheRewrite } from '../telemetry/prompt-cache-break-tracking.js';
import type { LlmChat } from './llm-chat.js';
import {
  applyMicrocompactionResult,
  pruneModelToolResult,
} from './microcompaction-apply.js';

vi.mock('../telemetry/prompt-cache-break-tracking.js');

const config = {
  getChatRecordingService: () => undefined,
  getFileReadCache: () => ({ clear: vi.fn() }),
  getExecutionEnvironment: () => undefined,
  getMemoryManager: () => ({
    markAllMemoryBodiesEvictedFromHistory: vi.fn(),
    markMemoryBodiesEvictedFromHistory: vi.fn(),
  }),
  getProjectRoot: () => '/project',
  getTargetDir: () => '/project',
  getProjectMemoryOwner: () => undefined,
  getClearContextOnIdle: () => ({
    toolResultsThresholdMinutes: 5,
    toolResultsNumToKeep: 1,
  }),
} as unknown as Config;

const meta = {
  evictedReadPaths: [],
  unresolvedEvictedReads: 0,
  unresolvedEvictedMemoryBodies: 0,
} as unknown as MicrocompactMeta;

/** A chat stub over `history`; `isForkedChat` marks a forked chat. */
function chatOver(history: Content[] = [], isForkedChat = false) {
  const setHistory = vi.fn();
  const chat = {
    isForkedChat,
    setHistory,
    getCompletedToolCallIds: () => [],
    getHistoryShallow: () => history,
    getHistory: () => history,
  } as unknown as LlmChat;
  return { chat, setHistory };
}

/** A current-turn grep call `id` and its result `output`. */
const grepTurn = (id: string, output: string): Content[] => [
  {
    role: 'model',
    parts: [{ functionCall: { id, name: 'grep_search', args: {} } }],
  },
  {
    role: 'user',
    parts: [
      { functionResponse: { id, name: 'grep_search', response: { output } } },
    ],
  },
];

describe('microcompaction and the prompt cache check', () => {
  beforeEach(() => {
    vi.mocked(notePromptCacheRewrite).mockClear();
  });

  it('notes a microcompaction it installs', async () => {
    const { chat, setHistory } = chatOver();

    await applyMicrocompactionResult(config, chat, [], [], meta, 'mc', false);

    expect(setHistory).toHaveBeenCalledOnce();
    expect(notePromptCacheRewrite).toHaveBeenCalledExactlyOnceWith(
      'microcompaction',
      config,
    );
  });

  it('leaves no note for a forked chat', async () => {
    const { chat, setHistory } = chatOver([], true);

    await applyMicrocompactionResult(config, chat, [], [], meta, 'mc', false);

    expect(setHistory).toHaveBeenCalledOnce();
    expect(notePromptCacheRewrite).not.toHaveBeenCalled();
  });

  it('notes a prune the model asked for, and not one it refused', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'find the entry' }] },
      ...grepTurn('c1', 'target/debug/fingerprint/abc '.repeat(400)),
      ...grepTurn('c2', 'src/app.ts:42: match'),
    ];
    const { chat, setHistory } = chatOver(history);

    const refused = await pruneModelToolResult(config, () => chat, 'nope', 's');
    expect(refused.pruned).toBe(false);
    expect(notePromptCacheRewrite).not.toHaveBeenCalled();

    const pruned = await pruneModelToolResult(config, () => chat, 'c1', 's');

    expect(pruned.pruned).toBe(true);
    expect(setHistory).toHaveBeenCalledOnce();
    expect(notePromptCacheRewrite).toHaveBeenCalledExactlyOnceWith(
      'microcompaction',
      config,
    );
  });
});
