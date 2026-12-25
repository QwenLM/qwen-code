/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InboxModelRoute } from './inbox/conversation-model.js';
import { generateUsageView } from './generated-ui-usage.js';

const sdkMocks = vi.hoisted(() => {
  const state = {
    transports: [] as Array<{
      options: unknown;
      close: ReturnType<typeof vi.fn>;
    }>,
    clients: [] as Array<{
      connect: ReturnType<typeof vi.fn>;
      callTool: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }>,
    toolResult: undefined as unknown,
    complete: vi.fn(),
    prepare: vi.fn(),
  };

  class MockStdioClientTransport {
    close = vi.fn(async () => {});

    constructor(public options: unknown) {
      state.transports.push(this);
    }
  }

  class MockClient {
    connect = vi.fn(async () => {});
    callTool = vi.fn(async () => state.toolResult);
    close = vi.fn(async () => {});

    constructor(public clientInfo: unknown) {
      state.clients.push(this);
    }
  }

  return { state, MockClient, MockStdioClientTransport };
});

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: sdkMocks.MockClient,
}));
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: sdkMocks.MockStdioClientTransport,
}));
vi.mock('./inbox/conversation-model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./inbox/conversation-model.js')>()),
  completeInboxDecision: sdkMocks.state.complete,
}));
vi.mock(
  './support/config/generated-ui-settings.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('./support/config/generated-ui-settings.js')
    >()),
    prepareBundledGeneratedUi: sdkMocks.state.prepare,
  }),
);

const route: InboxModelRoute = {
  id: 'gateway(openai)',
  label: 'GPT-4o',
  model: 'gpt-4o',
  protocol: 'openai',
  registryRouteKey: 'openai::gpt-4o',
  endpoint: 'https://gateway.example/v1/chat/completions',
  apiKey: 'secret-key',
};

const input = {
  language: 'en' as const,
  question: 'How long until 10M tokens?',
  data: {
    scope: 'daemon' as const,
    range: 'week' as const,
    totalTokens: 7_000_000,
    inputTokens: 5_000_000,
    outputTokens: 2_000_000,
    cachedTokens: 2_500_000,
    cacheReadRate: 0.5,
    thoughtsTokens: 0,
    requests: 120,
    sessions: 9,
    toolCalls: 15,
    linesAdded: 17,
    linesRemoved: 3,
  },
};

const document = {
  title: 'Usage pace',
  summary: 'At the current pace you reach 10M tokens in about two days.',
  html: '<p></p>',
  css: 'p{color:inherit}',
  javascript: "ui.text('answer','ok')",
};

let fixture: string;
let entry: string;

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'generated-ui-usage-')));
  entry = join(fixture, 'main.js');
  writeFileSync(entry, '// bundled generated-ui entry');
  sdkMocks.state.transports.length = 0;
  sdkMocks.state.clients.length = 0;
  sdkMocks.state.prepare.mockReset().mockReturnValue({
    enabled: true,
    server: { command: process.execPath, args: [entry], cwd: fixture },
  });
  sdkMocks.state.complete
    .mockReset()
    .mockResolvedValue(JSON.stringify(document));
  sdkMocks.state.toolResult = {
    content: [],
    _meta: { 'qwen/generated-ui': document },
  };
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true });
});

it('prompts with the question and aggregate, then calls the bundled tool with the parsed view', async () => {
  const signal = new AbortController().signal;
  const result = await generateUsageView(route, input, signal);

  expect(result).toBe(sdkMocks.state.toolResult);
  expect(sdkMocks.state.complete).toHaveBeenCalledWith(
    route,
    expect.any(String),
    signal,
  );
  const prompt = sdkMocks.state.complete.mock.calls[0][1] as string;
  expect(prompt).toContain(JSON.stringify(input.question));
  expect(prompt).toContain(JSON.stringify(input.data));
  expect(sdkMocks.state.transports[0].options).toMatchObject({
    command: process.execPath,
    args: [entry],
    cwd: fixture,
  });
  expect(sdkMocks.state.clients[0].callTool).toHaveBeenCalledWith(
    { name: 'generated_ui_show', arguments: document },
    undefined,
    { signal, timeout: 5000 },
  );
  expect(sdkMocks.state.transports[0].close).toHaveBeenCalledOnce();
  expect(sdkMocks.state.clients[0].close).toHaveBeenCalledOnce();
});

it('drops a tool result that lacks the generated UI metadata', async () => {
  sdkMocks.state.toolResult = { content: [] };
  await expect(
    generateUsageView(route, input, new AbortController().signal),
  ).resolves.toBeUndefined();
  expect(sdkMocks.state.transports[0].close).toHaveBeenCalledOnce();
  expect(sdkMocks.state.clients[0].close).toHaveBeenCalledOnce();
});

it('drops an error tool result even when it carries generated UI metadata', async () => {
  sdkMocks.state.toolResult = {
    content: [],
    isError: true,
    _meta: { 'qwen/generated-ui': document },
  };
  await expect(
    generateUsageView(route, input, new AbortController().signal),
  ).resolves.toBeUndefined();
});

it('rejects model output outside the five-field view before calling the tool', async () => {
  sdkMocks.state.complete.mockResolvedValue(
    JSON.stringify({ ...document, width: 320 }),
  );
  await expect(
    generateUsageView(route, input, new AbortController().signal),
  ).rejects.toThrow();
  expect(sdkMocks.state.clients).toHaveLength(0);
});
