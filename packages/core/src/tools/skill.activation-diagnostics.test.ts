/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { registerSkillHooks } from '../hooks/registerSkillHooks.js';
import { SkillManager } from '../skills/skill-manager.js';
import { SkillError, type SkillConfig } from '../skills/types.js';
import { convertToFunctionResponse } from '../core/coreToolScheduler.js';
import { appendAdditionalContext } from '../core/toolHookTriggers.js';
import { content, fnCall } from '../test-utils/model-fixtures.js';
import { ToolNames } from './tool-names.js';
import { recordSkillInvocation } from '../telemetry/index.js';
import { partToString } from '../utils/partUtils.js';
import { SkillTool, type SkillParams } from './skill.js';
import type { ToolResult } from './tools.js';

vi.mock('../skills/skill-manager.js');
vi.mock('../hooks/registerSkillHooks.js', () => ({
  registerSkillHooks: vi.fn().mockReturnValue(1),
}));
vi.mock('../skills/skill-curator.js', () => ({
  recordAutoSkillUsage: vi.fn().mockResolvedValue(false),
}));
vi.mock('../telemetry/index.js', () => ({
  logSkillLaunch: vi.fn(),
  recordSkillInvocation: vi.fn(),
  SkillLaunchEvent: class {
    constructor(
      public skill_name: string,
      public success: boolean,
      public prompt_id: string = '',
    ) {}
  },
}));

const MockedSkillManager = vi.mocked(SkillManager);

type TestInvocation = {
  execute(signal?: AbortSignal): Promise<ToolResult>;
  getConfirmationDetails(signal: AbortSignal): Promise<unknown>;
};

type TestSkillTool = SkillTool & {
  createInvocation(params: SkillParams): TestInvocation;
};

type State = {
  skills: SkillConfig[];
  loaded: SkillConfig | null;
  trusted: boolean;
  hookSystem: unknown;
  sessionId: string | undefined;
  permissionManager: unknown;
  workspaceAgent: boolean;
  disabled: Set<string>;
  executor:
    | ((
        name: string,
        args: string,
      ) => Promise<string | { error: string } | null>)
    | null;
  mcpServers: Record<string, unknown>;
  mcpServerNames: string[];
  mcpServerDisabled: boolean;
};

let state: State;
let config: Config;
let manager: SkillManager;
let addSessionAllowRule: ReturnType<typeof vi.fn>;
let enableReviewWorkflow: ReturnType<typeof vi.fn>;
let enableAutofixPrTool: ReturnType<typeof vi.fn>;

const makeSkill = (
  overrides: Partial<SkillConfig> & Pick<SkillConfig, 'name'>,
): SkillConfig => ({
  description: 'Diagnostic test skill',
  level: 'user',
  filePath: `/private/${overrides.name}/SKILL.md`,
  body: 'PRIVATE BODY',
  ...overrides,
});

const createTool = async (
  skills: SkillConfig[],
  loaded: SkillConfig | null,
) => {
  state.skills = skills;
  state.loaded = loaded;
  const tool = new SkillTool(config);
  await tool.refreshSkills({ throwOnError: true });
  return tool;
};

const run = (tool: SkillTool, params: SkillParams | string) =>
  (tool as TestSkillTool)
    .createInvocation(typeof params === 'string' ? { skill: params } : params)
    .execute(new AbortController().signal);

beforeEach(() => {
  addSessionAllowRule = vi.fn();
  enableReviewWorkflow = vi.fn().mockResolvedValue(undefined);
  enableAutofixPrTool = vi.fn().mockResolvedValue(undefined);
  state = {
    skills: [],
    loaded: null,
    trusted: true,
    hookSystem: undefined,
    sessionId: 'session',
    permissionManager: { addSessionAllowRule },
    workspaceAgent: false,
    disabled: new Set(),
    executor: null,
    mcpServers: {},
    mcpServerNames: [],
    mcpServerDisabled: false,
  };
  manager = {
    refreshCache: vi.fn(),
    listSkills: vi.fn(async () => state.skills),
    getCachedSkills: vi.fn(() => state.skills),
    isSkillActive: vi.fn(() => true),
    addChangeListener: vi.fn(() => () => {}),
    loadSkillForRuntime: vi.fn(async () => state.loaded),
    loadSkill: vi.fn(),
    getParseErrors: vi.fn(() => new Map()),
    hasDiscoveryErrors: vi.fn(() => false),
    hasDiscoveryReadErrors: vi.fn(() => false),
  } as unknown as SkillManager;
  MockedSkillManager.mockImplementation(() => manager);
  config = {
    getSkillManager: () => manager,
    getProjectRoot: () => '/project',
    getSessionId: () => state.sessionId,
    isExplicitlyTrustedFolder: () => state.trusted,
    isTrustedFolder: () => state.trusted,
    getHookSystem: () => state.hookSystem,
    getPermissionManager: () => state.permissionManager,
    getDisabledSkillNames: () => state.disabled,
    isSkillEnabled: (skill: SkillConfig) =>
      !state.disabled.has(skill.name.toLowerCase()),
    isWorkspaceAgentSession: () => state.workspaceAgent,
    getModelInvocableCommandsProvider: () => null,
    getModelInvocableCommandsExecutor: () => state.executor,
    getMcpServers: () => state.mcpServers,
    getMcpServerNames: () => state.mcpServerNames,
    isMcpServerDisabled: () => state.mcpServerDisabled,
    getMcpServerUnavailableReason: () => undefined,
    getLlmClient: () => undefined,
    getExperimentalZedIntegration: () => false,
    getAutoSkillEnabled: () => false,
    getUserSettingsPath: () => '/settings.json',
    enableReviewWorkflow,
    enableAutofixPrTool,
  } as unknown as Config;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.clearAllMocks();
});

