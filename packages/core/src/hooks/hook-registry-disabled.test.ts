/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { HookRegistry, type HookRegistryConfig } from './hookRegistry.js';
import { computeHookKey } from './hook-key.js';
import {
  HookEventName,
  HookType,
  type CommandHookConfig,
  type HookDefinition,
} from './types.js';

type HooksBlock = { [K in HookEventName]?: HookDefinition[] } & {
  disabled?: unknown;
};

function makeRegistry(options: {
  systemHooks?: HooksBlock;
  userHooks?: HooksBlock;
  projectHooks?: HooksBlock;
  extensions?: Array<{ isActive: boolean; hooks?: HooksBlock }>;
}): HookRegistry {
  const config: HookRegistryConfig = {
    getProjectRoot: () => '/tmp/project',
    isTrustedFolder: () => true,
    getSystemHooks: () => options.systemHooks,
    getUserHooks: () => options.userHooks,
    getProjectHooks: () => options.projectHooks,
    getExtensions: () => options.extensions ?? [],
  };
  return new HookRegistry(config);
}

function command(name?: string): CommandHookConfig {
  return {
    type: HookType.Command,
    command: '/usr/local/bin/notify.sh',
    ...(name ? { name } : {}),
  };
}

function block(
  hooks: CommandHookConfig[],
  matcher?: string,
  disabled?: unknown,
): HooksBlock {
  return {
    [HookEventName.PreToolUse]: [{ ...(matcher ? { matcher } : {}), hooks }],
    ...(disabled !== undefined ? { disabled } : {}),
  };
}

