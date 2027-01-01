/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import type { SubSessionRestrictions } from '../config/sub-session-spawner.js';
import { CreateSubSessionTool } from '../tools/create-sub-session.js';
import { ToolMode } from '../tools/code-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import { getMainSessionBaseSystemPrompt, LlmClient } from './client.js';

type Harness = {
  config: Config;
  chat: { setSystemInstruction: ReturnType<typeof vi.fn> };
  getMainSessionSystemInstruction(): string;
  refreshSystemInstruction(): Promise<void>;
};

function makeHarness(options: {
  spawner?: boolean;
  declared: string[];
  deferred?: string[];
  agentReachable?: boolean;
  toolMode?: ToolMode;
}) {
  let localSubSessionReachable = false;
  let spawner: unknown = options.spawner ? vi.fn() : undefined;
  const declaredSnapshot = new Set(options.declared);
  const registry = {
    warmAll: vi.fn().mockResolvedValue(undefined),
    getFunctionDeclarations: vi.fn(() =>
      options.declared.map((name) => ({ name })),
    ),
    getDeferredToolSummary: vi.fn(() =>
      (options.deferred ?? []).map((name) => ({ name, description: name })),
    ),
  };
  const config = {
    getModel: () => 'gpt-4',
    getSystemPrompt: () => undefined,
    getOutputStyle: () => undefined,
    getExperimentalZedIntegration: () => true,
    isInteractive: () => true,
    isTodoWriteEnabled: () => false,
    getCodeModeOnly: () => options.toolMode === ToolMode.CodeModeOnly,
    getToolMode: () => options.toolMode ?? ToolMode.Direct,
    getToolRegistry: () => registry,
    getSubSessionSpawner: () => spawner,
    getPromptToolSnapshot: () => declaredSnapshot,
    getPromptAgentReachable: () => options.agentReachable ?? true,
    getPromptLocalSubSessionReachable: () => localSubSessionReachable,
    setPromptLocalSubSessionReachable: vi.fn((reachable: boolean) => {
      localSubSessionReachable = reachable;
    }),
  } as unknown as Config;

  const client = Object.create(LlmClient.prototype) as Harness;
  client.config = config;
  client.chat = { setSystemInstruction: vi.fn() };
  client.getMainSessionSystemInstruction = () =>
    getMainSessionBaseSystemPrompt(config);

  return {
    client,
    chat: client.chat,
    registry,
    setSpawner: (next: unknown) => {
      spawner = next;
    },
  };
}