it('checks the body even before the refresh listener catches up', async () => {
  const skill = makeSkill({ name: 'code-review' });
  const tool = await createTool([skill], skill);
  await run(tool, skill.name);
  state.loaded = { ...skill, body: 'Revised.' };
  expect(partToString((await run(tool, skill.name)).llmContent)).toContain(
    'Revised.',
  );
  expect(partToString((await run(tool, skill.name)).llmContent)).toBe(
    'Skill "code-review" is already loaded in context.',
  );
});

it('reloads explicitly without a command fallback or bypassing paths', async () => {
  const skill = makeSkill({ name: 'code-review' });
  const tool = await createTool([skill], skill);
  state.executor = vi.fn();
  const params = { skill: skill.name, reload: true };
  await run(tool, skill.name);
  expect(partToString((await run(tool, params)).llmContent)).toContain(
    'Base directory',
  );
  expect(manager.refreshCache).toHaveBeenCalledTimes(1);
  vi.mocked(manager.isSkillActive).mockReturnValue(false);
  const gated = await run(tool, params);
  expect(gated.isError).toBe(true);
  expect(gated.llmContent).toContain('paths:');
  state.loaded = null;
  vi.mocked(manager.getParseErrors).mockReturnValue(
    new Map([
      [skill.filePath, new SkillError('bad frontmatter', 'PARSE_ERROR')],
    ]),
  );
  vi.mocked(recordSkillInvocation).mockClear();
  const missing = await run(tool, params);
  expect(missing.isError).toBe(true);
  expect(missing.llmContent).toContain(`Parse error at ${skill.filePath}`);
  expect(recordSkillInvocation).toHaveBeenCalledWith(config, {
    skillName: skill.name,
    success: false,
  });
  expect(state.executor).not.toHaveBeenCalled();
  expect(tool.validateToolParams({ query: '*', reload: true })).toBeTruthy();
  expect(tool.validateToolParams({ query: '*', reload: false })).toBeNull();
});

it.each(['string', 'parts', 'hook', 'mcp'])(
  'restores a complete body with %s context without replaying effects on compression',
  async (kind) => {
    const skill = makeSkill({
      name: 'gated',
      body: 'PRIVATE\n\nBODY',
      allowedTools: ['Edit'],
      hooks: {
        PreToolUse: [
          {
            matcher: 'Shell',
            hooks: [{ type: 'command', command: './gate.sh' }],
          },
        ],
      } as SkillConfig['hooks'],
      mcpServers: kind === 'mcp' ? ['demo'] : undefined,
    });
    state.hookSystem = { getSessionHooksManager: () => ({}) };
    const tool = await createTool([skill], skill);
    const result = await run(tool, skill.name);
    const body = partToString(result.llmContent);
    const output = appendAdditionalContext(
      kind === 'string' ? body : result.llmContent,
      kind === 'hook'
        ? 'plain hook text'
        : '<system-reminder>context</system-reminder>',
    );
    const history = [
      content('model', fnCall(ToolNames.SKILL, { skill: skill.name }, 'id')),
      content(
        'user',
        ...convertToFunctionResponse(ToolNames.SKILL, 'id', output, result),
      ),
    ];
    state.mcpServers = { demo: {} };
    vi.clearAllMocks();
    await tool.restoreLoadedSkillsFromHistory(history);
    expect(tool.getLoadedSkillNames()).toEqual(new Set([skill.name]));
    tool.reconcileLoadedSkills(history);
    expect(tool.getLoadedSkillNames()).toEqual(new Set([skill.name]));
    expect(registerSkillHooks).toHaveBeenCalledOnce();
    expect(addSessionAllowRule).toHaveBeenCalledExactlyOnceWith('Edit', {
      trustGated: false,
    });
    state.skills = [{ ...skill, body: 'PRIVATE' }];
    vi.clearAllMocks();
    await tool.restoreLoadedSkillsFromHistory(history);
    expect(tool.getLoadedSkillNames().size).toBe(0);
    expect(registerSkillHooks).not.toHaveBeenCalled();
    expect(addSessionAllowRule).not.toHaveBeenCalled();
  },
);

