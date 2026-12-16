/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSettings, SettingScope } from '../../config/settings.js';
import type { LoadedSettings } from '../../config/settings.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { InfoMessage } from '../components/messages/StatusMessages.js';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../../test-utils/hook-settings-fixture.js';
import {
  collectManagedHooks,
  computeHookKey,
} from '../../config/hook-management.js';
import {
  HooksConfigSource,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  parseHooksManagementRequest,
  runHooksManagementSubcommand,
} from './hooks-management.js';
import { hooksCommand } from './hooksCommand.js';

const keyOf = (command: string) =>
  computeHookKey(
    commandHook(command) as unknown as HookConfig,
    'PreToolUse',
    undefined,
  );

const disabledOf = (settings: Record<string, unknown>): unknown =>
  (settings['hooks'] as Record<string, unknown> | undefined)?.['disabled'];

describe('parseHooksManagementRequest', () => {
  it('recognizes the management subcommands', () => {
    expect(parseHooksManagementRequest('doctor')).toMatchObject({
      action: 'doctor',
    });
    expect(parseHooksManagementRequest('disable --broken')).toMatchObject({
      action: 'disable',
      broken: true,
    });
    expect(parseHooksManagementRequest('enable --all')).toMatchObject({
      action: 'enable',
      all: true,
    });
    expect(parseHooksManagementRequest('disable v1:Stop:*:abc')).toMatchObject({
      action: 'disable',
      positionals: ['v1:Stop:*:abc'],
    });
  });

  it('parses remove with a JSON target and an allowed scope', () => {
    expect(
      parseHooksManagementRequest('remove --scope=workspace "named hook"'),
    ).toMatchObject({
      action: 'remove',
      scope: 'workspace',
      positionals: ['named hook'],
    });
  });

  it('leaves bare, list and unknown input to the existing behaviour', () => {
    expect(parseHooksManagementRequest('')).toBeUndefined();
    expect(parseHooksManagementRequest('list')).toBeUndefined();
    expect(parseHooksManagementRequest('nonsense')).toBeUndefined();
  });
});

