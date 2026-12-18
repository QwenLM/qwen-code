/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const debugLoggerSpies = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  isEnabled: () => true,
}));
vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => debugLoggerSpies,
}));
import {
  applySkillAllowedTools,
  applySkillSideEffects,
  AutofixPrActivationError,
  canApplySkillSideEffects,
  collectAvailableSkillEntries,
  clearCollectedSkillEntriesCache,
  clearLoadedSkillTracking,
  skillModelInvocationBlock,
} from './skill-utils.js';
import { ToolNames } from './tool-names.js';
import type { ToolRegistry } from './tool-registry.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import type { SkillManager } from '../skills/skill-manager.js';
import type { SkillConfig } from '../skills/types.js';
import type { Config } from '../config/config.js';

function mockPermissionManager(): {
  pm: PermissionManager;
  addSessionAllowRule: ReturnType<typeof vi.fn>;
} {
  const addSessionAllowRule = vi.fn();
  return {
    pm: { addSessionAllowRule } as unknown as PermissionManager,
    addSessionAllowRule,
  };
}

/** Asserts exactly `rules` were added, in order, none trust-gated. */
function expectUngatedRules(
  addSessionAllowRule: ReturnType<typeof vi.fn>,
  rules: string[],
) {
  expect(addSessionAllowRule).toHaveBeenCalledTimes(rules.length);
  rules.forEach((rule, i) =>
    expect(addSessionAllowRule).toHaveBeenNthCalledWith(i + 1, rule, {
      trustGated: false,
    }),
  );
}

describe('applySkillAllowedTools', () => {
  it("marks the grants trust-gated when told to — a project skill's rules apply only while the folder is trusted", () => {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    applySkillAllowedTools(pm, ['Bash(git *)'], { trustGated: true });
    expect(addSessionAllowRule).toHaveBeenCalledWith('Bash(git *)', {
      trustGated: true,
    });
  });

  it('adds one session allow rule per entry, verbatim and in order', () => {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    const rules = ['Bash(git *)', 'Edit', 'mcp__server__tool'];
    applySkillAllowedTools(pm, rules);
    expectUngatedRules(addSessionAllowRule, rules);
  });

  it('no-ops when allowedTools is undefined', () => {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    applySkillAllowedTools(pm, undefined);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
  });

  it('no-ops when allowedTools is empty', () => {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    applySkillAllowedTools(pm, []);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
  });

  it('no-ops without throwing when there is no permission manager', () => {
    expect(() => applySkillAllowedTools(null, ['Bash(git *)'])).not.toThrow();
    expect(() =>
      applySkillAllowedTools(undefined, ['Bash(git *)']),
    ).not.toThrow();
  });

  it('delegates malformed-entry handling to the permission manager (does not pre-filter)', () => {
    // The permission manager is the single authority on rule validity: the
    // helper forwards every entry and lets addSessionAllowRule log/skip bad
    // ones, keeping validation in one place.
    const { pm, addSessionAllowRule } = mockPermissionManager();
    applySkillAllowedTools(pm, ['Bash(unbalanced', 'Read']);
    expectUngatedRules(addSessionAllowRule, ['Bash(unbalanced', 'Read']);
  });
});

describe('canApplySkillSideEffects', () => {
  const trusted = { isExplicitlyTrustedFolder: () => true };
  const untrusted = { isExplicitlyTrustedFolder: () => false };

  it('gates project skills on folder trust', () => {
    expect(canApplySkillSideEffects({ level: 'project' }, trusted)).toBe(true);
    expect(canApplySkillSideEffects({ level: 'project' }, untrusted)).toBe(
      false,
    );
  });

  it.each(['user', 'extension', 'bundled'] as const)(
    'never gates %s skills, which are not repo-controlled',
    (level) => {
      expect(canApplySkillSideEffects({ level }, untrusted)).toBe(true);
    },
  );
});