it.each(['\nold skill body', '\n\nold skill body', '\n\n<system-reminder>cut'])(
  'rejects arbitrary stale suffix %s',
  async (suffix) => {
    const skill = makeSkill({ name: 'code-review' });
    const tool = await createTool([skill], skill);
    const body = partToString((await run(tool, skill.name)).llmContent);
    await tool.restoreLoadedSkillsFromHistory([
      content('model', fnCall(ToolNames.SKILL, { skill: skill.name }, 'id')),
      content(
        'user',
        ...convertToFunctionResponse(ToolNames.SKILL, 'id', body + suffix),
      ),
    ]);
    expect(tool.getLoadedSkillNames()).toEqual(new Set());
    expect(tool.getLoadedSkillContents()).toEqual(new Set());
  },
);

it.each(['\n', '\n\n'])(
  'recognizes legacy reminder separators %j',
  async (separator) => {
    const skill = makeSkill({ name: 'legacy', allowedTools: ['Edit'] });
    const tool = await createTool([skill], skill);
    const body = partToString((await run(tool, skill.name)).llmContent);
    const result = convertToFunctionResponse(
      ToolNames.SKILL,
      'id',
      `${body}${separator}<system-reminder>note</system-reminder>`,
    );
    const history = [
      content('model', fnCall(ToolNames.SKILL, { skill: skill.name }, 'id')),
      content('user', ...result),
    ];
    vi.clearAllMocks();
    await tool.restoreLoadedSkillsFromHistory(history);
    expect(tool.getLoadedSkillNames()).toEqual(new Set([skill.name]));
    expect(addSessionAllowRule).toHaveBeenCalledOnce();
    result[0]!.partMetadata = { skillBodyLength: body.length };
    vi.clearAllMocks();
    await tool.restoreLoadedSkillsFromHistory(history);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
  },
);

it('reports only kind for commands and queries and omits failures', async () => {
  const skill = makeSkill({ name: 'visible-skill', level: 'user' });
  const tool = await createTool([skill], null);
  state.executor = async () => 'PRIVATE OUTPUT';

  const command = await run(tool, {
    skill: 'private-command',
    args: 'private-arg',
  });
  expect(command.skillActivation).toEqual({ kind: 'command' });
  expect(command.isError).not.toBe(true);
  expect(JSON.stringify(command.skillActivation)).not.toContain('private');

  const hit = await run(tool, { query: 'select:visible-skill' });
  expect(hit.skillActivation).toEqual({ kind: 'query' });
  const miss = await run(tool, { query: 'select:absent' });
  expect(miss.skillActivation).toEqual({ kind: 'query' });

  state.executor = async () => ({ error: 'private failure' });
  const failed = await run(tool, { skill: 'private-command' });
  expect(failed.isError).toBe(true);
  expect(failed).not.toHaveProperty('skillActivation');
});

it.each(['bundled', 'project', 'user', 'extension'] as const)(
  'reports the known %s source on first load',
  async (level) => {
    const skill = makeSkill({ name: `level-${level}`, level });
    const tool = await createTool([skill], skill);
    const result = await run(tool, skill.name);
    expect(result.skillActivation).toEqual({ kind: 'loaded', source: level });
    expect(result.isError).not.toBe(true);
    expect(partToString(result.llmContent)).toContain(skill.body);
  },
);

