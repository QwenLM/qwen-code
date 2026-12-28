/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { LlmClient } from './client.js';

function makeHarness(prepared: unknown) {
  const service = {
    preparePromptReminder: vi.fn().mockResolvedValue(prepared),
  };
  const config = {
    getDiffRememberService: () => service,
    getTargetDir: () => '/workspace',
    getFileReadCache: () => ({}),
  } as unknown as Config;
  const chat = { addHistory: vi.fn() };
  const client = Object.create(LlmClient.prototype) as {
    config: Config;
    chat: typeof chat;
    getChat(): typeof chat;
    drainDiffRememberReminder(promptText: string): Promise<void>;
  };
  client.config = config;
  client.chat = chat;
  client.getChat = () => chat;
  return { client, chat, service };
}

describe('LlmClient tail diff-remember drain', () => {
  it('appends one pure system-reminder user entry and commits afterwards', async () => {
    const events: string[] = [];
    const commit = vi.fn(() => events.push('commit'));
    const reminder =
      '<system-reminder>\nNote: /workspace/a.txt changed on disk\n</system-reminder>';
    const { client, chat, service } = makeHarness({ reminder, commit });
    chat.addHistory.mockImplementation(() => events.push('addHistory'));

    await client.drainDiffRememberReminder('status?');

    expect(service.preparePromptReminder).toHaveBeenCalledWith(
      'status?',
      '/workspace',
      expect.anything(),
    );
    expect(chat.addHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [{ text: reminder }],
    });
    expect(events).toEqual(['addHistory', 'commit']);
  });

  it('commits mtime-only updates without appending a reminder', async () => {
    const commit = vi.fn();
    const { client, chat } = makeHarness({
      reminder: undefined,
      commit,
    });

    await client.drainDiffRememberReminder('status?');

    expect(chat.addHistory).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
  });

  it('does not commit when appending history fails', async () => {
    const commit = vi.fn();
    const { client, chat } = makeHarness({
      reminder: '<system-reminder>x</system-reminder>',
      commit,
    });
    chat.addHistory.mockImplementation(() => {
      throw new Error('history failed');
    });

    await expect(client.drainDiffRememberReminder('status?')).rejects.toThrow(
      'history failed',
    );
    expect(commit).not.toHaveBeenCalled();
  });
});