describe('LlmClient local sub-session orchestration gating', () => {
  it('enables daemon orchestration when create_sub_session is bridge-reachable with a spawner', async () => {
    const { client, chat } = makeHarness({
      spawner: true,
      declared: [ToolNames.TOOL_SEARCH, ToolNames.TOOL_CALL],
      deferred: [ToolNames.CREATE_SUB_SESSION],
    });

    await client.refreshSystemInstruction();

    const instruction = chat.setSystemInstruction.mock.calls[0]?.[0] as string;
    expect(instruction).toContain('Prefer create_sub_session');
    expect(instruction).toContain('isolation: "worktree"');
    expect(instruction).toContain('notifyOnCompletion: true');
    expect(instruction).toContain('baseSessionId or baseRef');
  });

  it('enables daemon orchestration when create_sub_session is directly declared with a spawner', async () => {
    const { client, chat } = makeHarness({
      spawner: true,
      declared: [ToolNames.CREATE_SUB_SESSION],
    });

    await client.refreshSystemInstruction();

    const instruction = chat.setSystemInstruction.mock.calls[0]?.[0] as string;
    expect(instruction).toContain('Prefer create_sub_session');
  });

  it('keeps daemon flags out when no local spawner exists (e.g. Hosted or plain CLI)', async () => {
    const { client, chat, registry } = makeHarness({
      spawner: false,
      declared: [ToolNames.CREATE_SUB_SESSION],
      agentReachable: false,
    });

    await client.refreshSystemInstruction();

    const instruction = chat.setSystemInstruction.mock.calls[0]?.[0] as string;
    expect(instruction).toContain('**Task Orchestration:**');
    expect(instruction).not.toContain('isolation: "worktree"');
    expect(instruction).not.toContain('notifyOnCompletion');
    expect(registry.getFunctionDeclarations).not.toHaveBeenCalled();
  });

  it('leaves CodeModeOnly prompts untouched even when a spawner is wired', async () => {
    const { client, chat } = makeHarness({
      spawner: true,
      declared: [ToolNames.EXEC, ToolNames.CREATE_SUB_SESSION],
      toolMode: ToolMode.CodeModeOnly,
    });

    await client.refreshSystemInstruction();

    const instruction = chat.setSystemInstruction.mock.calls[0]?.[0] as string;
    expect(instruction).not.toContain('**Task Orchestration:**');
  });

  it('does not enable daemon orchestration when create_sub_session is disabled or bridge is incomplete', async () => {
    const disabled = makeHarness({
      spawner: true,
      declared: [ToolNames.TOOL_SEARCH, ToolNames.TOOL_CALL],
      deferred: [],
    });
    await disabled.client.refreshSystemInstruction();
    expect(
      disabled.chat.setSystemInstruction.mock.calls[0]?.[0] as string,
    ).not.toContain('Prefer create_sub_session');

    const noBridge = makeHarness({
      spawner: true,
      declared: [ToolNames.TOOL_SEARCH],
      deferred: [ToolNames.CREATE_SUB_SESSION],
    });
    await noBridge.client.refreshSystemInstruction();
    expect(
      noBridge.chat.setSystemInstruction.mock.calls[0]?.[0] as string,
    ).not.toContain('Prefer create_sub_session');
  });

  it.each<Partial<SubSessionRestrictions>>([
    { depthLimited: true },
    { standalone: true },
    { recordingDisabled: true },
    { standalone: true, recordingDisabled: true },
  ])('aligns the system instruction and catalog with %o', (limits) => {
    const config = new Config({
      cwd: process.cwd(),
      targetDir: process.cwd(),
      model: 'test-model',
      debugMode: false,
      chatRecording: !limits.recordingDisabled,
      usageStatisticsEnabled: false,
      overrideExtensions: [],
    });
    if (limits.depthLimited) config.setSubSessionDepthLimited();
    if (limits.standalone) config.setSessionSource('standalone');
    config.setPromptLocalSubSessionReachable(true);
    config.setPromptToolSnapshot(new Set([ToolNames.CREATE_SUB_SESSION]));
    const instruction = getMainSessionBaseSystemPrompt(config);
    const { description } = new CreateSubSessionTool(config);
    const hint = description.split('\n')[0]!;
    const delegate = !limits.depthLimited;
    const worktree = delegate && !limits.standalone;
    if (limits.depthLimited) {
      expect(instruction).not.toContain('**Task Orchestration:**');
      config.setPromptAgentReachable(true);
      const withAgent = getMainSessionBaseSystemPrompt(config);
      expect(withAgent).toContain('Proactively parallelize');
      expect(withAgent).not.toContain('Prefer persistent sessions');
    }
    expect(hint.length).toBeLessThanOrEqual(160);
    expect(hint.includes('worktree')).toBe(worktree);
    expect(hint.includes('Prefer create_sub_session')).toBe(delegate);
    for (const text of [instruction, description]) {
      expect(text.includes('Prefer create_sub_session')).toBe(delegate);
      expect(text.includes('isolation: "worktree"')).toBe(worktree);
      expect(text.includes('baseSessionId')).toBe(worktree);
      expect(text.includes('baseRef')).toBe(worktree);
      expect(text.includes('notifyOnCompletion: true')).toBe(
        delegate && !limits.recordingDisabled,
      );
      if (limits.recordingDisabled) {
        expect(text).toContain('completion: "first-turn"');
        expect(text).not.toContain('completion: "sent"');
      }
    }
  });

  it('clears daemon orchestration if the spawner is removed before a refresh', async () => {
    const { client, chat, setSpawner } = makeHarness({
      spawner: true,
      declared: [ToolNames.TOOL_SEARCH, ToolNames.TOOL_CALL],
      deferred: [ToolNames.CREATE_SUB_SESSION],
    });

    await client.refreshSystemInstruction();
    expect(chat.setSystemInstruction.mock.calls[0]?.[0] as string).toContain(
      'Prefer create_sub_session',
    );

    setSpawner(undefined);
    await client.refreshSystemInstruction();
    expect(
      chat.setSystemInstruction.mock.calls[1]?.[0] as string,
    ).not.toContain('Prefer create_sub_session');
  });
});