describe('/hooks management subcommands', () => {
  let fixture: HookSettingsFixture;
  let settings: LoadedSettings;
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fixture = createHookSettingsFixture('hooks-slash-');
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook('/Users/dev/.local/bin/notify'),
        commandHook('echo healthy', { name: 'healthy' }),
      ]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    reload = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  const context = () => {
    const ctx = createMockCommandContext();
    // Assign after construction: the helper's deep merge copies own keys only,
    // which would strip LoadedSettings' prototype methods.
    ctx.services.settings = settings;
    return ctx;
  };

  const run = (args: string) => {
    const request = parseHooksManagementRequest(args);
    if (!request) throw new Error(`not a management request: ${args}`);
    return runHooksManagementSubcommand(context(), request, reload);
  };

  it('removes a named hook and only its orphaned disabled identities', async () => {
    const removed = commandHook('echo drop', { name: 'drop-name' });
    const key = computeHookKey(
      removed as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [removed, commandHook('echo keep')]),
        disabled: [key, 'drop-name', 'preserve-me'],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const ctx = context();
    // A completed enumeration with no runtime hooks: the orphaned name alias
    // is safe to prune. Without a Config the command must keep it instead.
    ctx.services.config = {
      getHookSystem: () => undefined,
      getExtensions: () => [],
    } as unknown as Config;
    const request = parseHooksManagementRequest(
      'remove drop-name --scope user',
    )!;
    const result = await runHooksManagementSubcommand(ctx, request, reload);
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    expect((result as { content: string }).content).toContain(
      'Hook definitions reloaded',
    );
    const raw = fixture.readUser();
    const definitions = (raw['hooks'] as Record<string, unknown>)['PreToolUse'];
    expect(definitions).toHaveLength(1);
    expect(
      (definitions as Array<Record<string, unknown>>)[0]!['hooks'],
    ).toEqual([commandHook('echo keep')]);
    expect(disabledOf(raw)).toEqual(['preserve-me']);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('removes a workspace-owned definition with the requested scope', async () => {
    const command = commandHook('echo workspace owned');
    const key = computeHookKey(
      command as unknown as HookConfig,
      'Stop',
      undefined,
    );
    const userBefore = fixture.readUser();
    fixture.writeWorkspace({
      hooks: {
        ...hookBlock('Stop', [command]),
        disabled: ['keep-me'],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const result = await run(`remove ${JSON.stringify(key)} --scope workspace`);
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    const workspace = fixture.readWorkspace()['hooks'] as Record<
      string,
      unknown
    >;
    expect(workspace['Stop']).toBeUndefined();
    expect(workspace['disabled']).toEqual(['keep-me']);
    expect(fixture.readUser()).toEqual(userBefore);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('refuses a workspace remove when the session forbids workspace settings writes', async () => {
    const command = commandHook('echo workspace owned');
    const key = computeHookKey(
      command as unknown as HookConfig,
      'Stop',
      undefined,
    );
    fixture.writeWorkspace({ hooks: hookBlock('Stop', [command]) });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const ctx = createMockCommandContext();
    ctx.services.settings = settings;
    ctx.executionPolicy = {
      allowSessionReset: true,
      allowWorkspaceSettingsWrite: false,
      persistModelSelection: true,
      blockedBuiltinCommandNames: [],
    };
    const before = fixture.readWorkspace();
    const request = parseHooksManagementRequest(
      `remove ${JSON.stringify(key)} --scope workspace`,
    );
    const result = await runHooksManagementSubcommand(ctx, request!, reload);
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toContain('not available');
    expect(fixture.readWorkspace()).toEqual(before);
    expect(reload).not.toHaveBeenCalled();
  });

  it('points at --scope when a full key names a system row and a different writable user row', async () => {
    const key = computeHookKey(
      commandHook('echo same') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    fixture.writeSystem({
      hooks: hookBlock('Stop', [commandHook('echo same', { timeout: 10 })]),
    });
    fixture.writeUser({
      hooks: hookBlock('Stop', [commandHook('echo same', { timeout: 20 })]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const result = await run(`remove ${JSON.stringify(key)}`);
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    const content = (result as { content: string }).content;
    expect(content).toContain('--scope user');
    expect(content).not.toContain('administrator-owned');
  });

  it('requires a scope for distinct same-key definitions across scopes', async () => {
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo shared', { name: 'user-copy' }),
      ]),
    });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [
        commandHook('echo shared', { name: 'workspace-copy' }),
      ]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const key = computeHookKey(
      commandHook('echo shared') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    const userBefore = fixture.readUser();
    const beforeWorkspace = fixture.readWorkspace();
    const result = await run(`remove ${JSON.stringify(key)}`);
    expect(result).toMatchObject({ messageType: 'error' });
    expect((result as { content: string }).content).toContain('across scopes');
    expect(fixture.readUser()).toEqual(userBefore);
    expect(fixture.readWorkspace()).toEqual(beforeWorkspace);
    expect(reload).not.toHaveBeenCalled();
    const removed = await run(
      `remove ${JSON.stringify(key)} --scope workspace`,
    );
    expect(removed).toMatchObject({ messageType: 'info' });
    expect(fixture.readWorkspace()['hooks']).toBeUndefined();
    expect(fixture.readUser()).toEqual(userBefore);
    expect(reload).toHaveBeenCalledOnce();
    await run('remove user-copy --scope user');
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown> | undefined)?.[
        'Stop'
      ],
    ).toBeUndefined();
  });

  it('does not let a missing --scope value consume the next flag', async () => {
    const before = fixture.readUser();
    const result = await run('remove --scope --all');
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect(fixture.readUser()).toEqual(before);
    expect(reload).not.toHaveBeenCalled();
  });

  it('refuses a full key shared by differently named definitions without writing', async () => {
    const first = commandHook('echo duplicate', { name: 'first' });
    const second = commandHook('echo duplicate', { name: 'second' });
    const key = computeHookKey(
      first as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [first, second]) });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const before = fixture.readUser();
    const result = await run(`remove ${JSON.stringify(key)}`);
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toContain(
      'unique hook name',
    );
    expect(fixture.readUser()).toEqual(before);
    expect(reload).not.toHaveBeenCalled();
    await run('remove second');
    expect(
      (
        (fixture.readUser()['hooks'] as Record<string, unknown>)[
          'PreToolUse'
        ] as Array<Record<string, unknown>>
      )[0]!['hooks'],
    ).toEqual([first]);
  });

  it('does not suggest a disable command for already disabled hooks', async () => {
    const command = commandHook('/Deps/dev/no-tool');
    const key = computeHookKey(
      command as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [command]),
        disabled: [key],
      },
      disableAllHooks: true,
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const result = (await run('doctor')) as { content: string };
    expect(result.content).toContain('disabled (disableAllHooks)');
    expect(result.content).toContain('disableAllHooks');
    expect(result.content).not.toContain('Disable: /hooks disable');

    // The per-hook list alone must suppress the remedy too, without the
    // whole-set switch masking it.
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [command]),
        disabled: [key],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const perHook = (await run('doctor')) as { content: string };
    expect(perHook.content).toContain('disabled (hooks.disabled)');
    expect(perHook.content).not.toContain('Disable: /hooks disable');

    // Positive control: an enabled broken hook does get the remedy.
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [command]) });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const enabled = (await run('doctor')) as { content: string };
    expect(enabled.content).toContain('Disable: /hooks disable');
  });

  it('doctor reports counts, findings and a disable command', async () => {
    const result = await run('doctor');
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    const content = (result as { content: string }).content;
    expect(content).toContain('2 configured, 1 broken, 0 warning');
    expect(content).toContain('[broken]');
    expect(content).toContain('/hooks disable `"v1:PreToolUse:*:');
    expect(reload).not.toHaveBeenCalled();
  });

  it('quotes and parses a key with whitespace and a C1 character', async () => {
    const matcher = 'Foo  Bar\u009b"quoted"';
    const command = commandHook('/Users/dev/no-tool');
    const key = computeHookKey(
      command as unknown as HookConfig,
      'PreToolUse',
      matcher,
    );
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [command], matcher),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });

    const report = await run('doctor');
    const content = (report as { content: string }).content;
    expect(content).toContain('\\u009b');
    expect(content).not.toContain('\u009b');
    const marker = 'Disable: /hooks disable ';
    const line = content.split('\n').find((text) => text.includes(marker))!;
    const target = line.slice(line.indexOf(marker) + marker.length).trim();
    const fence = /^`+/.exec(target)?.[0] ?? '';
    expect(fence).not.toBe('');
    expect(target.endsWith(fence)).toBe(true);
    const quoted = target.slice(fence.length, -fence.length);
    expect(JSON.parse(quoted)).toBe(key);

    const request = parseHooksManagementRequest(`disable ${quoted}`);
    expect(request).toMatchObject({
      action: 'disable',
      positionals: [key],
    });
    await runHooksManagementSubcommand(context(), request!, reload);
    expect(disabledOf(fixture.readUser())).toEqual([key]);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('renders a complete copyable target through the real InfoMessage', async () => {
    const matcher = '*pair*`code``span`*tail*';
    const command = commandHook('/Users/dev/no-tool');
    const key = computeHookKey(
      command as unknown as HookConfig,
      'PreToolUse',
      matcher,
    );
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [command], matcher),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });

    const report = await run('doctor');
    const display = renderWithProviders(
      createElement(InfoMessage, {
        text: (report as { content: string }).content,
      }),
    );
    const frame = display.lastFrame()?.replace(/\n/g, '');
    expect(frame).toContain(`/hooks disable ${JSON.stringify(key)}`);
    display.unmount();
  });

  it('disable persists the key and reloads', async () => {
    const key = keyOf('echo healthy');
    const result = await run(`disable ${key}`);
    expect((result as { content: string }).content).toContain(key);
    expect((result as { content: string }).content).toContain(
      'Hook definitions reloaded.',
    );
    expect(disabledOf(fixture.readUser())).toEqual([key]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('disable --broken persists every broken key', async () => {
    await run('disable --broken');
    expect(disabledOf(fixture.readUser())).toEqual([
      keyOf('/Users/dev/.local/bin/notify'),
    ]);
  });

  it('disable --all sets the top-level switch', async () => {
    await run('disable --all');
    expect(fixture.readUser()['disableAllHooks']).toBe(true);
    await run('enable --all');
    expect(fixture.readUser()['disableAllHooks']).toBe(false);
  });

  it('enable clears the key and the name form and names the written scope', async () => {
    const key = keyOf('echo healthy');
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('/Users/dev/.local/bin/notify'),
          commandHook('echo healthy', { name: 'healthy' }),
        ]),
        disabled: [key, 'healthy'],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const ctx = context();
    // A completed enumeration is what makes clearing the name form safe.
    ctx.services.config = {
      getHookSystem: () => undefined,
      getExtensions: () => [],
    } as unknown as Config;
    const request = parseHooksManagementRequest('enable healthy')!;
    const result = await runHooksManagementSubcommand(ctx, request, reload);
    expect((result as { content: string }).content).toContain(
      'Hook enabled in user settings.',
    );
    expect(disabledOf(fixture.readUser())).toBeUndefined();
  });

  it('enable keeps a name alias when no Config can enumerate the runtime hooks', async () => {
    const key = keyOf('echo healthy');
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('echo healthy', { name: 'healthy' }),
        ]),
        disabled: [key, 'healthy'],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const ctx = context();
    ctx.services.config = null;
    const request = parseHooksManagementRequest(
      `enable ${JSON.stringify(key)}`,
    )!;
    const result = await runHooksManagementSubcommand(ctx, request, reload);
    expect((result as { content: string }).content).toContain(
      'Still disabled by hooks.disabled in: user.',
    );
    expect(disabledOf(fixture.readUser())).toEqual(['healthy']);
  });

  it('refuses an ambiguous target without writing', async () => {
    const before = fixture.readUser();
    const result = await run('disable v1:PreToolUse:*:');
    expect(result).toMatchObject({ messageType: 'error' });
    expect((result as { content: string }).content).toContain(
      'matches more than one hook',
    );
    expect(fixture.readUser()).toEqual(before);
    expect(reload).not.toHaveBeenCalled();
  });

  it('reports a missing target and an unknown flag', async () => {
    expect(await run('disable')).toMatchObject({ messageType: 'error' });
    expect(await run('enable')).toMatchObject({ messageType: 'error' });
    expect(await run('disable --nope')).toMatchObject({ messageType: 'error' });
  });

  it('reports an unknown hook', async () => {
    const result = await run('disable absent');
    expect(result).toMatchObject({ messageType: 'error' });
    expect((result as { content: string }).content).toContain(
      'No hook matches',
    );
  });

  it('keeps the successful write when the reload fails', async () => {
    reload.mockRejectedValue(new Error('reload blew up'));
    const key = keyOf('echo healthy');
    const result = await run(`disable ${key}`);
    const content = (result as { content: string }).content;
    expect(content).toContain(key);
    expect(content).toContain('reloading failed');
    expect(content).toContain('reload blew up');
    expect(disabledOf(fixture.readUser())).toEqual([key]);
  });

  it('retains the write and retries the hook reload after readback fails', async () => {
    vi.spyOn(settings, 'reloadScopesFromDiskAtomically').mockReturnValueOnce(
      false,
    );
    const key = keyOf('echo healthy');
    const result = await run(`disable ${key}`);
    const content = (result as { content: string }).content;
    expect(result).toMatchObject({ messageType: 'info' });
    expect(content).toContain('Hooks were saved, but reloading failed');
    expect(content).toContain('Added');
    expect(content).toContain(key);
    expect(content).not.toContain('Failed to update hooks');
    expect(content).not.toContain('Hook definitions reloaded.');
    expect(disabledOf(fixture.readUser())).toEqual([key]);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('rejects empty JSON targets without mutating a sole hook', async () => {
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [commandHook('echo only')]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const before = fixture.readUser();
    expect(await run('remove ""')).toMatchObject({ messageType: 'error' });
    expect(await run('disable ""')).toMatchObject({ messageType: 'error' });
    expect(await run('enable ""')).toMatchObject({ messageType: 'error' });
    expect(fixture.readUser()).toEqual(before);
    expect(reload).not.toHaveBeenCalled();
  });

  it('protects shared extension name aliases on /hooks enable and /hooks remove', async () => {
    const userHook = commandHook('echo user', { name: 'shared-audit' });
    const extHook = commandHook('echo ext', { name: 'shared-audit' });
    const userKey = computeHookKey(
      userHook as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [userHook]),
        disabled: [userKey, 'shared-audit'],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const ctx = context();
    ctx.services.config = {
      getHookSystem: () => ({
        getRegistry: () => ({
          getAllHooks: () => [
            {
              source: HooksConfigSource.Extensions,
              eventName: 'Stop',
              config: extHook,
            },
          ],
        }),
      }),
    } as unknown as Config;

    const enableReq = parseHooksManagementRequest(`enable ${userKey}`)!;
    const enabled = await runHooksManagementSubcommand(ctx, enableReq, reload);
    expect((enabled as { content: string }).content).toContain(
      'Still disabled by hooks.disabled',
    );
    expect(disabledOf(fixture.readUser())).toEqual(['shared-audit']);

    const removeReq = parseHooksManagementRequest(
      `remove ${userKey} --scope user`,
    )!;
    await runHooksManagementSubcommand(ctx, removeReq, reload);
    expect(disabledOf(fixture.readUser())).toEqual(['shared-audit']);
  });

  it('separates doctor banners from finding bullets, deduplicates --broken, and reports repeat/unmatched switches', async () => {
    const broken = commandHook('/Deps/dev/no-tool');
    fixture.writeUser({
      disableAllHooks: true,
      hooks: hookBlock('PreToolUse', [broken]),
    });
    fixture.writeWorkspace({
      hooks: hookBlock('PreToolUse', [broken]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: false,
    });
    const report = (await run('doctor')) as { content: string };
    expect(report.content).not.toContain('not run.- [broken]');
    expect(report.content).toContain(
      'Workspace is untrusted: its hooks are listed but do not run.\n\n- [broken]',
    );

    const brokenRes = (await run('disable --broken')) as { content: string };
    expect(brokenRes.content).toContain('Disabled 1 broken hook(s)');

    const repeat = (await run(`disable ${keyOf('/Deps/dev/no-tool')}`)) as {
      content: string;
    };
    expect(repeat.content).toContain('Already disabled');

    await run(`enable ${keyOf('/Deps/dev/no-tool')}`);
    reload.mockClear();
    reload.mockRejectedValueOnce(new Error('no active hook system'));
    const unmatched = (await run(`enable ${keyOf('/Deps/dev/no-tool')}`)) as {
      content: string;
    };
    expect(unmatched.content).toContain('No matching entry');
    expect(unmatched.content).toContain('disableAllHooks: true');
    expect(unmatched.content).not.toContain('Hooks were saved');
    expect(reload).not.toHaveBeenCalled();
  });

  it('surfaces a settings write failure', async () => {
    vi.spyOn(settings, 'setValue').mockImplementation(() => {
      throw new Error('disk full');
    });
    const result = await run(`disable ${keyOf('echo healthy')}`);
    expect(result).toMatchObject({ messageType: 'error' });
    expect((result as { content: string }).content).toContain('disk full');
    expect(reload).not.toHaveBeenCalled();
  });

  it('routes an unknown subcommand to usage instead of the dialog', async () => {
    const result = await hooksCommand.action!(context(), 'nonsense');
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toContain('Usage: /hooks');
  });

  it('keeps the bare interactive command opening the dialog', async () => {
    const result = await hooksCommand.action!(context(), '');
    expect(result).toEqual({ type: 'dialog', dialog: 'hooks' });
  });

  it('enable clears a workspace disable for a project hook', async () => {
    const command = commandHook('echo project');
    const key = computeHookKey(
      command as unknown as HookConfig,
      'Stop',
      undefined,
    );
    fixture.writeWorkspace({
      hooks: { ...hookBlock('Stop', [command]), disabled: [key] },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const result = await run(`enable ${JSON.stringify(key)}`);
    const content = (result as { content: string }).content;
    expect(content).toContain('Hook enabled in workspace settings.');
    expect(disabledOf(fixture.readWorkspace())).toBeUndefined();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('enable leaves a workspace entry under a workspace-write ban and reports it', async () => {
    const command = commandHook('echo project');
    const key = computeHookKey(
      command as unknown as HookConfig,
      'Stop',
      undefined,
    );
    fixture.writeWorkspace({
      hooks: { ...hookBlock('Stop', [command]), disabled: [key] },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const ctx = context();
    ctx.executionPolicy = {
      allowSessionReset: true,
      allowWorkspaceSettingsWrite: false,
      persistModelSelection: true,
      blockedBuiltinCommandNames: [],
    };
    const request = parseHooksManagementRequest(
      `enable ${JSON.stringify(key)}`,
    );
    const result = await runHooksManagementSubcommand(ctx, request!, reload);
    const content = (result as { content: string }).content;
    expect(content).toContain(
      'Still disabled by hooks.disabled in: workspace.',
    );
    expect(disabledOf(fixture.readWorkspace())).toEqual([key]);
    expect(reload).not.toHaveBeenCalled();
  });

  it('names the scope and quotes a pasteable key for an ambiguous target', async () => {
    const userHook = commandHook('echo user-dup', { name: 'dup' });
    const wsHook = commandHook('echo ws-dup', { name: 'dup' });
    const userKey = computeHookKey(
      userHook as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    const wsKey = computeHookKey(
      wsHook as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [userHook]) });
    fixture.writeWorkspace({ hooks: hookBlock('PreToolUse', [wsHook]) });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const before = fixture.readUser();
    const result = await run('disable dup');
    expect(result).toMatchObject({ messageType: 'error' });
    const content = (result as { content: string }).content;
    expect(content).toContain('matches more than one hook');
    expect(content).toContain(userKey);
    expect(content).toContain(wsKey);
    expect(content).toContain('(user)');
    expect(content).toContain('(workspace)');
    expect(fixture.readUser()).toEqual(before);
  });

  it('reports a surviving system copy after removing the user definition', async () => {
    const key = computeHookKey(
      commandHook('echo same') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    fixture.writeSystem({
      hooks: hookBlock('Stop', [commandHook('echo same')]),
    });
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo same')]) });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const result = await run(`remove ${JSON.stringify(key)} --scope user`);
    const content = (result as { content: string }).content;
    expect(content).toContain('Removed');
    expect(content).toContain('still defined in system settings');
    expect(
      collectManagedHooks(settings).hooks.filter(
        (hook) => hook.key === key && hook.scope === SettingScope.System,
      ),
    ).toHaveLength(1);
  });

  it('does not rewrite the disabled list when --broken finds nothing new', async () => {
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [commandHook('/Deps/dev/no-tool')]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const first = (await run('disable --broken')) as { content: string };
    expect(first.content).toContain('Disabled 1 broken hook(s)');
    const before = fixture.readUser();
    reload.mockClear();
    const second = (await run('disable --broken')) as { content: string };
    expect(second.content).toContain(
      'All 1 broken hook(s) are already disabled in user settings.',
    );
    expect(fixture.readUser()).toEqual(before);
    expect(reload).not.toHaveBeenCalled();
  });

  it('disable --broken writes the key when a same-key sibling is disabled only by name', async () => {
    const key = keyOf('/Deps/dev/no-tool');
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('/Deps/dev/no-tool', { name: 'a' }),
          commandHook('/Deps/dev/no-tool', { name: 'b' }),
        ]),
        disabled: ['a'],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const result = (await run('disable --broken')) as { content: string };
    expect(result.content).toContain('Disabled 1 broken hook(s)');
    expect(disabledOf(fixture.readUser())).toEqual(['a', key]);
  });

  it('enable reports a definition-level disable instead of claiming an enable', async () => {
    const off = { ...commandHook('echo off'), enabled: false };
    const key = computeHookKey(
      off as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({
      hooks: { ...hookBlock('PreToolUse', [off]), disabled: [key] },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const result = (await run(`enable ${JSON.stringify(key)}`)) as {
      content: string;
    };
    expect(result.content).toContain(
      'Changed hooks.disabled in user settings.',
    );
    expect(result.content).not.toContain('Hook enabled in');
    expect(result.content).toContain('"enabled": false');
    expect(disabledOf(fixture.readUser())).toBeUndefined();
  });

  it('keeps a name alias when no Config can enumerate the runtime hooks', async () => {
    const removed = commandHook('echo drop', { name: 'drop-name' });
    const key = computeHookKey(
      removed as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [removed]),
        disabled: [key, 'drop-name'],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const ctx = context();
    ctx.services.config = null;
    const request = parseHooksManagementRequest(
      `remove ${JSON.stringify(key)} --scope user`,
    )!;
    const result = await runHooksManagementSubcommand(ctx, request, reload);
    expect((result as { content: string }).content).toContain(
      'Kept the name entry',
    );
    expect(disabledOf(fixture.readUser())).toEqual(['drop-name']);
  });
});
