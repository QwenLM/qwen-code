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
  Content,
  GenerateContentParameters,
  GenerateContentResponse,
  Part,
} from '@google/genai';
import { ApprovalMode, Config } from '../config/config.js';
import { emptyGoalSnapshot } from '../goals/goal-protocol.js';
import type { GoalRuntime } from '../goals/goal-runtime.js';
import type { ContentGenerator } from './contentGenerator.js';
import { LlmClient, SendMessageType } from './client.js';
import type { SendMessageOptions } from './client.js';
import { LlmChat } from './llm-chat.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ImageGenTool } from '../tools/image-gen.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { ToolSearchTool } from '../tools/tool-search.js';
import { ToolCallTool } from '../tools/tool-call.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';

// MCP tools can reach a session's registry without anyone refreshing the chat
// (a runtime add, a pool replay, a disconnect). The next turn has to catch up
// so the model hears about them (#17832).
describe('LlmClient catches up on MCP tool changes', () => {
  let tempDir: string;
  let requestTools: string[][];
  let lastRequest: Part[];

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
  async function setup({ bridge = false } = {}) {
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
    if (bridge) {
      registry.registerTool(new ToolSearchTool(config));
      registry.registerTool(new ToolCallTool(registry));
    }
    vi.spyOn(config, 'getContentGenerator').mockReturnValue({
      generateContentStream: vi.fn(async (req: GenerateContentParameters) => {
        lastRequest = (req.contents as Content[]).flatMap(
          (content) => content.parts ?? [],
        );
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
      request: Part[] = [{ text: 'hello' }],
    ) => {
      const stream = client.sendMessageStream(
        request,
        new AbortController().signal,
        `prompt-${++turn}`,
        { type, ...extra },
      );
      while (!(await stream.next()).done) {
        // Drain the turn.
      }
      expect(requestTools).toHaveLength(turn);
    };
    return { client, config, registry, setTools, run };
  }

  const ping = new DiscoveredMCPTool(
    {} as CallableTool,
    'late',
    'ping',
    'Reply pong',
    {},
  );

  const pingReminders = () =>
    lastRequest.filter(
      ({ text }) =>
        text?.includes('became available') && text.includes(ping.name),
    );
  const imageReminders = () =>
    lastRequest.filter((p) => p.text?.includes('image_gen is now available'));
  const serverReminders = () =>
    lastRequest.filter((p) => p.text?.includes('Use the late server.'));

  function registerLateTools(config: Config, registry: ToolRegistry) {
    vi.spyOn(registry, 'getMcpServerInstructions').mockReturnValue(
      new Map([['late', 'Use the late server.']]),
    );
    vi.spyOn(config, 'isImageGenerationEnabled').mockReturnValue(true);
    registry.registerTool(ping);
    registry.registerTool(new ImageGenTool(config));
  }

  it('declares a tool added without a refresh on the next user turn, once', async () => {
    const { registry, setTools, run } = await setup();
    await run();
    expect(requestTools.at(-1)).not.toContain(ping.name);

    registry.registerTool(ping);
    await run(SendMessageType.ToolResult);
    await run(SendMessageType.Steer);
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

  it('refreshes added and removed tools on retry', async () => {
    const { client, registry, setTools, run } = await setup();
    await client.addHistory({ role: 'user', parts: [{ text: 'hello' }] });
    registry.registerTool(ping);
    await run(SendMessageType.Retry);
    expect(setTools).toHaveBeenCalledTimes(1);
    expect(requestTools.at(-1)).toContain(ping.name);

    registry.removeMcpToolsByServer('late');
    await run(SendMessageType.Retry);
    expect(setTools).toHaveBeenCalledTimes(2);
    expect(requestTools.at(-1)).not.toContain(ping.name);
  });

  it.each([SendMessageType.UserQuery, SendMessageType.Cron])(
    'refreshes declarations on %s even with a pending tool call',
    async (type) => {
      const { client, registry, setTools, run } = await setup();
      await client.addHistory({
        role: 'model',
        parts: [
          { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
        ],
      });
      registry.registerTool(ping);

      await run(type);
      expect(setTools).toHaveBeenCalledTimes(1);
      expect(requestTools.at(-1)).toContain(ping.name);
    },
  );

  it('announces a deferred MCP tool on the catch-up turn without declaring it', async () => {
    const { registry, run } = await setup({ bridge: true });
    registry.registerTool(ping);

    await run();
    expect(requestTools.at(-1)).not.toContain(ping.name);
    expect(pingReminders()).toHaveLength(1);
  });

  it.each([
    SendMessageType.Goal,
    SendMessageType.Notification,
    SendMessageType.Teammate,
  ])('announces a tool that arrived before a %s turn, once', async (type) => {
    const { config, registry, setTools, run } = await setup({ bridge: true });
    const goalPermit = { goalId: 'goal-1', revision: 1, turnId: 'turn-1' };
    if (type === SendMessageType.Goal) {
      vi.spyOn(config, 'getGoalRuntimeReady').mockResolvedValue({
        getSnapshot: () => emptyGoalSnapshot(),
        permitForTurn: () => goalPermit,
        subscribe: () => () => {},
        finishTurn: async () => {},
      } as unknown as GoalRuntime);
    }
    registry.registerTool(ping);

    await run(type, type === SendMessageType.Goal ? { goalPermit } : {});
    expect(setTools).toHaveBeenCalledTimes(1);
    expect(pingReminders()).toHaveLength(1);

    await run();
    expect(setTools).toHaveBeenCalledTimes(1);
    expect(pingReminders()).toHaveLength(1);
  });

  it.each([SendMessageType.UserQuery, SendMessageType.Retry])(
    'keeps a pending call next to its response and defers the MCP reminder on %s',
    async (type) => {
      const { client, registry, setTools, run } = await setup({ bridge: true });
      await run(); // Seed the date reminder before the call.
      const call = { id: 'call-1', name: 'read_file' };
      await client.addHistory({
        role: 'model',
        parts: [{ functionCall: { ...call, args: {} } }],
      });
      const addHistory = vi.spyOn(client.getChat(), 'addHistory');
      registry.registerTool(ping);

      const response = { ...call, response: { result: 'file contents' } };
      await run(type, {}, [{ functionResponse: response }]);
      expect(setTools).toHaveBeenCalledTimes(1);
      // Chat repair can move the response ahead of an intervening reminder.
      expect(addHistory).not.toHaveBeenCalled();
      const index = lastRequest.findIndex(
        (p) => p.functionCall?.id === call.id,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      expect(lastRequest[index + 1]?.functionResponse).toEqual(response);
      expect(pingReminders()).toHaveLength(0);

      await run();
      expect(pingReminders()).toHaveLength(1);
    },
  );

  it('leaves queued reminders for the foreground turn during a concurrent side query', async () => {
    const { client, config, registry, run } = await setup({ bridge: true });
    registerLateTools(config, registry);
    await client.setTools();

    await run(SendMessageType.UserQuery, { isConcurrentSideQuery: true });
    expect(pingReminders()).toHaveLength(0);
    expect(serverReminders()).toHaveLength(0);
    expect(imageReminders()).toHaveLength(0);

    await run();
    expect(pingReminders()).toHaveLength(1);
    expect(serverReminders()).toHaveLength(1);
    expect(imageReminders()).toHaveLength(1);
  });

  it('drains only MCP reminders on retry and preserves them across retries', async () => {
    const { client, config, registry, run } = await setup({ bridge: true });
    await client.addHistory({
      role: 'user',
      parts: [{ text: 'failed prompt' }],
    });
    registerLateTools(config, registry);
    const priv = client as unknown as {
      drainSkillAndCommandReminders(): Promise<void>;
      drainAgentReminders(): Promise<void>;
    };
    const skillDrain = vi.spyOn(priv, 'drainSkillAndCommandReminders');
    const agentDrain = vi.spyOn(priv, 'drainAgentReminders');

    const checkRetry = () => {
      expect(lastRequest.some((p) => p.text === 'failed prompt')).toBe(false);
      expect(lastRequest.filter((p) => p.text === 'hello')).toHaveLength(1);
      expect(pingReminders()).toHaveLength(1);
      expect(serverReminders()).toHaveLength(1);
      expect(imageReminders()).toHaveLength(0);
      expect(skillDrain).not.toHaveBeenCalled();
      expect(agentDrain).not.toHaveBeenCalled();
    };
    await run(SendMessageType.Retry);
    checkRetry();
    // Leave the retried prompt unanswered, as if dispatch failed again.
    client.truncateHistory(client.getHistory().length - 1);
    await run(SendMessageType.Retry);
    checkRetry();

    await run();
    expect(imageReminders()).toHaveLength(1);
    expect(skillDrain).toHaveBeenCalledTimes(1);
    expect(agentDrain).toHaveBeenCalledTimes(1);
  });

  it('sends with the previous tools after a failed refresh and retries next turn', async () => {
    const { registry, setTools, run } = await setup();
    registry.registerTool(ping);
    setTools.mockRejectedValueOnce(new Error('refresh failed'));

    await run();
    expect(setTools).toHaveBeenCalledTimes(1);
    expect(requestTools).toHaveLength(1);
    expect(requestTools[0]).not.toContain(ping.name);

    await run();
    expect(setTools).toHaveBeenCalledTimes(2);
    expect(requestTools[1]).toContain(ping.name);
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
