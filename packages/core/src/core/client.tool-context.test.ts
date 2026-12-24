/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  getCurrentAgentId,
  getRuntimeContentGenerator,
  runWithAgentContext,
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from '../agents/runtime/agent-context.js';
import { AgentCore } from '../agents/runtime/agent-core.js';
import {
  isTeammate,
  runWithTeammateIdentity,
} from '../agents/team/identity.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { AskUserQuestionTool } from '../tools/askUserQuestion.js';
import {
  AskUserQuestionAsyncTool,
  WaitForUserInputTool,
} from '../tools/async-user-question.js';
import { ReadFileTool } from '../tools/read-file.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import type { ContentGenerator } from './contentGenerator.js';
import { LlmChat } from './llm-chat.js';

const video: RuntimeContentGeneratorView = {
  contentGenerator: {} as ContentGenerator,
  contentGeneratorConfig: { model: 'fast', modalities: { video: true } },
};

function setup() {
  const config = makeFakeConfig({ experimentalZedIntegration: true });
  config['contentGeneratorConfig'] = { model: 'main', modalities: {} };
  const registry = new ToolRegistry(config);
  config['toolRegistry'] = registry;
  registry.registerFactory(
    ToolNames.READ_FILE,
    async () => new ReadFileTool(config),
  );
  return { config, registry };
}

describe('tool declarations across agent contexts', () => {
  it('keeps main tools stable until the main model changes', async () => {
    const { config, registry } = setup();
    config.setAsyncUserQuestionHostSupported(true);
    registry.registerTool(new AskUserQuestionTool(config));
    registry.registerTool(new AskUserQuestionAsyncTool(config));
    registry.registerTool(new WaitForUserInputTool(config));
    const client = config.getLlmClient();
    const chat = new LlmChat(config);
    client['chat'] = chat;
    const tools = () => JSON.stringify(chat.getGenerationConfig().tools);

    await client.setTools();
    const initial = tools();
    expect(initial).not.toContain('watch a video');
    expect(chat.getGenerationConfig().tools).toMatchObject([
      {
        functionDeclarations: expect.arrayContaining([
          expect.objectContaining({ name: ToolNames.READ_FILE }),
          expect.objectContaining({ name: ToolNames.ASK_USER_QUESTION_ASYNC }),
          expect.objectContaining({ name: ToolNames.WAIT_FOR_USER_INPUT }),
        ]),
      },
    ]);

    await runWithRuntimeContentGenerator(video, async () => {
      await client.setTools();
      expect(tools()).toBe(initial);
      expect(getRuntimeContentGenerator()).toBe(video);
    });

    await runWithAgentContext('explore', async () => {
      await client.setTools();
      expect(tools()).toBe(initial);
      expect(getCurrentAgentId()).toBe('explore');
    });

    config['contentGeneratorConfig'] = video.contentGeneratorConfig;
    await client.setTools();
    expect(tools()).toContain('watch a video');
  });

  it('warms lazy main tools outside the triggering teammate and model', async () => {
    const { config, registry } = setup();
    const client = config.getLlmClient();
    client['chat'] = new LlmChat(config);
    let teammateAtConstruction: boolean | undefined;
    registry.registerFactory(ToolNames.ASK_USER_QUESTION, async () => {
      teammateAtConstruction = isTeammate();
      return new AskUserQuestionTool(config);
    });
    await runWithTeammateIdentity(
      {
        agentId: 'worker@team',
        agentName: 'worker',
        teamName: 'team',
        isTeamLead: false,
      },
      () => runWithRuntimeContentGenerator(video, () => client.setTools()),
    );
    expect(teammateAtConstruction).toBe(false);
    expect(registry.getTool(ToolNames.READ_FILE)?.description).not.toContain(
      'watch a video',
    );
  });

  it('prepares tools with the child model before its first reasoning step', async () => {
    const { config } = setup();
    const agent = new AgentCore(
      'explore',
      config,
      { systemPrompt: '' },
      { model: 'fast' },
      { max_turns: 1 },
      { tools: [ToolNames.READ_FILE] },
      undefined,
      undefined,
      video,
    );
    const audio = {
      ...video,
      contentGeneratorConfig: { model: 'parent', modalities: { audio: true } },
    };
    await runWithRuntimeContentGenerator(audio, async () => {
      const [read] = await runWithAgentContext('explore', () =>
        agent.prepareTools(),
      );
      expect(read.description).toContain('watch a video');
      expect(read.description).not.toContain('listen to an audio file');
      expect(getRuntimeContentGenerator()).toBe(audio);
    });
  });
});
