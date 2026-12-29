/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { SkillManager } from '../skills/skill-manager.js';
import type { SkillConfig } from '../skills/types.js';
import { partToString } from '../utils/partUtils.js';
import { clearCollectedSkillEntriesCache } from './skill-utils.js';
import { SkillTool } from './skill.js';

vi.mock('../skills/skill-curator.js', () => ({
  recordAutoSkillUsage: vi.fn().mockResolvedValue(false),
}));
vi.mock('../hooks/registerSkillHooks.js', () => ({
  registerSkillHooks: vi.fn().mockReturnValue(1),
}));
vi.mock('../telemetry/index.js', () => ({
  logSkillLaunch: vi.fn(),
  recordSkillInvocation: vi.fn(),
  SkillLaunchEvent: class {},
}));

describe('SkillTool authored-name resolution', () => {
  const mockSkills: SkillConfig[] = [
    {
      name: 'code-review',
      description: 'Review code',
      level: 'project',
      filePath: '/project/.qwen/skills/code-review/SKILL.md',
      body: 'Review code for quality and best practices.',
    },
  ];
  let config: Config;
  let mockSkillManager: SkillManager;
  let skillTool: SkillTool;
  const tools: SkillTool[] = [];
  const newTool = async () => {
    const tool = new SkillTool(config);
    tools.push(tool);
    await tool.refreshSkills();
    return tool;
  };
  beforeEach(async () => {
    clearCollectedSkillEntriesCache();
    mockSkillManager = {
      listSkills: vi.fn().mockResolvedValue(mockSkills),
      getCachedSkills: vi.fn().mockReturnValue(mockSkills),
      loadSkillForRuntime: vi.fn(),
      addChangeListener: vi.fn(() => () => {}),
      getParseErrors: vi.fn().mockReturnValue(new Map()),
      hasDiscoveryErrors: vi.fn().mockReturnValue(false),
      hasDiscoveryReadErrors: vi.fn().mockReturnValue(false),
      isSkillActive: vi.fn().mockReturnValue(true),
    } as unknown as SkillManager;
    config = {
      getSkillManager: () => mockSkillManager,
      getProjectRoot: () => '/project',
      getDisabledSkillNames: vi.fn(() => new Set<string>()),
      isSkillEnabled: ({ name }: SkillConfig) =>
        !config.getDisabledSkillNames().has(name.toLowerCase()),
      getModelInvocableCommandsProvider: () => null,
      getModelInvocableCommandsExecutor: () => null,
      getSessionId: () => 'authored-name-test',
      isInteractive: vi.fn(() => true),
      getExperimentalZedIntegration: () => false,
      getAutoSkillEnabled: () => true,
      isExplicitlyTrustedFolder: () => true,
      getHookSystem: () => undefined,
      getLlmClient: () => undefined,
      getPermissionManager: () => ({ addSessionAllowRule: vi.fn() }),
    } as unknown as Config;
    skillTool = await newTool();
  });
  afterEach(() => {
    tools.splice(0).forEach((tool) => tool.dispose());
    clearCollectedSkillEntriesCache();
    vi.clearAllMocks();
  });
  const validate = (skill: string, tool = skillTool) =>
    tool.validateToolParams({ skill });
  const lists = (skills: SkillConfig[]) =>
    vi.mocked(mockSkillManager.listSkills).mockResolvedValue(skills);
  const caches = (skills: SkillConfig[]) =>
    vi.mocked(mockSkillManager.getCachedSkills).mockReturnValue(skills);
  const setSkills = (skills: SkillConfig[]) => {
    lists(skills);
    caches(skills);
  };
  const loads = (skill: SkillConfig) =>
    vi.mocked(mockSkillManager.loadSkillForRuntime).mockResolvedValue(skill);
  const setDisabled = (...names: string[]) =>
    vi.mocked(config.getDisabledSkillNames).mockReturnValue(new Set(names));
  const gateOnPaths = () =>
    vi
      .mocked(mockSkillManager.isSkillActive)
      .mockImplementation((s) => !s.paths || s.paths.length === 0);
  const execText = async (skill: string) =>
    partToString(
      (await skillTool.build({ skill }).execute(new AbortController().signal))
        .llmContent,
    );
  it('resolves a bare authored name that uniquely matches one enabled extension skill (#13683)', async () => {
    lists([
      {
        ...mockSkills[0],
        name: 'portable:code-review',
        authoredName: 'code-review',
        extensionName: 'portable',
        level: 'extension',
      },
    ]);
    caches([
      {
        ...mockSkills[0],
        name: 'portable:code-review',
        authoredName: 'code-review',
        extensionName: 'portable',
        level: 'extension',
      },
    ]);
    const tool = await newTool();
    // Exact registry identity still resolves.
    expect(validate('portable:code-review', tool)).toBeNull();
    // The bare authored name the extension docs teach resolves too.
    expect(validate('code-review', tool)).toBeNull();
  });

  it('keeps the not-found error with qualified candidates for an ambiguous bare name (#13683)', async () => {
    lists([
      {
        ...mockSkills[0],
        name: 'alpha:lookup',
        authoredName: 'lookup',
        extensionName: 'alpha',
        level: 'extension',
      },
      {
        ...mockSkills[0],
        name: 'beta:lookup',
        authoredName: 'lookup',
        extensionName: 'beta',
        level: 'extension',
      },
    ]);
    caches([
      {
        ...mockSkills[0],
        name: 'alpha:lookup',
        authoredName: 'lookup',
        extensionName: 'alpha',
        level: 'extension',
      },
      {
        ...mockSkills[0],
        name: 'beta:lookup',
        authoredName: 'lookup',
        extensionName: 'beta',
        level: 'extension',
      },
    ]);
    const tool = await newTool();
    const result = validate('lookup', tool);
    expect(result).toMatch(/Skill "lookup" not found/);
    expect(result).toMatch(/matches multiple extension skills/);
    expect(result).toContain('alpha:lookup');
    expect(result).toContain('beta:lookup');
  });

  it('prefers the exact registry identity over an authoredName match (#13683)', async () => {
    lists([
      {
        ...mockSkills[0],
        name: 'lookup',
        level: 'user',
      },
      {
        ...mockSkills[0],
        name: 'beta:lookup',
        authoredName: 'lookup',
        extensionName: 'beta',
        level: 'extension',
      },
    ]);
    caches([
      {
        ...mockSkills[0],
        name: 'lookup',
        level: 'user',
      },
      {
        ...mockSkills[0],
        name: 'beta:lookup',
        authoredName: 'lookup',
        extensionName: 'beta',
        level: 'extension',
      },
    ]);
    const tool = await newTool();
    // The user-level skill owns the name outright; no ambiguity error.
    expect(validate('lookup', tool)).toBeNull();
  });

  it('does not resolve a bare name whose only match is disabled (#13683)', async () => {
    lists([
      {
        ...mockSkills[0],
        name: 'portable:code-review',
        authoredName: 'code-review',
        extensionName: 'portable',
        level: 'extension',
      },
    ]);
    caches([
      {
        ...mockSkills[0],
        name: 'portable:code-review',
        authoredName: 'code-review',
        extensionName: 'portable',
        level: 'extension',
      },
    ]);
    setDisabled('portable:code-review');
    const tool = await newTool();
    // Capability semantics: the bare spelling never grants a disabled skill.
    const result = validate('code-review', tool);
    expect(result).toMatch(/Skill "code-review" not found/);
  });

  it('does not resolve a bare name whose only match is hidden from model invocation (#13683)', async () => {
    const hidden: SkillConfig = {
      ...mockSkills[0],
      name: 'portable:secret',
      authoredName: 'secret',
      extensionName: 'portable',
      level: 'extension',
      disableModelInvocation: true,
    };
    lists([hidden]);
    caches([hidden]);
    const tool = await newTool();
    // Not resolved (the bare spelling never grants a hidden skill), and the
    // error stays the generic not-found — not a load path.
    expect(validate('secret', tool)).toMatch(/Skill "secret" not found/);
  });

  it('surfaces the path-activation hint for a bare name matching a gated skill (#13683)', async () => {
    const gated: SkillConfig = {
      ...mockSkills[0],
      name: 'portable:gated',
      authoredName: 'gated',
      extensionName: 'portable',
      level: 'extension',
      paths: ['**/*.tsx'],
    };
    lists([gated]);
    caches([gated]);
    gateOnPaths();
    const tool = await newTool();
    expect(validate('gated', tool)).toMatch(/gated by path-based activation/);
  });

  it('keeps the bare spelling gated when a silent activation outruns the snapshot (#13690)', async () => {
    const gated: SkillConfig = {
      ...mockSkills[0],
      name: 'portable:gated',
      authoredName: 'gated',
      extensionName: 'portable',
      level: 'extension',
      paths: ['**/*.tsx'],
    };
    lists([gated]);
    caches([gated]);
    gateOnPaths();
    const tool = await newTool();

    // A matching file access activates the skill in the registry without
    // firing a change notification, so the snapshot still lists it as
    // paths-pending. The qualified spelling follows that stale snapshot;
    // the bare spelling consults the live registry and used to slip
    // through while the qualified one stayed blocked.
    vi.mocked(mockSkillManager.isSkillActive).mockReturnValue(true);
    expect(validate('portable:gated', tool)).toMatch(
      /gated by path-based activation/,
    );
    expect(validate('gated', tool)).toMatch(/gated by path-based activation/);

    // Once a notified refresh rebuilds the snapshot, both spellings open.
    clearCollectedSkillEntriesCache(mockSkillManager);
    const refreshed = await newTool();
    expect(validate('portable:gated', refreshed)).toBeNull();
    expect(validate('gated', refreshed)).toBeNull();
  });

  it('pins the qualified text skill during headless permission checking', async () => {
    const skill: SkillConfig = {
      ...mockSkills[0],
      name: 'portable:code-review',
      authoredName: 'code-review',
      extensionName: 'portable',
      level: 'extension',
    };
    setSkills([skill]);
    vi.mocked(config.isInteractive).mockReturnValue(false);
    vi.mocked(mockSkillManager.loadSkillForRuntime).mockImplementation(
      async (name) => (name === skill.name ? skill : null),
    );
    await skillTool.refreshSkills();
    const invocation = skillTool.build({ skill: 'code-review' });
    expect(await invocation.getDefaultPermission()).toBe('allow');
    expect(mockSkillManager.loadSkillForRuntime).toHaveBeenCalledWith(
      skill.name,
    );
    loads({ ...skill, body: 'Changed after permission checking.' });
    const result = await invocation.execute(new AbortController().signal);
    expect(partToString(result.llmContent)).toContain(skill.body);
    expect(partToString(result.llmContent)).not.toContain(
      'Changed after permission checking.',
    );
    expect(mockSkillManager.loadSkillForRuntime).toHaveBeenCalledTimes(1);
    expect(await execText(skill.name)).toContain('already loaded');
  });

  it('dedups a bare-then-qualified invocation in one session (#13683)', async () => {
    const skill: SkillConfig = {
      ...mockSkills[0],
      name: 'portable:code-review',
      authoredName: 'code-review',
      extensionName: 'portable',
      level: 'extension',
    };
    setSkills([skill]);
    loads(skill);
    await skillTool.refreshSkills();

    const first = await execText('code-review');
    expect(first).toContain(skill.body);

    // Bookkeeping keys on the resolved identity: the qualified spelling
    // must see the skill as already loaded rather than re-injecting it.
    const second = await execText('portable:code-review');
    expect(second).toContain('already loaded');
  });
});
