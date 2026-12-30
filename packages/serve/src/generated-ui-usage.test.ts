/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateUsageView, usageRequest } from './generated-ui-usage.js';
import * as inbox from './inbox/conversation-model.js';
import * as assets from './support/config/generated-ui-settings.js';

const route: inbox.InboxModelRoute = {
  id: 'usage(openai)',
  label: 'Usage',
  model: 'usage',
  protocol: 'openai',
  registryRouteKey: 'usage',
  endpoint: 'https://gateway.example/v1/chat/completions',
  apiKey: 'test-only',
};
const input = usageRequest.parse({
  language: 'en',
  question: 'What if usage doubles?',
  data: {
    scope: 'daemon',
    range: 'today',
    totalTokens: 1234,
    inputTokens: 1200,
    outputTokens: 34,
    cachedTokens: 600,
    thoughtsTokens: 0,
    cacheReadRate: 0.5,
    requests: 1,
    sessions: 1,
    toolCalls: 0,
    linesAdded: 0,
    linesRemoved: 0,
  },
});
const view = {
  title: 'Estimate',
  summary: 'Estimated tokens',
  html: '<output>2468</output>',
  css: '',
  javascript: '',
};
const result = { content: [], _meta: { 'qwen/generated-ui': { version: 1 } } };

beforeEach(() => {
  const entry = realpathSync(fileURLToPath(import.meta.url));
  vi.spyOn(assets, 'prepareBundledGeneratedUi').mockReturnValue({
    enabled: true,
    server: { command: 'node', args: [entry], cwd: dirname(entry) },
  });
  vi.spyOn(inbox, 'completeInboxDecision').mockResolvedValue(
    JSON.stringify(view),
  );
  // Exercise the production prompt, parsing and tool invocation without starting a child.
  vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(Client.prototype, 'callTool').mockResolvedValue(result);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('passes the question and aggregate to the model and sends the five fields to the bundled tool', async () => {
  const { signal } = new AbortController();
  expect(await generateUsageView(route, input, signal)).toEqual(result);
  const [chosen, prompt, receivedSignal] = vi.mocked(
    inbox.completeInboxDecision,
  ).mock.calls[0];
  expect(chosen).toBe(route);
  expect(receivedSignal).toBe(signal);
  expect(prompt).toContain(JSON.stringify(input.question));
  expect(prompt).toContain(JSON.stringify(input.data));
  expect(Client.prototype.callTool).toHaveBeenCalledWith(
    { name: 'generated_ui_show', arguments: view },
    undefined,
    expect.objectContaining({ signal }),
  );
});

it.each([{ content: [] }, { ...result, isError: true }])(
  'discards an unsuccessful or unmarked tool result %j',
  async (reply) => {
    vi.mocked(Client.prototype.callTool).mockResolvedValueOnce(reply);
    expect(
      await generateUsageView(route, input, new AbortController().signal),
    ).toBeUndefined();
  },
);

it('rejects incomplete views before connecting to the tool', async () => {
  vi.mocked(inbox.completeInboxDecision).mockResolvedValueOnce(
    JSON.stringify({ title: 'Incomplete' }),
  );
  await expect(
    generateUsageView(route, input, new AbortController().signal),
  ).rejects.toThrow();
  expect(Client.prototype.connect).not.toHaveBeenCalled();
});