it('reports trust-gated effects before trust, on reuse, and after revocation without leaking content', async () => {
  const rule = 'Bash(private-tool *)';
  const hookCommand = './private-hook.sh';
  const skill = makeSkill({
    name: 'private-repo',
    level: 'project',
    filePath: '/private/repo/SKILL.md',
    body: 'PRIVATE BODY',
    allowedTools: [rule],
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: hookCommand }],
        },
      ],
    } as SkillConfig['hooks'],
  });
  state.trusted = false;
  state.hookSystem = { getSessionHooksManager: () => ({}) };
  const tool = await createTool([skill], skill);

  const first = await run(tool, skill.name);
  expect(first.skillActivation).toEqual({
    kind: 'loaded',
    source: 'project',
    warnings: ['Skill effects require folder trust.'],
  });
  expect(addSessionAllowRule).not.toHaveBeenCalled();
  expect(registerSkillHooks).not.toHaveBeenCalled();

  state.trusted = true;
  const trusted = await run(tool, skill.name);
  expect(trusted.skillActivation).toEqual({
    kind: 'reused',
    source: 'project',
  });
  expect(addSessionAllowRule).toHaveBeenCalledWith(rule, {
    trustGated: true,
  });
  expect(registerSkillHooks).toHaveBeenCalledTimes(1);

  const serialized =
    JSON.stringify(first.skillActivation) +
    JSON.stringify(trusted.skillActivation);
  for (const secret of [
    skill.name,
    skill.filePath,
    skill.body,
    rule,
    hookCommand,
  ]) {
    expect(serialized).not.toContain(secret);
  }

  state.trusted = false;
  const revoked = await run(tool, skill.name);
  expect(revoked.skillActivation).toEqual({
    kind: 'reused',
    source: 'project',
    warnings: ['Skill effects require folder trust.'],
  });
});

it('reports unavailable permissions and hooks, then clears warnings on reuse', async () => {
  const skill = makeSkill({
    name: 'private-extension',
    level: 'extension',
    allowedTools: ['Edit'],
    hooks: { PreToolUse: [] },
  });
  state.permissionManager = null;
  state.hookSystem = undefined;
  const tool = await createTool([skill], skill);

  const first = await run(tool, skill.name);
  expect(first.skillActivation).toEqual({
    kind: 'loaded',
    source: 'extension',
    warnings: ['Skill permissions unavailable.', 'Skill hooks unavailable.'],
  });
  expect(first.isError).not.toBe(true);

  state.permissionManager = { addSessionAllowRule };
  state.hookSystem = { getSessionHooksManager: () => ({}) };
  const second = await run(tool, skill.name);
  expect(second.skillActivation).toEqual({
    kind: 'reused',
    source: 'extension',
  });
  expect(addSessionAllowRule).toHaveBeenCalledWith('Edit', {
    trustGated: false,
  });
  expect(registerSkillHooks).toHaveBeenCalledTimes(1);
});

it('reports unavailable hooks when the session has no id', async () => {
  const skill = makeSkill({
    name: 'hooks-only',
    hooks: { PreToolUse: [] },
  });
  state.hookSystem = { getSessionHooksManager: () => ({}) };
  state.sessionId = undefined;
  const tool = await createTool([skill], skill);
  expect((await run(tool, skill.name)).skillActivation).toEqual({
    kind: 'loaded',
    source: 'user',
    warnings: ['Skill hooks unavailable.'],
  });
});

it('reports skipped effects in workspace-agent sessions only when declared', async () => {
  const withEffects = makeSkill({
    name: 'agent-skill',
    allowedTools: ['Edit'],
    hooks: { Stop: [] },
  });
  const textOnly = makeSkill({ name: 'text-skill' });
  state.workspaceAgent = true;
  const tool = await createTool([withEffects, textOnly], withEffects);

  const first = await run(tool, withEffects.name);
  expect(first.skillActivation).toEqual({
    kind: 'loaded',
    source: 'user',
    warnings: ['Skill effects disabled in workspace agent sessions.'],
  });
  expect(addSessionAllowRule).not.toHaveBeenCalled();
  expect(registerSkillHooks).not.toHaveBeenCalled();

  state.loaded = textOnly;
  const second = await run(tool, textOnly.name);
  expect(second.skillActivation).toEqual({ kind: 'loaded', source: 'user' });
});

it('reports missing MCP dependencies without their names and clears the warning on reuse', async () => {
  const server = 'private-server';
  const skill = makeSkill({
    name: 'mcp-skill',
    level: 'project',
    mcpServers: [server],
  });
  const tool = await createTool([skill], skill);

  const first = await run(tool, skill.name);
  expect(first.skillActivation).toEqual({
    kind: 'loaded',
    source: 'project',
    warnings: ['MCP dependencies unavailable.'],
  });
  expect(JSON.stringify(first.skillActivation)).not.toContain(server);
  expect(partToString(first.llmContent)).toContain(server);

  const stillMissing = await run(tool, skill.name);
  expect(stillMissing.skillActivation).toEqual({
    kind: 'reused',
    source: 'project',
    warnings: ['MCP dependencies unavailable.'],
  });
  expect(partToString(stillMissing.llmContent)).toContain(server);
  expect(partToString(stillMissing.llmContent)).not.toContain(skill.body);

  state.mcpServers = { [server]: {} };
  const available = await run(tool, skill.name);
  expect(available.skillActivation).toEqual({
    kind: 'reused',
    source: 'project',
  });
  expect(partToString(available.llmContent)).not.toContain('MCP dependencies');
});

