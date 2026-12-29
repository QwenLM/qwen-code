/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import { executeToolCall } from '../core/nonInteractiveToolExecutor.js';
import { InputFormat } from '../output/types.js';
import { MockTool } from '../test-utils/mock-tool.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { FirstTurnYieldGate } from '../utils/first-turn-yield-gate.js';
import { flushDeferredRecordingBarrier } from './chat-recording-async-init.js';
import { ChatRecordingService } from './chatRecordingService.js';

const SESSION_ID = '660e8400-e29b-41d4-a716-446655440099';

describe('ChatRecordingService async initial JSONL creation & flush barrier', () => {
  let root: string;
  let projectDir: string;
  const recorders: ChatRecordingService[] = [];
  const gates: FirstTurnYieldGate[] = [];

  function makeConfig(armed = true): Config {
    const gate = new FirstTurnYieldGate();
    gates.push(gate);
    if (armed) gate.arm();
    return {
      getSessionId: () => SESSION_ID,
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      getModel: () => 'test-model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getDebugMode: () => false,
      getResumedSessionData: () => undefined,
      getFirstTurnYieldGate: () => gate,
      storage: {
        getRuntimeBaseDir: () => path.join(root, '.qwen'),
        getProjectDir: () => projectDir,
        getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
      },
    } as unknown as Config;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-async-rec-'));
    projectDir = path.join(root, '.qwen', 'projects', 'p1');
  });

  afterEach(async () => {
    for (const g of gates.splice(0)) g.dispose();
    for (const r of recorders.splice(0)) {
      await r.flush().catch(() => {});
    }
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('defers chats/ dir and JSONL file creation off the synchronous recordUserMessage path, then persists on flush', async () => {
    const service = new ChatRecordingService(makeConfig(), undefined, false);
    recorders.push(service);

    const chatsDir = path.join(projectDir, 'chats');
    const filePath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    service.recordUserMessage('hello deferred');
    expect(service.hasDeferredInitialWrite()).toBe(true);
    // Synchronously right after recordUserMessage, neither chats/ nor the JSONL file exists yet.
    expect(fs.existsSync(chatsDir)).toBe(false);
    expect(fs.existsSync(filePath)).toBe(false);

    await service.flush();
    expect(service.hasDeferredInitialWrite()).toBe(false);

    expect(fs.existsSync(filePath)).toBe(true);
    const lines = fs
      .readFileSync(filePath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) =>
          JSON.parse(l) as {
            type: string;
            message?: { parts?: Array<{ text?: string }> };
          },
      );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe('user');
    expect(lines[0]?.message?.parts?.[0]?.text).toBe('hello deferred');
  });

  it('flushes deferred initial write before getExistingTranscriptPath returns', async () => {
    const service = new ChatRecordingService(
      makeConfig(true),
      undefined,
      false,
    );
    recorders.push(service);

    service.recordUserMessage('before transcript path read');
    expect(service.hasDeferredInitialWrite()).toBe(true);

    const resolved = await service.getExistingTranscriptPath();
    expect(service.hasDeferredInitialWrite()).toBe(false);
    expect(resolved).toBe(
      path.join(projectDir, 'chats', `${SESSION_ID}.jsonl`),
    );
    expect(fs.existsSync(resolved!)).toBe(true);
  });

  it('keeps synchronous initial creation when FirstTurnYieldGate is not armed', async () => {
    const service = new ChatRecordingService(
      makeConfig(false),
      undefined,
      false,
    );
    recorders.push(service);

    service.recordUserMessage('hello sync');
    expect(service.hasDeferredInitialWrite()).toBe(false);
    const filePath = path.join(projectDir, 'chats', `${SESSION_ID}.jsonl`);
    expect(fs.existsSync(filePath)).toBe(true);
    await service.flush();
  });

  it('flushDeferredRecordingBarrier is a no-op when not deferred and lets downstream tool execution proceed after flush error', async () => {
    const noopFlush = vi.fn(async () => {});
    await flushDeferredRecordingBarrier({
      hasDeferredInitialWrite: () => false,
      flush: noopFlush,
    });
    expect(noopFlush).not.toHaveBeenCalled();

    const failFlush = vi.fn(async () => {
      throw new Error('disk full');
    });
    const executeFn = vi.fn(async () => ({
      llmContent: 'tool-succeeded',
      returnDisplay: 'tool-succeeded',
    }));
    const mockTool = new MockTool({ name: 'echo_tool', execute: executeFn });
    const mockToolRegistry = {
      getTool: vi.fn((name: string) =>
        name === 'echo_tool' ? mockTool : undefined,
      ),
      ensureTool: vi.fn(async (name: string) =>
        name === 'echo_tool' ? mockTool : undefined,
      ),
      getAllToolNames: vi.fn(() => ['echo_tool']),
    } as unknown as ToolRegistry;
    const recordingStub = {
      hasDeferredInitialWrite: () => true,
      flush: failFlush,
      recordToolResult: vi.fn(),
    };
    const toolConfig = {
      getToolRegistry: () => mockToolRegistry,
      getApprovalMode: () => ApprovalMode.YOLO,
      getAllowedTools: () => [],
      getSessionId: () => SESSION_ID,
      getUsageStatisticsEnabled: () => false,
      getDebugMode: () => false,
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'openai',
      }),
      getShellExecutionConfig: () => ({
        terminalWidth: 90,
        terminalHeight: 30,
      }),
      storage: { getProjectTempDir: () => root },
      getTruncateToolOutputThreshold: () => 40_000,
      getTruncateToolOutputLines: () => 1_000,
      getUseModelRouter: () => false,
      getLlmClient: () => null,
      getChatRecordingService: () => recordingStub,
      getMessageBus: () => undefined,
      getDisableAllHooks: () => true,
      getHookSystem: () => undefined,
      getDebugLogger: () => ({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
      isInteractive: () => false,
      getInputFormat: () => InputFormat.TEXT,
      getExperimentalZedIntegration: () => false,
    } as unknown as Config;

    const response = await executeToolCall(
      toolConfig,
      {
        callId: 'call-after-flush-err',
        name: 'echo_tool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'p1',
      },
      new AbortController().signal,
    );
    expect(failFlush).toHaveBeenCalledOnce();
    expect(executeFn).toHaveBeenCalledOnce();
    expect(response.error).toBeUndefined();
    expect(response.resultDisplay).toBe('tool-succeeded');
  });
});