describe('applySkillSideEffects', () => {
  beforeEach(() => {
    // Module-scoped spies: uncleared, each case sees earlier cases' log calls
    // and the positive and negative assertions below stop meaning anything.
    debugLoggerSpies.warn.mockClear();
    debugLoggerSpies.debug.mockClear();
  });

  const gatedSkill = {
    name: 'gated-skill',
    description: 'Gated',
    level: 'user',
    filePath: '/skills/gated-skill/SKILL.md',
    skillRoot: '/skills/gated-skill',
    body: 'Body.',
    allowedTools: ['Edit'],
    hooks: {
      PreToolUse: [
        {
          matcher: 'Shell',
          hooks: [{ type: 'command', command: './gate.sh' }],
        },
      ],
    },
  } as unknown as SkillConfig;

  const expectGatedResolves = (config: Config | null | undefined) =>
    expect(applySkillSideEffects(config, gatedSkill)).resolves.toBeUndefined();
  const expectEditAllowed = (addSessionAllowRule: ReturnType<typeof vi.fn>) =>
    expect(addSessionAllowRule).toHaveBeenCalledWith('Edit', {
      trustGated: false,
    });

  function makeConfig(
    overrides: Partial<{
      isExplicitlyTrustedFolder: () => boolean;
      getHookSystem: () => unknown;
      getSessionId: () => string | undefined;
      isWorkspaceAgentSession: () => boolean;
    }> = {},
  ) {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    const addSessionHook = vi.fn();
    const config = {
      isExplicitlyTrustedFolder: () => true,
      getPermissionManager: () => pm,
      getSessionId: () => 'session-1',
      enableReviewWorkflow: vi.fn().mockResolvedValue(undefined),
      enableAutofixPrTool: vi.fn().mockResolvedValue(undefined),
      getHookSystem: () => ({
        getSessionHooksManager: () => ({
          addSessionHook,
          getHooksForEvent: () => [],
        }),
      }),
      ...overrides,
    } as unknown as Config;
    return { config, addSessionAllowRule, addSessionHook };
  }

  it('applies both allowedTools and hooks', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig();
    await applySkillSideEffects(config, gatedSkill);
    expectEditAllowed(addSessionAllowRule);
    expect(addSessionHook).toHaveBeenCalledTimes(1);
  });

  // Hooks can be disabled session-wide (`disableAllHooks`, safe/bare mode, ACP
  // `skipHooks`), so no hook system is built; without the guard,
  // getSessionHooksManager() on undefined crashes every skill invocation.
  it('registers nothing and does not throw when there is no hook system', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      getHookSystem: () => undefined,
    });
    await expectGatedResolves(config);
    expect(addSessionHook).not.toHaveBeenCalled();
    // The allowedTools half still applies — only the hooks are skipped.
    expectEditAllowed(addSessionAllowRule);
    // Pinned at `warn`: a promised gate is being dropped, and at `debug` the
    // only trace of that would sit below the level anyone reads.
    expect(debugLoggerSpies.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping hook registration for skill'),
    );
    expect(debugLoggerSpies.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('Skipping hook registration for skill'),
    );
  });

  // Pins `applySkillHooks`'s `if (!skill.hooks) return;`, which lets the
  // no-hook-system branch below it be a `warn` that fires only for a skill
  // declaring a gate. Without it, every hookless skill in a hooks-disabled
  // session warns: the steady-state noise the level was chosen to avoid.
  it('stays silent for a skill that declares no hooks, even with no hook system', async () => {
    const { config, addSessionAllowRule } = makeConfig({
      getHookSystem: () => undefined,
    });
    const hookless = { ...gatedSkill, hooks: undefined } as SkillConfig;

    await applySkillSideEffects(config, hookless);

    expect(debugLoggerSpies.warn).not.toHaveBeenCalled();
    // The allowedTools half is unaffected by the hooks early return.
    expectEditAllowed(addSessionAllowRule);
  });

  it('stays silent for a skill whose hooks block parses to nothing', async () => {
    const { config, addSessionAllowRule } = makeConfig({
      getHookSystem: () => undefined,
    });
    // `parseSkillContent` assigns `{}` for an explicit `hooks: {}` and for a
    // block whose event names are all unknown, and `{}` is truthy — so this
    // is the shape a `!skill.hooks` guard alone lets through.
    const emptyHooks = { ...gatedSkill, hooks: {} } as SkillConfig;

    await applySkillSideEffects(config, emptyHooks);

    expect(debugLoggerSpies.warn).not.toHaveBeenCalled();
    expectEditAllowed(addSessionAllowRule);
  });

  it('registers nothing and does not throw when there is no session id', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      getSessionId: () => undefined,
    });
    await expectGatedResolves(config);
    expect(addSessionHook).not.toHaveBeenCalled();
    // Same asymmetry as the no-hook-system case: only hooks are skipped. Else
    // hoisting the session-id guard above `applySkillAllowedTools` goes
    // untested.
    expectEditAllowed(addSessionAllowRule);
  });

  it('applies neither for a project skill in an untrusted folder', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      isExplicitlyTrustedFolder: () => false,
    });
    const projectSkill = {
      ...gatedSkill,
      level: 'project',
    } as unknown as SkillConfig;
    await applySkillSideEffects(config, projectSkill);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
    expect(addSessionHook).not.toHaveBeenCalled();
  });

  it('warns for a project skill in an untrusted folder that declares only hooks', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      isExplicitlyTrustedFolder: () => false,
    });
    // The sibling test above uses a skill carrying both halves, so it passes
    // on the `allowedTools` operand alone. This one pins the `|| skill.hooks`
    // half: a skill whose only side effect is a gate must still say so.
    const hooksOnly = {
      ...gatedSkill,
      level: 'project',
      allowedTools: undefined,
    } as unknown as SkillConfig;

    await applySkillSideEffects(config, hooksOnly);

    expect(addSessionAllowRule).not.toHaveBeenCalled();
    expect(addSessionHook).not.toHaveBeenCalled();
    expect(debugLoggerSpies.warn).toHaveBeenCalledWith(
      expect.stringContaining('requires explicit folder trust'),
    );
  });

  // A workspace agent's capability boundary is read-only, and a skill hook
  // spawns a command before the invocation guard ever runs.
  it('applies no side effects in a workspace-agent session', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      isWorkspaceAgentSession: () => true,
    });
    await applySkillSideEffects(config, gatedSkill);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
    expect(addSessionHook).not.toHaveBeenCalled();
    expect(debugLoggerSpies.warn).toHaveBeenCalledWith(
      expect.stringContaining('workspace-agent session'),
    );

    await applySkillSideEffects(config, {
      ...gatedSkill,
      name: 'review',
      level: 'bundled',
    } as SkillConfig);
    expect(config.enableReviewWorkflow).not.toHaveBeenCalled();

    await applySkillSideEffects(config, {
      ...gatedSkill,
      name: 'autofix-pr',
      level: 'bundled',
    } as SkillConfig);
    expect(config.enableAutofixPrTool).not.toHaveBeenCalled();
  });

  it('is a no-op without a config', async () => {
    await expectGatedResolves(null);
    await expectGatedResolves(undefined);
  });
  it.each([
    ['review', 'bundled', true],
    ['review', 'project', false],
    ['review', 'user', false],
    ['other', 'bundled', false],
  ] as const)(
    'activates workflows only for %s at %s level',
    async (name, level, enabled) => {
      const { config } = makeConfig();
      await applySkillSideEffects(config, { ...gatedSkill, name, level });
      expect(config.enableReviewWorkflow).toHaveBeenCalledTimes(
        enabled ? 1 : 0,
      );
    },
  );
  it.each([
    ['autofix-pr', 'bundled', true],
    ['autofix-pr', 'project', false],
    ['autofix-pr', 'user', false],
    ['other', 'bundled', false],
  ] as const)(
    'activates autofix_pr tool only for %s at %s level',
    async (name, level, enabled) => {
      const { config } = makeConfig();
      await applySkillSideEffects(config, { ...gatedSkill, name, level });
      expect(config.enableAutofixPrTool).toHaveBeenCalledTimes(enabled ? 1 : 0);
    },
  );

  it('wraps autofix_pr activation errors in AutofixPrActivationError', async () => {
    const { config } = makeConfig();
    vi.mocked(config.enableAutofixPrTool).mockRejectedValueOnce(
      new Error('setTools failed'),
    );
    await expect(
      applySkillSideEffects(config, {
        ...gatedSkill,
        name: 'autofix-pr',
        level: 'bundled',
      }),
    ).rejects.toBeInstanceOf(AutofixPrActivationError);
  });
});

