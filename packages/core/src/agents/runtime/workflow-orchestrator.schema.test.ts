/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GenerateContentResponse } from '@google/genai';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  LlmChat,
  StreamEventType,
  type StreamEvent,
} from '../../core/llm-chat.js';
import { SkillManager } from '../../skills/skill-manager.js';
import { SubagentManager } from '../../subagents/subagent-manager.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import {
  fnCall,
  modelChunk,
  streamOf,
} from '../../test-utils/model-fixtures.js';
import { ToolNames } from '../../tools/tool-names.js';
import { ToolRegistry } from '../../tools/tool-registry.js';
import { AgentHeadless } from './agent-headless.js';
import { createProductionDispatch } from './workflow-orchestrator.js';

it('keeps structured_output when a workflow subagent excludes skill', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(path.join(tmpdir(), 'workflow-schema-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const config = makeFakeConfig({ cwd: root, targetDir: root });
  vi.spyOn(config.storage, 'getProjectDir').mockReturnValue(root);
  vi.spyOn(config, 'getSkillManager').mockReturnValue(new SkillManager(config));
  vi.spyOn(config, 'getSubagentManager').mockReturnValue(
    new SubagentManager(config),
  );
  const parent = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(parent);
  const create = vi.spyOn(AgentHeadless, 'create');

  const output = ToolNames.STRUCTURED_OUTPUT;
  const response = new GenerateContentResponse();
  response.candidates = [
    { content: { role: 'model', parts: [fnCall(output, { score: 1 }, 'id')] } },
  ];
  const send = vi
    .spyOn(LlmChat.prototype, 'sendMessageStream')
    .mockResolvedValueOnce(
      streamOf<StreamEvent>({ type: StreamEventType.CHUNK, value: response }),
    )
    .mockResolvedValue(
      streamOf<StreamEvent>({
        type: StreamEventType.CHUNK,
        value: modelChunk([{ text: 'Done.' }]),
      }),
    );

  const result = await createProductionDispatch(config)('Score', {
    schema: { type: 'object', required: ['score'] },
    tools: [output],
  });
  const child = create.mock.calls[0][1];
  expect(child.getSkillManager()).toBeNull();
  expect(child.getToolRegistry().getAllToolNames()).not.toContain(
    ToolNames.SKILL,
  );
  expect(send.mock.calls[0][1].config?.tools).toMatchObject([
    { functionDeclarations: [{ name: output }] },
  ]);
  expect(result).toEqual({ score: 1 });
  expect(parent.getTool(output)).toBeUndefined();
});