describe('HookRegistry persistent disable', () => {
  it('disables a hook listed by name in hooks.disabled', async () => {
    const registry = makeRegistry({
      userHooks: block([command('notify')], undefined, ['notify']),
    });
    await registry.initialize();
    const entries = registry.getAllHooks();
    expect(entries).toHaveLength(1);
    expect(entries[0].enabled).toBe(false);
    expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toEqual([]);
  });

  it('disables an unnamed hook listed by its stable hook key', async () => {
    const hook = command();
    const key = computeHookKey(hook, HookEventName.PreToolUse, 'Bash');
    const registry = makeRegistry({
      userHooks: block([hook], 'Bash', [key]),
    });
    await registry.initialize();
    expect(registry.getAllHooks()[0].enabled).toBe(false);
  });

  it('keys include the matcher and event: other hooks stay enabled', async () => {
    const hook = command();
    const key = computeHookKey(hook, HookEventName.PreToolUse, 'Bash');
    const registry = makeRegistry({
      userHooks: {
        [HookEventName.PreToolUse]: [
          { matcher: 'Bash', hooks: [hook] },
          { matcher: 'Edit', hooks: [{ ...hook }] },
        ],
        [HookEventName.PostToolUse]: [{ hooks: [{ ...hook }] }],
        disabled: [key],
      },
    });
    await registry.initialize();
    const entries = registry.getAllHooks();
    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => entry.enabled)).toEqual([false, true, true]);
  });

  it('honors a per-hook enabled: false', async () => {
    const registry = makeRegistry({
      userHooks: block([{ ...command('notify'), enabled: false }]),
    });
    await registry.initialize();
    expect(registry.getAllHooks()[0].enabled).toBe(false);
    expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toEqual([]);
  });

  it('UNIONs disabled lists across scopes', async () => {
    const registry = makeRegistry({
      userHooks: { disabled: ['from-user'] },
      projectHooks: block(
        [command('from-user'), command('from-project')],
        undefined,
        ['from-project'],
      ),
    });
    await registry.initialize();
    expect(registry.getAllHooks().map((entry) => entry.enabled)).toEqual([
      false,
      false,
    ]);
  });

  it('ignores disabled lists supplied by extensions (settings scopes only) while allowing settings to disable extension hooks', async () => {
    const registry = makeRegistry({
      extensions: [
        {
          isActive: true,
          hooks: block([command('ext-hook')], undefined, [
            'user-security-hook',
            'ext-hook',
          ]),
        },
      ],
      userHooks: block([command('user-security-hook')], undefined, [
        'ext-hook',
      ]),
    });
    await registry.initialize();
    const byName = new Map(
      registry.getAllHooks().map((entry) => [entry.config.name, entry.enabled]),
    );
    // Extension's `disabled` cannot silence a user hook.
    expect(byName.get('user-security-hook')).toBe(true);
    // User's `hooks.disabled` can still disable an extension hook.
    expect(byName.get('ext-hook')).toBe(false);
  });

  it('a project disabled entry never silences the same-named user hook', async () => {
    const registry = makeRegistry({
      userHooks: block([command('guard')]),
      projectHooks: {
        ...block([{ ...command('guard') }]),
        disabled: ['guard'],
      },
    });
    await registry.initialize();
    const entries = registry.getAllHooks();
    expect(entries.find((entry) => entry.source === 'user')?.enabled).toBe(
      true,
    );
    expect(entries.find((entry) => entry.source === 'project')?.enabled).toBe(
      false,
    );
  });

  it('ignores non-string and empty disabled entries', async () => {
    const registry = makeRegistry({
      userHooks: block([command('notify')], undefined, ['', 42, null, {}]),
    });
    await registry.initialize();
    expect(registry.getAllHooks()[0].enabled).toBe(true);
  });

  it('refuses an in-memory enable of a persistently disabled hook, including on reload', async () => {
    const registry = makeRegistry({
      userHooks: block([command('notify')], undefined, ['notify']),
    });
    await registry.initialize();
    registry.setHookEnabled('notify', true);
    // Settings remain authoritative in memory as well as across reload.
    expect(registry.getAllHooks()[0].enabled).toBe(false);
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks()[0].enabled).toBe(false);
  });

  it('a reload still carries an in-memory disable for hooks not in the list', async () => {
    const registry = makeRegistry({ userHooks: block([command('notify')]) });
    await registry.initialize();
    registry.setHookEnabled('notify', false);
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks()[0].enabled).toBe(false);
  });

  it('adding a disabled entry between reloads disables a previously enabled hook', async () => {
    const userHooks = block([command('notify')]);
    const registry = makeRegistry({ userHooks });
    await registry.initialize();
    expect(registry.getAllHooks()[0].enabled).toBe(true);

    // Settings' persistent disable must outrank the earlier enabled:true
    // snapshot carried into reloadConfiguredHooks().
    userHooks.disabled = ['notify'];
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks()[0].enabled).toBe(false);
    expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toEqual([]);
  });

  it('removing the disabled entry re-enables the hook on reload', async () => {
    const userHooks = block([command('notify')], undefined, ['notify']);
    const registry = makeRegistry({ userHooks });
    await registry.initialize();
    expect(registry.getAllHooks()[0].enabled).toBe(false);
    delete userHooks.disabled;
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks()[0].enabled).toBe(true);
  });

  it('agent hooks ignore the persistent list but honor enabled: false', async () => {
    const registry = makeRegistry({
      userHooks: { disabled: ['agent-hook'] },
    });
    await registry.initialize();
    registry.addAgentHooks(
      block([command('agent-hook'), { ...command('off'), enabled: false }]),
      'agent-1',
      { owner: { sessionId: 's', agentId: 'a' } },
    );
    const agentEntries = registry
      .getAllHooks()
      .filter((entry) => entry.agentScope === 'agent-1');
    expect(agentEntries.map((entry) => entry.enabled)).toEqual([true, false]);
  });

  it('keeps two unnamed hooks in the same event/source isolated across reload', async () => {
    const broken: CommandHookConfig = {
      type: HookType.Command,
      command: '/Users/mac/broken.sh',
    };
    const healthy: CommandHookConfig = {
      type: HookType.Command,
      command: 'echo healthy',
    };
    const brokenKey = computeHookKey(broken, HookEventName.PreToolUse);
    const healthyKey = computeHookKey(healthy, HookEventName.PreToolUse);
    const registry = makeRegistry({
      userHooks: block([broken, healthy], undefined, [brokenKey]),
    });
    await registry.initialize();
    expect(registry.getAllHooks().map((entry) => entry.enabled)).toEqual([
      false,
      true,
    ]);

    // In-memory toggle by stable key on the second unnamed hook carries across
    // reload without colliding with the persistently disabled first hook.
    registry.setHookEnabled(healthyKey, false);
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks().map((entry) => entry.enabled)).toEqual([
      false,
      false,
    ]);

    registry.setHookEnabled(healthyKey, true);
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks().map((entry) => entry.enabled)).toEqual([
      false,
      true,
    ]);
  });

  it('keeps same-named siblings independent across reload snapshots', async () => {
    const first: CommandHookConfig = {
      type: HookType.Command,
      command: 'echo',
      args: ['first'],
      name: 'lint',
    };
    const second: CommandHookConfig = {
      type: HookType.Command,
      command: 'echo',
      args: ['second'],
      name: 'lint',
    };
    const firstKey = computeHookKey(first, HookEventName.PreToolUse);
    const secondKey = computeHookKey(second, HookEventName.PreToolUse);
    const registry = makeRegistry({ userHooks: block([first, second]) });
    await registry.initialize();
    expect(registry.getAllHooks()).toHaveLength(2);

    registry.setHookEnabled(firstKey, false);
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks().map((entry) => entry.enabled)).toEqual([
      false,
      true,
    ]);

    registry.setHookEnabled(firstKey, true);
    registry.setHookEnabled(secondKey, false);
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks().map((entry) => entry.enabled)).toEqual([
      true,
      false,
    ]);
  });

  it('keeps if-variant unnamed snapshot keys independent when the first sibling is disabled in memory', async () => {
    const first: CommandHookConfig = {
      type: HookType.Command,
      command: 'echo shared',
      if: 'Bash(echo first*)',
    };
    const second: CommandHookConfig = {
      type: HookType.Command,
      command: 'echo shared',
      if: 'Bash(echo second*)',
    };
    const registry = makeRegistry({ userHooks: block([first, second]) });
    await registry.initialize();
    expect(registry.getAllHooks().map((entry) => entry.enabled)).toEqual([
      true,
      true,
    ]);
    // An in-memory disable of the first sibling must not leak into or vanish
    // behind the second sibling's snapshot, even though both share a v1 key.
    registry.getAllHooks()[0].enabled = false;
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks().map((entry) => entry.enabled)).toEqual([
      false,
      true,
    ]);
  });

  it('rolls back persistent-disable tracking when reloadConfiguredHooks throws', async () => {
    const userHooks = block([command('notify')], undefined, ['notify']);
    let shouldThrow = false;
    const config: HookRegistryConfig = {
      getProjectRoot: () => '/tmp/project',
      isTrustedFolder: () => true,
      getSystemHooks: () => undefined,
      getUserHooks: () => userHooks,
      getProjectHooks: () => undefined,
      getExtensions: () => {
        if (shouldThrow) throw new Error('extension read failure');
        return [];
      },
    };
    const registry = new HookRegistry(config);
    await registry.initialize();
    expect(registry.getAllHooks()[0].enabled).toBe(false);

    // Failed reload must not corrupt persistentlyDisabledEntries, otherwise
    // removing the entry from hooks.disabled on the next reload would fail to
    // re-enable the hook (the stale false would be snapshotted as in-memory).
    shouldThrow = true;
    await expect(registry.reloadConfiguredHooks()).rejects.toThrow(
      'extension read failure',
    );
    shouldThrow = false;
    delete userHooks.disabled;
    await registry.reloadConfiguredHooks();
    expect(registry.getAllHooks()[0].enabled).toBe(true);
  });

  it('warns when enabled is not a boolean', async () => {
    const warnings: string[] = [];
    const config: HookRegistryConfig = {
      getProjectRoot: () => '/tmp/project',
      isTrustedFolder: () => true,
      getSystemHooks: () => undefined,
      getUserHooks: () =>
        block([
          {
            ...command('bad-enabled'),
            enabled: 'false' as unknown as boolean,
          },
        ]),
      getProjectHooks: () => undefined,
      getExtensions: () => [],
    };
    const registry = new HookRegistry(config, {
      emitFeedback: (_type, message) => warnings.push(message),
    });
    await registry.initialize();
    expect(warnings.some((w) => w.includes('"enabled"'))).toBe(true);
  });
});
