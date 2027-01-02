/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { TeamManager } from '../../agents/team/TeamManager.js';
import type { Config } from '../../config/config.js';
import { BuiltinAgentRegistry } from '../../subagents/builtin-agents.js';
import type { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { partToString } from '../../utils/partUtils.js';
import { ToolNames } from '../tool-names.js';
import { AgentTool, type AgentParams } from './agent.js';

const definition: SubagentConfig = {
  name: 'file-search',
  description: 'Search the repository',
  systemPrompt: 'Search the repository',
  level: 'project',
  filePath: '/test/project/.qwen/agents/file-search.md',
};

const executor = { kind: 'acp', command: 'test-executor' } as const;

function makeTeam() {
  const spawnTeammate = vi
    .fn<TeamManager['spawnTeammate']>()
    .mockResolvedValue(undefined);
  const manager = { spawnTeammate } as unknown as TeamManager;
  return { manager, spawnTeammate };
}

async function setup(overrides: Partial<Config> = {}) {
  const loadSubagent = vi
    .fn<SubagentManager['loadSubagent']>()
    .mockResolvedValue(definition);
  const createAgentHeadless = vi.fn<SubagentManager['createAgentHeadless']>();
  const resolveModelGrade = vi.fn<SubagentManager['resolveModelGrade']>();
  const subagentManager = {
    loadSubagent,
    createAgentHeadless,
    addChangeListener: () => () => {},
    getAvailableModelGrades: () => new Map(),
    listSubagents: async () => [definition],
    resolveModelGrade,
  };
  const getTeamManager = vi
    .fn<Config['getTeamManager']>()
    .mockReturnValue(null);
  const config = {
    getTeamManager,
    getCwd: () => '/test/project',
    getMaxSubagentDepth: () => 5,
    getSubagentManager: () => subagentManager,
    getLlmClient: () => undefined,
    getExperimentalZedIntegration: () => false,
    isInteractive: () => false,
    isAgentTeamEnabled: () => true,
    isTodoWriteEnabled: () => false,
    ...overrides,
  } as unknown as Config;
  const tool = new AgentTool(config);
  await tool.refreshSubagents();
  const build = (overrides: Partial<AgentParams> = {}) =>
    tool.build({
      description: 'Search files',
      prompt: 'Find TypeScript files',
      subagent_type: definition.name,
      ...overrides,
    });
  return {
    build,
    createAgentHeadless,
    getTeamManager,
    loadSubagent,
    resolveModelGrade,
    tool,
  };
}

describe('AgentTool launch approvals with somebody to answer', () => {
  const confirm = async (
    extra: Partial<SubagentConfig>,
    params: Partial<AgentParams> = {},
  ) => {
    const context = await setup({ isInteractive: () => true });
    context.loadSubagent.mockResolvedValue({ ...definition, ...extra });
    const invocation = context.build(params);
    expect(await invocation.getDefaultPermission()).toBe('ask');
    const details = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    return { ...context, invocation, details };
  };

  it.each<[string, Partial<SubagentConfig>, Partial<AgentParams>]>([
    ['This agent starts an external executor.', { executor }, {}],
    ['This agent starts MCP servers.', { mcpServers: { db: {} } }, {}],
    ['This agent starts hooks.', { hooks: { PreToolUse: [] } }, {}],
    [
      'This agent starts an external executor, hooks. It creates a Git worktree.',
      { executor, hooks: { Stop: [] } },
      { isolation: 'worktree' },
    ],
    ['It works in the Git worktree review.', {}, { working_dir: 'review' }],
  ])('tells the user: %s', async (text, extra, params) => {
    expect((await confirm(extra, params)).details).toMatchObject({
      type: 'info',
      prompt: `Search files\n\n${text}`,
      autoEditAsks: true,
      renderPromptAsPlainText: true,
    });
  });

  it.each<[string, Partial<SubagentConfig>, Partial<AgentParams>]>([
    ['a plain agent', {}, {}],
    ['a fork', { executor }, { subagent_type: 'fork' }],
  ])('confirms %s as before', async (_name, extra, params) => {
    const { details } = await confirm(extra, params);
    expect(details).toMatchObject({ type: 'info', prompt: 'Search files' });
    expect(details).not.toHaveProperty('autoEditAsks');
  });

  it('runs the definition it confirmed, not a later one', async () => {
    const { details, invocation, loadSubagent, resolveModelGrade } =
      await confirm({}, { run_in_background: false });
    expect(details).not.toHaveProperty('autoEditAsks');
    loadSubagent.mockResolvedValue({ ...definition, executor });
    await invocation.execute(new AbortController().signal);
    expect(resolveModelGrade).toHaveBeenCalledExactlyOnceWith(
      undefined,
      definition,
    );
  });
});

describe('AgentTool read-only delegation in Plan', () => {
  const explore = BuiltinAgentRegistry.getBuiltinAgent('Explore')!;

  it.each<[string, Partial<SubagentConfig>, Partial<AgentParams>?]>([
    ['a project shadow', { level: 'project' }],
    ['a custom session agent', { level: 'session' }],
    ['an unmarked definition', { isBuiltin: false }],
    ['a different built-in', { name: 'general-purpose' }],
    ['an overridden mode', { approvalMode: 'auto-edit' }],
    ['inherited tools', { tools: [] }],
    ['unrestricted tools', { tools: ['*'] }],
    ['a write tool', { tools: [ToolNames.WRITE_FILE] }],
    ['an external executor', { executor }],
    ['a container', { executionBackend: 'container' }],
    ['hooks', { hooks: { Stop: [] } }],
    ['MCP servers', { mcpServers: { db: {} } }],
    ['a new worktree', {}, { isolation: 'worktree' }],
    ['an existing worktree', {}, { working_dir: 'review' }],
    ['a named teammate', {}, { name: 'searcher' }],
    ['a fork', {}, { subagent_type: 'fork' }],
  ])('keeps %s under Plan approval', async (_name, extra, params) => {
    const { build, loadSubagent } = await setup();
    loadSubagent.mockResolvedValue({ ...explore, ...extra });
    const invocation = build({ subagent_type: 'Explore', ...params });
    expect(await invocation.isReadOnlyForPlan?.()).toBe(false);
  });

  it('checks the session execution backend', async () => {
    const { build, loadSubagent } = await setup({
      getAgentExecutionBackend: () => 'container',
      getExecutionEnvironmentFactory: () => vi.fn(),
    });
    loadSubagent.mockResolvedValue(explore);
    const invocation = build({ subagent_type: 'Explore' });
    expect(await invocation.isReadOnlyForPlan?.()).toBe(false);
  });

  it('keeps a failed backend check in Plan', async () => {
    const backend = vi.fn<Config['getAgentExecutionBackend']>();
    const { build, loadSubagent } = await setup({
      getAgentExecutionBackend: backend,
    });
    loadSubagent.mockResolvedValue(explore);
    const invocation = build({ subagent_type: 'Explore' });
    backend.mockImplementation(() => {
      throw new Error('unavailable backend');
    });
    expect(await invocation.isReadOnlyForPlan?.()).toBe(false);
  });

  it('does not fall through to the built-in when lookup fails', async () => {
    const { build, loadSubagent } = await setup();
    loadSubagent.mockRejectedValue(new Error('invalid definition'));
    const invocation = build({ subagent_type: 'Explore' });
    expect(await invocation.isReadOnlyForPlan?.()).toBe(false);
  });
});

describe('AgentTool one-shot launch approvals', () => {
  it.each<[string, Partial<SubagentConfig>, 'allow' | 'ask']>([
    ['a plain definition', {}, 'allow'],
    ['a definition with a mode', { approvalMode: 'yolo' }, 'allow'],
    ['empty hooks and servers', { hooks: {}, mcpServers: {} }, 'allow'],
    ['an external executor', { executor }, 'ask'],
    ['MCP servers', { mcpServers: { documentation: {} } }, 'ask'],
    ['hooks', { hooks: { PreToolUse: [] } }, 'ask'],
  ])('checks the launch permission for %s', async (_name, extra, expected) => {
    const { build, loadSubagent } = await setup();
    loadSubagent.mockResolvedValue({ ...definition, ...extra });
    expect(await build().getDefaultPermission()).toBe(expected);
  });

  it('allows a built-in fork without looking up a teammate definition', async () => {
    const { build, getTeamManager, loadSubagent } = await setup();
    getTeamManager.mockReturnValue(makeTeam().manager);
    expect(await build({ subagent_type: 'fork' }).getDefaultPermission()).toBe(
      'allow',
    );
    expect(loadSubagent).not.toHaveBeenCalled();
  });

  it('checks and keeps the actual definition selected for a named launch', async () => {
    const { build, getTeamManager, loadSubagent } = await setup();
    const team = makeTeam();
    getTeamManager.mockReturnValue(team.manager);
    const teammateDefinition = {
      ...definition,
      name: 'fork',
      mcpServers: { documentation: {} },
    };
    loadSubagent.mockResolvedValue(teammateDefinition);
    const invocation = build({ name: 'reviewer', subagent_type: 'fork' });

    expect(await invocation.getDefaultPermission()).toBe('ask');
    expect(loadSubagent).toHaveBeenCalledWith('fork');
    loadSubagent.mockResolvedValue(null);
    await invocation.execute(new AbortController().signal);

    expect(team.spawnTeammate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        agentType: 'fork',
        agentDefinition: teammateDefinition,
      }),
    );
    expect(loadSubagent).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'keeps a missing definition missing for this launch (teammate=%s)',
    async (teammate) => {
      const { build, createAgentHeadless, getTeamManager, loadSubagent } =
        await setup();
      const team = makeTeam();
      if (teammate) getTeamManager.mockReturnValue(team.manager);
      loadSubagent.mockResolvedValue(null);
      const invocation = build(
        teammate ? { name: 'reviewer' } : { run_in_background: false },
      );
      expect(await invocation.getDefaultPermission()).toBe('allow');
      loadSubagent.mockResolvedValue({ ...definition, executor });
      const result = await invocation.execute(new AbortController().signal);

      if (teammate) {
        expect(team.spawnTeammate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ agentDefinition: null }),
        );
      } else {
        expect(partToString(result.llmContent)).toContain('not found');
      }
      expect(loadSubagent).toHaveBeenCalledTimes(1);
      expect(createAgentHeadless).not.toHaveBeenCalled();
    },
  );

  describe('when the team changes after the permission check', () => {
    const launch = async (
      hadTeam: boolean,
      hasTeam: boolean,
      extra: Partial<SubagentConfig>,
      params: Partial<AgentParams>,
    ) => {
      const context = await setup();
      const { build, getTeamManager, loadSubagent } = context;
      const before = makeTeam();
      const after = makeTeam();
      const agentDefinition = { ...definition, ...extra };
      loadSubagent.mockResolvedValue(agentDefinition);
      getTeamManager.mockReturnValue(hadTeam ? before.manager : null);
      const invocation = build({ name: 'reviewer', ...params });
      await invocation.getDefaultPermission();
      getTeamManager.mockReturnValue(hasTeam ? after.manager : null);
      const result = await invocation.execute(new AbortController().signal);
      expect(before.spawnTeammate).not.toHaveBeenCalled();
      return { ...context, after, agentDefinition, result };
    };

    it.each([
      ['appears', false, true, 'fork'],
      ['is removed', true, false, definition.name],
      ['is replaced', true, true, 'fork'],
    ] as const)(
      'rejects an agent that starts programs if the team %s',
      async (_change, hadTeam, hasTeam, subagent_type) => {
        const { after, createAgentHeadless, result } = await launch(
          hadTeam,
          hasTeam,
          { executor },
          { subagent_type },
        );
        expect(result.error?.message).toMatch(/team.*changed/i);
        expect(after.spawnTeammate).not.toHaveBeenCalled();
        expect(createAgentHeadless).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      'starts a plain agent in the new team (had a team=%s)',
      async (hadTeam) => {
        const { after, agentDefinition } = await launch(hadTeam, true, {}, {});
        expect(after.spawnTeammate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ agentDefinition }),
        );
      },
    );
  });

  it.each<[string, Partial<AgentParams>]>([
    ['create a worktree', { isolation: 'worktree' }],
    ['switch to an existing worktree', { working_dir: 'review-worktree' }],
    [
      'start a teammate in an existing worktree',
      { name: 'reviewer', working_dir: 'review-worktree' },
    ],
  ])('requires approval to %s', async (_operation, params) => {
    const { build, getTeamManager, tool } = await setup();
    getTeamManager.mockReturnValue(makeTeam().manager);
    const invocation = build(params);
    expect(await invocation.getDefaultPermission()).toBe('ask');
    const field = params.isolation ? 'isolation' : 'working_dir';
    expect(tool.toAutoClassifierInput(invocation.params)[field]).toBe(
      params[field],
    );
  });
});
