/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSettings } from '../../config/settings.js';
import type { LoadedSettings } from '../../config/settings.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../../test-utils/hook-settings-fixture.js';
import { computeHookKey } from '../../config/hook-management.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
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
  it('recognizes the three management subcommands', () => {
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

  it('doctor reports counts, findings and a disable command', async () => {
    const result = await run('doctor');
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    const content = (result as { content: string }).content;
    expect(content).toContain('2 configured, 1 broken, 0 warning');
    expect(content).toContain('[broken]');
    expect(content).toContain('/hooks disable v1:PreToolUse:*:');
    expect(reload).not.toHaveBeenCalled();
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

  it('enable removes the key and the name form', async () => {
    const key = keyOf('echo healthy');
    await run(`disable ${key}`);
    const result = await run('enable healthy');
    expect((result as { content: string }).content).toContain('Removed');
    expect(disabledOf(fixture.readUser())).toBeUndefined();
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
});
