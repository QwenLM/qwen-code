/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import type { Config } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { SubagentManager } from './subagent-manager.js';
import type { SubagentConfig } from './types.js';

const mockAgentHeadlessCreate = vi.hoisted(() => vi.fn());
vi.mock('../agents/runtime/agent-headless.js', () => ({
  AgentHeadless: { create: mockAgentHeadlessCreate },
  ContextState: class {},
}));

const mockCreateContentGenerator = vi.hoisted(() => vi.fn());
vi.mock('../core/contentGenerator.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/contentGenerator.js')>()),
  createContentGenerator: mockCreateContentGenerator,
}));

const agentFile = (frontmatter: string) =>
  [
    '---',
    'name: effort-agent',
    'description: An agent that reviews code',
    ...frontmatter.split('\n').filter(Boolean),
    '---',
    '',
    'You are a careful code reviewer.',
    '',
  ].join('\n');

describe('Subagent frontmatter effort', () => {
  let tmpDir: string;
  let manager: SubagentManager;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-effort-'));
    manager = new SubagentManager(makeFakeConfig({ cwd: tmpDir }));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const parse = async (frontmatter: string) => {
    const file = path.join(tmpDir, 'effort-agent.md');
    await fs.writeFile(file, agentFile(frontmatter), 'utf8');
    return manager.parseSubagentFile(file, 'project');
  };

  describe('parsing', () => {
    it('reads an `effort` tier from frontmatter', async () => {
      const config = await parse('effort: low');

      expect(config.effort).toBe('low');
    });

    it.each([
      ['x-high', 'xhigh'],
      ['MAX', 'max'],
      ['med', 'medium'],
      [' High ', 'high'],
    ])('accepts the forms /effort accepts (%s)', async (raw, tier) => {
      const config = await parse(`effort: "${raw}"`);

      expect(config.effort).toBe(tier);
    });

    it('leaves `effort` unset when the frontmatter has none', async () => {
      const config = await parse('');

      expect(config.effort).toBeUndefined();
    });

    it.each([
      ['a tier that does not exist', 'effort: extreme'],
      ['an empty value', 'effort: ""'],
      // Claude Code also takes an integer budget here; qwen-code does not yet.
      ['an integer budget', 'effort: 3'],
      ['a boolean', 'effort: true'],
    ])('drops %s', async (_label, frontmatter) => {
      const config = await parse(frontmatter);

      expect(config.effort).toBeUndefined();
    });
  });

  describe('serializeSubagent', () => {
    it('round-trips `effort`', async () => {
      const config = await parse('effort: high');

      const serialized = manager.serializeSubagent(config);
      const file = path.join(tmpDir, 'saved-agent.md');
      await fs.writeFile(file, serialized, 'utf8');

      expect(serialized).toContain('effort: high');
      expect((await manager.parseSubagentFile(file, 'project')).effort).toBe(
        'high',
      );
    });

    it('writes no `effort` when the definition has none', async () => {
      const config = await parse('');

      expect(manager.serializeSubagent(config)).not.toContain('effort:');
    });
  });

  describe('convertToRuntimeConfig', () => {
    const sessionAgent: SubagentConfig = {
      name: 'effort-agent',
      description: 'An agent that reviews code',
      systemPrompt: 'You are a careful code reviewer.',
      level: 'session',
    };

    it("carries `effort` as the agent's reasoning effort", async () => {
      const runtime = await manager.convertToRuntimeConfig({
        ...sessionAgent,
        effort: 'low',
      });

      expect(runtime.modelConfig.reasoningEffort).toBe('low');
      expect(runtime.modelConfig.model).toBeUndefined();
    });

    it('keeps `effort` beside a declared model', async () => {
      const runtime = await manager.convertToRuntimeConfig({
        ...sessionAgent,
        model: 'custom-model',
        effort: 'xhigh',
      });

      expect(runtime.modelConfig).toEqual({
        model: 'custom-model',
        reasoningEffort: 'xhigh',
      });
    });

    it('leaves the reasoning effort unset without `effort`', async () => {
      const runtime = await manager.convertToRuntimeConfig(sessionAgent);

      expect(runtime.modelConfig).toEqual({});
    });
  });

  describe('createAgentHeadless', () => {
    let config: Config;

    beforeEach(() => {
      config = makeFakeConfig({ cwd: tmpDir });
      vi.spyOn(config, 'getProjectRoot').mockReturnValue(tmpDir);
      // The rebuilt registry copies what this one holds; the lists name tools
      // both halves of the deferred-tool bridge would ask about.
      vi.spyOn(config, 'getToolRegistry').mockReturnValue({
        warmAll: vi.fn().mockResolvedValue(undefined),
        getAllTools: vi.fn().mockReturnValue([]),
        getAllToolNames: vi
          .fn()
          .mockReturnValue([
            ToolNames.READ_FILE,
            ToolNames.SKILL,
            ToolNames.TOOL_SEARCH,
            ToolNames.TOOL_CALL,
          ]),
        isPermissionDeferred: vi.fn().mockReturnValue(false),
        tools: new Map(),
        mcpAppTools: new Map(),
      } as unknown as ToolRegistry);
      vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
        model: 'parent-model',
        authType: AuthType.USE_OPENAI,
        apiKey: 'parent-key',
      } as ReturnType<Config['getContentGeneratorConfig']>);
      vi.spyOn(config, 'getModelsConfig').mockReturnValue({
        getResolvedModel: vi.fn().mockReturnValue(undefined),
        getGenerationConfig: vi.fn().mockReturnValue({}),
      } as unknown as ReturnType<Config['getModelsConfig']>);
      mockAgentHeadlessCreate.mockResolvedValue({
        execute: vi.fn(),
        getResult: vi.fn(),
      });
      mockCreateContentGenerator.mockResolvedValue({
        generateContentStream: vi.fn(),
      });
    });

    afterEach(() => {
      mockAgentHeadlessCreate.mockReset();
      mockCreateContentGenerator.mockReset();
    });

    const definition: SubagentConfig = {
      name: 'effort-agent',
      description: 'An agent that reviews code',
      systemPrompt: 'You are a careful code reviewer.',
      level: 'session',
      effort: 'low',
    };
    /** The model configuration handed to the agent, by its parameter slot. */
    const modelConfigOfAgent = () =>
      mockAgentHeadlessCreate.mock.calls[0]?.[3] as
        | { reasoningEffort?: string }
        | undefined;
    /** The provider settings the agent's own generator was created with. */
    const generatorSettings = () =>
      mockCreateContentGenerator.mock.calls[0]?.[0] as
        | { model?: string; reasoning?: { effort?: string } }
        | undefined;

    it('gives the agent the effort of its definition', async () => {
      await manager.createAgentHeadless(definition, config);

      expect(modelConfigOfAgent()).toMatchObject({ reasoningEffort: 'low' });
      // The tier lands on a generator of the agent's own, not the session's.
      expect(generatorSettings()).toMatchObject({
        model: 'parent-model',
        reasoning: { effort: 'low' },
      });
    });

    it('lets an effort passed at spawn time replace the definition', async () => {
      await manager.createAgentHeadless(definition, config, {
        modelConfigOverrides: { reasoningEffort: 'max' },
      });

      expect(modelConfigOfAgent()).toMatchObject({ reasoningEffort: 'max' });
      expect(generatorSettings()).toMatchObject({
        reasoning: { effort: 'max' },
      });
    });

    it('keeps the effort of the definition when only a model is passed at spawn time', async () => {
      await manager.createAgentHeadless(definition, config, {
        modelConfigOverrides: { model: 'other-model' },
      });

      expect(modelConfigOfAgent()).toEqual({
        reasoningEffort: 'low',
        model: 'other-model',
      });
    });

    it('hands an agent without `effort` no reasoning effort', async () => {
      await manager.createAgentHeadless(
        { ...definition, effort: undefined },
        config,
      );

      expect(modelConfigOfAgent()?.reasoningEffort).toBeUndefined();
      expect(mockCreateContentGenerator).not.toHaveBeenCalled();
    });
  });
});
