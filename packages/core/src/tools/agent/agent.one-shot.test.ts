/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { TeamManager } from '../../agents/team/TeamManager.js';
import type { Config } from '../../config/config.js';
import type { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { partToString } from '../../utils/partUtils.js';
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

async function setup() {
  const loadSubagent = vi
    .fn<SubagentManager['loadSubagent']>()
    .mockResolvedValue(definition);
  const createAgentHeadless = vi.fn<SubagentManager['createAgentHeadless']>();
  const subagentManager = {
    loadSubagent,
    createAgentHeadless,
    addChangeListener: () => () => {},
    getAvailableModelGrades: () => new Map(),
    listSubagents: async () => [definition],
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
  return { build, createAgentHeadless, getTeamManager, loadSubagent, tool };
}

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

  it.each([
    ['appears', false, true],
    ['is removed', true, false],
    ['is replaced', true, true],
  ] as const)(
    'rejects a launch when the team %s after the permission check',
    async (_change, hadTeam, hasTeam) => {
      const { build, createAgentHeadless, getTeamManager } = await setup();
      const before = makeTeam();
      const after = makeTeam();
      getTeamManager.mockReturnValue(hadTeam ? before.manager : null);
      const invocation = build({ name: 'reviewer', subagent_type: 'fork' });
      expect(await invocation.getDefaultPermission()).toBe('allow');
      getTeamManager.mockReturnValue(hasTeam ? after.manager : null);

      const result = await invocation.execute(new AbortController().signal);

      expect(result.error?.message).toMatch(/team.*changed/i);
      expect(before.spawnTeammate).not.toHaveBeenCalled();
      expect(after.spawnTeammate).not.toHaveBeenCalled();
      expect(createAgentHeadless).not.toHaveBeenCalled();
    },
  );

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
