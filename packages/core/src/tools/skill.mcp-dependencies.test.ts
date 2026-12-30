/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { recordSkillInvocation } from '../telemetry/index.js';
import { SkillTool, type SkillParams } from './skill.js';
import type { PartListUnion } from '@google/genai';
import type { ToolResultDisplay } from './tools.js';
import type { Config } from '../config/config.js';
import { SkillManager } from '../skills/skill-manager.js';
import type { SkillConfig } from '../skills/types.js';
import { partToString } from '../utils/partUtils.js';
import { clearCollectedSkillEntriesCache } from './skill-utils.js';

// Type for accessing protected methods in tests
type SkillToolWithProtectedMethods = SkillTool & {
  createInvocation: (params: SkillParams) => {
    execute: (
      signal?: AbortSignal,
      updateOutput?: (output: ToolResultDisplay) => void,
    ) => Promise<{
      llmContent: PartListUnion;
      returnDisplay: ToolResultDisplay;
    }>;
  };
};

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

describe('SkillTool MCP dependencies (#17323)', () => {
  let config: Config;
  let skillTool: SkillTool;
  let mockSkillManager: SkillManager;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.mocked(recordSkillInvocation).mockClear();
    // Clear skill-entries cache so fake timers don't cause stale hits.
    clearCollectedSkillEntriesCache();

    config = {
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      isExplicitlyTrustedFolder: vi.fn().mockReturnValue(true),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getSkillManager: vi.fn(),
      getLlmClient: vi.fn().mockReturnValue(undefined),
      getModelInvocableCommandsProvider: vi.fn().mockReturnValue(null),
      getModelInvocableCommandsExecutor: vi.fn().mockReturnValue(null),
      getPermissionManager: vi.fn().mockReturnValue({
        addSessionAllowRule: vi.fn(),
      }),
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      isSkillEnabled: vi.fn(
        (skill: SkillConfig) =>
          !config.getDisabledSkillNames().has(skill.name.toLowerCase()),
      ),
    } as unknown as Config;

    mockSkillManager = {
      listSkills: vi.fn().mockResolvedValue([]),
      loadSkill: vi.fn(),
      loadSkillForRuntime: vi.fn(),
      addChangeListener: vi.fn().mockReturnValue(() => {}),
      getParseErrors: vi.fn().mockReturnValue(new Map()),
      hasDiscoveryErrors: vi.fn().mockReturnValue(false),
      getCachedSkills: vi.fn().mockReturnValue([]),
      isSkillActive: vi.fn().mockReturnValue(true),
    } as unknown as SkillManager;

    MockedSkillManager.mockImplementation(() => mockSkillManager);
    vi.mocked(config.getSkillManager).mockReturnValue(mockSkillManager);
    skillTool = new SkillTool(config);
    // Allow async initialization to complete
    await vi.runAllTimersAsync();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    clearCollectedSkillEntriesCache(mockSkillManager);
  });

  const exec = (skill: string) =>
    (skillTool as SkillToolWithProtectedMethods)
      .createInvocation({ skill })
      .execute();
  const execText = async (skill: string) =>
    partToString((await exec(skill)).llmContent);
  /** Serves `skills` from both a fresh scan and the committed cache. */
  const setSkills = (skills: SkillConfig[]) => {
    vi.mocked(mockSkillManager.listSkills).mockResolvedValue(skills);
    vi.mocked(mockSkillManager.getCachedSkills).mockReturnValue(skills);
  };
  const loads = (skill: SkillConfig | null) =>
    vi.mocked(mockSkillManager.loadSkillForRuntime).mockResolvedValue(skill);

  const mcpSkill = (name: string, mcpServers: string[]): SkillConfig => ({
    name,
    description: 'Skill with MCP dependencies',
    level: 'project',
    filePath: `/project/.qwen/skills/${name}/SKILL.md`,
    body: 'Body.',
    mcpServers,
  });

  /** Config whose getMcpServers reports the given registered server names. */
  const setMcpServers = (...names: string[]) => {
    const servers: Record<string, unknown> = {};
    for (const n of names) servers[n] = {};
    (
      config as unknown as { getMcpServers: ReturnType<typeof vi.fn> }
    ).getMcpServers = vi.fn().mockReturnValue(servers);
  };

  /**
   * Stub the CANONICAL admission classifier. A real Config's
   * getMcpServers() KEEPS excluded servers (the UI layer is expected to
   * consult isMcpServerDisabled()), so membership in it must not be the
   * usability test — an excluded dependency is absent from neither view
   * and used to fall through silently (#17323 F1).
   */
  const setUnavailableReasons = (
    reasons: Record<
      string,
      'removed' | 'not_allowed' | 'excluded' | 'pending_approval'
    >,
  ) => {
    (
      config as unknown as {
        getMcpServerUnavailableReason: ReturnType<typeof vi.fn>;
      }
    ).getMcpServerUnavailableReason = vi.fn(
      // Own-property lookup: `reasons[name]` inherits Object.prototype, so a
      // probe for "constructor" returned the Object function.
      (name: string) =>
        Object.hasOwn(reasons, name) ? reasons[name] : undefined,
    );
  };

  it('names unconfigured MCP dependencies in the activation warning (#17317)', async () => {
    const skill = mcpSkill('mcp-needy', ['github', 'missing-server']);
    setSkills([skill]);
    loads(skill);
    setMcpServers('github');

    const text = await execText('mcp-needy');
    expect(text).toContain('missing-server');
    expect(text).toContain('MCP dependencies that are not configured');
  });

  it('distinguishes unusable from unconfigured MCP dependencies (#17323 R3-1)', async () => {
    const skill = mcpSkill('mcp-mixed', [
      'github',
      'excluded-srv',
      'not-configured',
    ]);
    setSkills([skill]);
    loads(skill);
    // Real-Config shape: excluded-srv IS in getMcpServers() (excluded
    // servers are deliberately retained) but the canonical classifier
    // names it; not-configured is in neither.
    setMcpServers('github', 'excluded-srv');
    setUnavailableReasons({ 'excluded-srv': 'excluded' });

    const text = await execText('mcp-mixed');
    // Both cases reported, with different guidance
    expect(text).toContain('not configured');
    expect(text).toContain('not-configured');
    expect(text).toContain('configured but currently unusable');
    expect(text).toContain('excluded-srv');
    expect(text).toContain('remove them from mcp.excluded');
    // The excluded server is NOT told to "add to settings.json"
    expect(text).not.toContain('not configured: excluded-srv');
  });

  it('states a repeated unusable reason guidance once (#17323 S2)', async () => {
    const skill = mcpSkill('mcp-twice-excluded', ['excluded-a', 'excluded-b']);
    setSkills([skill]);
    loads(skill);
    // Real-Config shape: excluded servers stay in getMcpServers().
    setMcpServers('excluded-a', 'excluded-b');
    setUnavailableReasons({
      'excluded-a': 'excluded',
      'excluded-b': 'excluded',
    });

    const text = await execText('mcp-twice-excluded');
    expect(text).toContain('configured but currently unusable');
    // Both names listed, the shared guidance sentence only once.
    expect(text).toContain('excluded-a, excluded-b');
    expect(text.match(/remove them from mcp\.excluded/g)).toHaveLength(1);
  });

  it('reports an allow-list-blocked dependency as unusable, not unconfigured (#17323 F2)', async () => {
    const skill = mcpSkill('mcp-allowed', ['github']);
    setSkills([skill]);
    loads(skill);
    // Real-Config shape for mcp.allowed: github IS in settings.json (and in
    // the merged map), but the allow-list filters it out of getMcpServers()
    // and the classifier says not_allowed.
    setMcpServers('other');
    setUnavailableReasons({ github: 'not_allowed' });

    const text = await execText('mcp-allowed');
    expect(text).toContain('configured but currently unusable');
    expect(text).toContain('add them to mcp.allowed');
    // Following the old advice would change nothing — it must not appear.
    expect(text).not.toContain('not configured');
  });

  it('names a dependency switched off in its extension (#17323 R19-1)', async () => {
    const skill = mcpSkill('mcp-ext-disabled', ['jira', 'github']);
    setSkills([skill]);
    loads(skill);
    // Real-Config shape for an extension server the user disabled: discovery
    // skips it, getMcpServers() keeps it, and no admission gate names it.
    setMcpServers('jira', 'github');
    setUnavailableReasons({});
    (
      config as unknown as { isMcpServerDisabled: ReturnType<typeof vi.fn> }
    ).isMcpServerDisabled = vi.fn((name: string) => name === 'jira');

    const text = await execText('mcp-ext-disabled');
    expect(text).toContain('MCP dependencies that are disabled: jira');
    expect(text).toContain('re-enable them');
    // The usable github is not named, and the advice to add or unexclude
    // a server would change nothing.
    expect(text).not.toContain('not configured');
    expect(text).not.toContain('currently unusable');
    expect(text).not.toContain('github');
  });

  it('reports a configured but unloaded dependency (#17323 R12-1)', async () => {
    const skill = mcpSkill('mcp-unloaded', ['github', 'missing-server']);
    setSkills([skill]);
    loads(skill);
    // Sandbox / managed / safe-mode shape: github is in the merged map and
    // carries no admission reason, but the session loads no servers.
    setMcpServers();
    setUnavailableReasons({});
    (
      config as unknown as { getMcpServerNames: ReturnType<typeof vi.fn> }
    ).getMcpServerNames = vi.fn().mockReturnValue(['github']);

    const text = await execText('mcp-unloaded');
    expect(text).toContain('configured but not loaded in this session: github');
    // "Add it to settings.json" is advice for missing-server alone.
    expect(text).toContain('not configured: missing-server');
    expect(text).not.toContain('not configured: github');
  });

  it('reports an Object.prototype-key dependency as not configured (#17323 R15)', async () => {
    const skill = mcpSkill('mcp-proto', ['constructor']);
    setSkills([skill]);
    loads(skill);
    setMcpServers();
    setUnavailableReasons({});

    const text = await execText('mcp-proto');
    expect(text).toContain('not configured: constructor');
    // A name configured nowhere must not inherit the unusable text. The
    // classifier-side leak that let it is pinned against a real Config in
    // config.test.ts ("does not admit Object.prototype key names").
    expect(text).not.toContain('configured but currently unusable');
  });

  it('keeps the skill body beside the warning (#17323 R21-5)', async () => {
    const skill = mcpSkill('mcp-needy', ['missing-server']);
    setSkills([skill]);
    loads(skill);
    setMcpServers();

    const text = await execText('mcp-needy');
    expect(text).toContain('Base directory for this skill:');
    expect(text).toContain('Body.');
    expect(text).toContain(
      'MCP dependencies that are not configured: missing-server',
    );
  });

  it('reports only skipped registrations, not rule or hook content', async () => {
    const skill: SkillConfig = {
      ...mcpSkill('private-name', []),
      level: 'extension',
      allowedTools: ['Bash(private *)'],
      hooks: { PreToolUse: [] },
    };
    loads(skill);
    vi.mocked(config.getPermissionManager).mockReturnValue(null);
    expect(await exec(skill.name)).toHaveProperty('skillActivation', {
      kind: 'loaded',
      source: 'extension',
      warnings: ['Skill permissions unavailable.', 'Skill hooks unavailable.'],
    });
  });

  it('warns again when the skill is already loaded (#17323 R21-6)', async () => {
    const skill = mcpSkill('mcp-needy', ['missing-server']);
    setSkills([skill]);
    loads(skill);
    setMcpServers();

    const first = await exec('mcp-needy');
    const again = await exec('mcp-needy');
    for (const [kind, result] of Object.entries({
      loaded: first,
      reused: again,
    })) {
      expect(result).toHaveProperty('skillActivation', {
        kind,
        source: 'project',
        warnings: ['MCP dependencies unavailable.'],
      });
      expect(result).not.toHaveProperty('isError', true);
    }
    expect(partToString(again.llmContent)).toContain(
      'already loaded in context',
    );
    expect(partToString(again.llmContent)).toContain(
      'MCP dependencies that are not configured: missing-server',
    );
    expect(partToString(again.llmContent)).not.toContain('Body.');
    // The warning stays model-facing on repeat activation, as on the first.
    expect(String(again.returnDisplay)).not.toContain('MCP dependencies');
  });

  it('names a configured dependency an untrusted workspace keeps disconnected', async () => {
    const skill = mcpSkill('mcp-untrusted', ['jira', 'missing-server']);
    setSkills([skill]);
    loads(skill);
    // Untrusted-workspace shape: discovery connects nothing, while both
    // Config lists still name the user's servers and no gate names one.
    setMcpServers('jira');
    setUnavailableReasons({});
    Object.assign(config, {
      getMcpServerNames: vi.fn().mockReturnValue(['jira']),
      isTrustedFolder: vi.fn().mockReturnValue(false),
    });

    const text = await execText('mcp-untrusted');
    expect(text).toContain(
      'configured but not connected in this session: jira',
    );
    expect(text).toContain('workspace that is not trusted');
    // A name that is missing stays missing, with its own advice.
    expect(text).toContain('not configured: missing-server');
    expect(text).not.toContain('not loaded');
  });

  it('counts the server mcp.serverCommand starts as available', async () => {
    const skill = mcpSkill('mcp-command', ['mcp']);
    setSkills([skill]);
    loads(skill);
    // mcp.serverCommand shape: discovery connects `mcp`, which neither
    // Config list carries.
    setMcpServers();
    Object.assign(config, {
      getMcpServerCommand: vi.fn().mockReturnValue('npx -y some-server'),
    });

    const text = await execText('mcp-command');
    expect(text).not.toContain('MCP dependencies');
  });

  it('reports the server mcp.serverCommand starts as excluded when mcp.excluded names it', async () => {
    const skill = mcpSkill('mcp-command-excluded', ['mcp']);
    setSkills([skill]);
    loads(skill);
    // Discovery skips the implicit server when mcp.excluded names it; the
    // admission classifier knows nothing of it, since it is in no list.
    setMcpServers();
    setUnavailableReasons({});
    Object.assign(config, {
      getMcpServerCommand: vi.fn().mockReturnValue('npx -y some-server'),
      isMcpServerDisabled: vi.fn((name: string) => name === 'mcp'),
    });

    const text = await execText('mcp-command-excluded');
    expect(text).toContain('configured but currently unusable: mcp');
    expect(text).toContain('remove them from mcp.excluded');
    // It is no extension's server and /mcp does not list it.
    expect(text).not.toContain('disabled');
  });

  // The name alone is not a server: with nothing starting it, `mcp.excluded`
  // naming it changes nothing.
  it('still calls the name unconfigured when nothing starts the implicit server', async () => {
    const skill = mcpSkill('mcp-name-only', ['mcp']);
    setSkills([skill]);
    loads(skill);
    setMcpServers();
    setUnavailableReasons({});
    Object.assign(config, {
      isMcpServerDisabled: vi.fn((name: string) => name === 'mcp'),
    });

    const text = await execText('mcp-name-only');
    expect(text).toContain('not configured: mcp');
    expect(text).not.toContain('currently unusable');
  });

  it('guides each unusable reason and joins two of them once (#17323 R21-3)', async () => {
    const skill = mcpSkill('mcp-gates', ['awaiting', 'gone']);
    setSkills([skill]);
    loads(skill);
    setMcpServers('awaiting', 'gone');
    setUnavailableReasons({ awaiting: 'pending_approval', gone: 'removed' });

    const text = await execText('mcp-gates');
    expect(text).toContain('configured but currently unusable: awaiting, gone');
    expect(text).toContain(
      'To use them, approve them via /mcp / re-add them to your MCP ' +
        'configuration; until then, skill tool calls that need them will fail',
    );
  });

  it('adds no MCP warning when all declared servers are registered (#17317)', async () => {
    const skill = mcpSkill('mcp-satisfied', ['github']);
    setSkills([skill]);
    loads(skill);
    setMcpServers('github');

    const text = await execText('mcp-satisfied');
    expect(text).not.toContain('MCP dependencies');
  });
});
