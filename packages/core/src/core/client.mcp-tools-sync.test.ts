/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CallableTool,
  GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import { ApprovalMode, Config } from '../config/config.js';
import type { ContentGenerator } from './contentGenerator.js';
import { LlmClient, SendMessageType } from './client.js';
import type { SendMessageOptions } from './client.js';
import { LlmChat } from './llm-chat.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';

// MCP tools can reach a session's registry without anyone refreshing the chat
// (a runtime add, a pool replay, a disconnect). The next turn has to catch up
// so the model hears about them (#17832).
describe('LlmClient catches up on MCP tool changes', () => {
  let tempDir: string;
  let requestTools: string[][];

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tools-sync-')),
    );
    requestTools = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** A real registry and chat behind a client whose model just says "ok". */
  async function setup() {
    const config = new Config({
      sessionId: 'session-mcp-sync',
      cwd: tempDir,
      targetDir: tempDir,
      model: 'test-model',
      approvalMode: ApprovalMode.YOLO,
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      fileCheckpointingEnabled: false,
      disableAllHooks: true,
      overrideExtensions: [],
    });
    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      model: 'test-model',
      contextWindowSize: 200_000,
    });
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    vi.spyOn(config, 'getContentGenerator').mockReturnValue({
      generateContentStream: vi.fn(async (req: GenerateContentParameters) => {
        requestTools.push(
          (req.config?.tools ?? []).flatMap((tool) =>
            'functionDeclarations' in tool
              ? (tool.functionDeclarations ?? []).map((d) => d.name ?? '')
              : [],
          ),
        );
        async function* stream(): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'ok' }] },
                finishReason: 'STOP',
              },
            ],
          } as unknown as GenerateContentResponse;
        }
        return stream();
      }),
      generateContent: vi.fn(),
      countTokens: vi.fn(async () => ({ totalTokens: 0 })),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator);
    const client = new LlmClient(config);
    client['chat'] = new LlmChat(config, {}, [], undefined, uiTelemetryService);
    await client.setTools();
    const setTools = vi.spyOn(client, 'setTools');
    let turn = 0;
    const run = async (
      type = SendMessageType.UserQuery,
      extra: Partial<SendMessageOptions> = {},
    ) => {
      const stream = client.sendMessageStream(
        [{ text: 'hello' }],
        new AbortController().signal,
        `prompt-${++turn}`,
        { type, ...extra },
      );
      while (!(await stream.next()).done) {
        // Drain the turn.
      }
    };
    return { registry, setTools, run };
  }

  const ping = new DiscoveredMCPTool(
    {} as CallableTool,
    'late',
    'ping',
    'Reply pong',
    {},
  );

  it('declares a tool added without a refresh on the next user turn, once', async () => {
    const { registry, setTools, run } = await setup();
    await run();
    expect(requestTools.at(-1)).not.toContain(ping.name);

    registry.registerTool(ping);
    await run(SendMessageType.ToolResult);
    expect(setTools).not.toHaveBeenCalled();

    await run();
    expect(setTools).toHaveBeenCalledTimes(1);
    expect(requestTools.at(-1)).toContain(ping.name);

    await run();
    expect(setTools).toHaveBeenCalledTimes(1);

    registry.removeMcpToolsByServer('late');
    await run();
    expect(setTools).toHaveBeenCalledTimes(2);
    expect(requestTools.at(-1)).not.toContain(ping.name);
  });

  it('leaves side queries alone and catches up on a cron turn', async () => {
    const { registry, setTools, run } = await setup();
    registry.registerTool(ping);

    await run(SendMessageType.UserQuery, { isConcurrentSideQuery: true });
    expect(setTools).not.toHaveBeenCalled();

    await run(SendMessageType.Cron);
    expect(setTools).toHaveBeenCalledTimes(1);
    expect(requestTools.at(-1)).toContain(ping.name);
  });
});