it('reports recoverable review activation failures without failing or leaking details', async () => {
  const skill = makeSkill({
    name: 'review',
    level: 'bundled',
    filePath: '/private/review/SKILL.md',
  });
  const tool = await createTool([skill], skill);
  expect((await run(tool, 'review')).skillActivation).toEqual({
    kind: 'loaded',
    source: 'bundled',
  });

  enableReviewWorkflow.mockRejectedValueOnce(
    new Error('private workflow failure'),
  );
  const reused = await run(tool, 'review');
  expect(reused.skillActivation).toEqual({
    kind: 'reused',
    source: 'bundled',
    warnings: ['Review workflow unavailable.'],
  });
  expect(reused.isError).not.toBe(true);
  expect(partToString(reused.llmContent)).toContain('private workflow failure');
  expect(JSON.stringify(reused.skillActivation)).not.toContain('private');

  expect((await run(tool, 'review')).skillActivation).toEqual({
    kind: 'reused',
    source: 'bundled',
  });
});

it('reports recoverable autofix activation failures without failing or leaking details', async () => {
  const skill = makeSkill({
    name: 'autofix-pr',
    level: 'bundled',
    filePath: '/private/autofix/SKILL.md',
  });
  const tool = await createTool([skill], skill);
  expect((await run(tool, 'autofix-pr')).skillActivation).toEqual({
    kind: 'loaded',
    source: 'bundled',
  });

  enableAutofixPrTool.mockRejectedValueOnce(
    new Error('private autofix failure'),
  );
  const reused = await run(tool, 'autofix-pr');
  expect(reused.skillActivation).toEqual({
    kind: 'reused',
    source: 'bundled',
    warnings: ['Autofix tool unavailable.'],
  });
  expect(reused.isError).not.toBe(true);
  expect(partToString(reused.llmContent)).toContain('private autofix failure');
  expect(JSON.stringify(reused.skillActivation)).not.toContain('private');

  expect((await run(tool, 'autofix-pr')).skillActivation).toEqual({
    kind: 'reused',
    source: 'bundled',
  });
});

it('omits diagnostics when initial activation fails', async () => {
  const skill = makeSkill({ name: 'review', level: 'bundled' });
  enableReviewWorkflow.mockRejectedValueOnce(
    new Error('private initial error'),
  );
  const tool = await createTool([skill], skill);
  const result = await run(tool, 'review');
  expect(result.isError).toBe(true);
  expect(result).not.toHaveProperty('skillActivation');
  expect(partToString(result.llmContent)).toContain('private initial error');
});

it('omits diagnostics for missing, disabled, crashed, and delegated failures', async () => {
  const tool = await createTool([], null);
  state.executor = async () => ({ error: 'private failure' });
  const delegated = await run(tool, 'demo');
  expect(delegated.isError).toBe(true);
  expect(delegated).not.toHaveProperty('skillActivation');

  state.executor = null;
  state.disabled.add('demo');
  const disabled = await run(tool, 'demo');
  expect(disabled.isError).toBe(true);
  expect(disabled).not.toHaveProperty('skillActivation');

  state.disabled.clear();
  const missing = await run(tool, 'absent');
  expect(missing.isError).toBe(true);
  expect(missing).not.toHaveProperty('skillActivation');

  vi.mocked(manager.loadSkillForRuntime).mockRejectedValueOnce(
    new Error('private crash'),
  );
  const crashed = await run(tool, 'demo');
  expect(crashed.isError).toBe(true);
  expect(crashed).not.toHaveProperty('skillActivation');
});

it('omits diagnostics when effects change after confirmation', async () => {
  const skill = makeSkill({
    name: 'gated',
    level: 'project',
    allowedTools: ['Edit'],
  });
  const tool = await createTool([skill], skill);
  const invocation = (tool as TestSkillTool).createInvocation({
    skill: 'gated',
  });
  await invocation.getConfirmationDetails(new AbortController().signal);
  state.trusted = false;
  const result = await invocation.execute(new AbortController().signal);
  expect(result.isError).toBe(true);
  expect(result).not.toHaveProperty('skillActivation');
  expect(partToString(result.llmContent)).toContain('was not loaded');
  expect(recordSkillInvocation).toHaveBeenCalled();
});