describe('skillModelInvocationBlock', () => {
  const skill = {
    name: 'gated-skill',
    level: 'user',
    filePath: '/skills/gated-skill/SKILL.md',
    body: 'Body.',
  } as unknown as SkillConfig;

  it.each([
    [{}, undefined],
    [{ enabled: false }, 'disabled'],
    [{ hidden: true }, 'hidden'],
    [{ active: false }, 'inactive'],
    [{ enabled: false, hidden: true, active: false }, 'disabled'],
  ] as const)('%o -> %s', (opts, expected) => {
    const config = {
      isSkillEnabled: () => ('enabled' in opts ? opts.enabled : true),
    } as unknown as Config;
    const skillManager = {
      isSkillActive: () => ('active' in opts ? opts.active : true),
    } as unknown as SkillManager;
    const subject =
      'hidden' in opts ? { ...skill, disableModelInvocation: true } : skill;
    expect(skillModelInvocationBlock(config, skillManager, subject)).toBe(
      expected,
    );
  });
});

describe('collectAvailableSkillEntries memoize cache', () => {
  function mockSkillManager(): SkillManager {
    return {
      listSkills: vi.fn().mockResolvedValue([]),
      isSkillActive: vi.fn().mockReturnValue(false),
    } as unknown as SkillManager;
  }

  function mockConfig(): Config {
    return {
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      isSkillEnabled: vi.fn().mockReturnValue(true),
      getModelInvocableCommandsProvider: vi.fn().mockReturnValue(null),
    } as unknown as Config;
  }

  function setup() {
    vi.useFakeTimers();
    return { sm: mockSkillManager(), cfg: mockConfig() };
  }

  afterEach(() => {
    clearCollectedSkillEntriesCache();
    vi.useRealTimers();
  });

  it('returns the same promise on cache hit within TTL', async () => {
    const { sm, cfg } = setup();

    const r1 = collectAvailableSkillEntries(sm, cfg);
    const r2 = collectAvailableSkillEntries(sm, cfg);

    // The underlying scan should run only once.
    expect(sm.listSkills).toHaveBeenCalledTimes(1);
    // Both calls resolve to the exact same result object.
    const [v1, v2] = await Promise.all([r1, r2]);
    expect(v1).toBe(v2);
  });

  it('rescans after TTL expires', async () => {
    const { sm, cfg } = setup();

    await collectAvailableSkillEntries(sm, cfg);
    vi.advanceTimersByTime(2001);
    await collectAvailableSkillEntries(sm, cfg);

    expect(sm.listSkills).toHaveBeenCalledTimes(2);
  });

  it('evicts cache entry on rejection so next caller retries', async () => {
    const { sm, cfg } = setup();

    (sm.listSkills as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([]);

    const p1 = collectAvailableSkillEntries(sm, cfg);
    await expect(p1).rejects.toThrow('boom');

    // Flush microtask queue so the .catch() eviction handler runs.
    await vi.runAllTimersAsync();

    const p2 = collectAvailableSkillEntries(sm, cfg);
    await expect(p2).resolves.toBeDefined();
    expect(sm.listSkills).toHaveBeenCalledTimes(2);
  });

  it('clearCollectedSkillEntriesCache evicts the entry', async () => {
    const { sm, cfg } = setup();

    await collectAvailableSkillEntries(sm, cfg);
    clearCollectedSkillEntriesCache(sm);
    await collectAvailableSkillEntries(sm, cfg);

    expect(sm.listSkills).toHaveBeenCalledTimes(2);
  });
});

describe('clearLoadedSkillTracking', () => {
  it('clears the SkillTool tracker when one is registered', () => {
    const clearLoadedSkills = vi.fn();
    const registry = {
      getTool: vi.fn().mockReturnValue({ clearLoadedSkills }),
    } as unknown as ToolRegistry;

    clearLoadedSkillTracking(registry, 'test-boundary');

    expect(registry.getTool).toHaveBeenCalledWith(ToolNames.SKILL);
    expect(clearLoadedSkills).toHaveBeenCalledTimes(1);
  });

  it('no-ops when the registry or tracker is missing', () => {
    expect(() =>
      clearLoadedSkillTracking(undefined, 'test-boundary'),
    ).not.toThrow();

    const registry = {
      getTool: vi.fn().mockReturnValue(undefined),
    } as unknown as ToolRegistry;
    expect(() =>
      clearLoadedSkillTracking(registry, 'test-boundary'),
    ).not.toThrow();
  });
});
