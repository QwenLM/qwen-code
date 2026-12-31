/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../../test-utils/hook-settings-fixture.js';
import { computeHookKey } from '../../config/hook-management.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { handleRemove } from './remove.js';

const state = vi.hoisted(() => ({
  workspace: '',
  out: [] as string[],
  err: [] as string[],
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: () =>
      actual.loadSettings(state.workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      }),
  };
});

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: (line: string) => {
    state.out.push(line);
  },
  writeStderrLine: (line: string) => {
    state.err.push(line);
  },
}));

const keyOf = (command: string, event = 'Stop', matcher?: string) =>
  computeHookKey(commandHook(command) as unknown as HookConfig, event, matcher);

const hooksOf = (scope: Record<string, unknown>, event: string) =>
  (scope['hooks'] as Record<string, unknown>)[event] as Array<
    Record<string, unknown>
  >;

describe('qwen hooks remove', () => {
  let fixture: HookSettingsFixture;
  let exit: MockInstance<typeof process.exit>;

  beforeEach(() => {
    state.out = [];
    state.err = [];
    fixture = createHookSettingsFixture('hooks-remove-');
    state.workspace = fixture.workspace;
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo keep'),
        commandHook('echo drop'),
      ]),
      mcpServers: { keep: { command: 'secret-server' } },
    });
    exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as never);
  });

  afterEach(() => {
    exit.mockRestore();
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  it('deletes exactly one hook and keeps its sibling and other keys', () => {
    handleRemove({ target: keyOf('echo drop') });
    const raw = fixture.readUser();
    expect(hooksOf(raw, 'Stop')[0]!['hooks']).toEqual([
      commandHook('echo keep'),
    ]);
    expect(raw['mcpServers']).toEqual({
      keep: { command: 'secret-server' },
    });
    expect(state.out.join('\n')).toContain('Removed');
  });

  it('drops the definition and event key when the last hook goes', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo only')]),
        ...hookBlock('PreToolUse', [commandHook('echo other')]),
      },
    });
    handleRemove({ target: keyOf('echo only') });
    const rawHooks = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(rawHooks['Stop']).toBeUndefined();
    expect(rawHooks['PreToolUse']).toBeDefined();
  });

  it('finds a workspace hook without an explicit scope', () => {
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo ws')]),
    });
    handleRemove({ target: keyOf('echo ws') });
    expect(
      (
        fixture.readWorkspace()['hooks'] as Record<string, unknown> | undefined
      )?.['Stop'],
    ).toBeUndefined();
    expect(hooksOf(fixture.readUser(), 'Stop')[0]!['hooks']).toHaveLength(2);
    expect(state.out.join('\n')).toContain('workspace settings');
  });

  it('restricts the search to an explicit scope', () => {
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo ws')]),
    });
    expect(() =>
      handleRemove({ target: keyOf('echo ws'), scope: 'user' }),
    ).toThrow('exit:1');
    expect(
      (fixture.readWorkspace()['hooks'] as Record<string, unknown>)['Stop'],
    ).toBeDefined();
  });

  it('refuses a system hook with the administrator-owned explanation', () => {
    const key = keyOf('echo sys');
    fixture.writeSystem({
      hooks: hookBlock('Stop', [commandHook('echo sys')]),
    });
    const userBefore = fixture.readUser();
    expect(() => handleRemove({ target: key })).toThrow('exit:1');
    expect(state.err.join('\n')).toContain('administrator-owned');
    expect(state.err.join('\n')).not.toContain('no hook matches');
    expect(fixture.readUser()).toEqual(userBefore);
    expect(
      JSON.parse(readFileSync(join(fixture.root, 'system.json'), 'utf8')).hooks
        .Stop[0].hooks,
    ).toEqual([commandHook('echo sys')]);
  });

  it('removes the writable copy even when a system key is identical', () => {
    const key = keyOf('echo same');
    fixture.writeSystem({
      hooks: hookBlock('Stop', [commandHook('echo same')]),
    });
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo same')]) });
    handleRemove({ target: key });
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown> | undefined)?.[
        'Stop'
      ],
    ).toBeUndefined();
    expect(
      JSON.parse(readFileSync(join(fixture.root, 'system.json'), 'utf8')).hooks
        .Stop[0].hooks,
    ).toEqual([commandHook('echo same')]);
    expect(state.out.join('\n')).toContain('user settings');
  });

  it('points at --scope user when a system key also names a different writable user definition', () => {
    const key = keyOf('echo same');
    fixture.writeSystem({
      hooks: hookBlock('Stop', [commandHook('echo same', { timeout: 10 })]),
    });
    fixture.writeUser({
      hooks: hookBlock('Stop', [commandHook('echo same', { timeout: 20 })]),
    });
    const userBefore = fixture.readUser();
    expect(() => handleRemove({ target: key })).toThrow('exit:1');
    const err = state.err.join('\n');
    expect(err).toContain('--scope user');
    expect(err).not.toContain('administrator-owned');
    expect(fixture.readUser()).toEqual(userBefore);
  });

  it('removing a system hook by its unique name keeps the administrator-owned explanation', () => {
    fixture.writeSystem({
      hooks: hookBlock('Stop', [
        commandHook('echo same', { timeout: 10, name: 'sys-only' }),
      ]),
    });
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo same', { timeout: 20, name: 'user-only' }),
      ]),
    });
    expect(() => handleRemove({ target: 'sys-only' })).toThrow('exit:1');
    const err = state.err.join('\n');
    expect(err).toContain('administrator-owned');
    expect(err).not.toContain('--scope user');
  });

  it('prunes the key form and keeps a name alias runtime hooks may still use', () => {
    const key = keyOf('echo removed');
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [
          commandHook('echo removed', { name: 'removed' }),
        ]),
        disabled: [key, 'removed', 'keep-this'],
      },
    });
    handleRemove({ target: key });
    const raw = fixture.readUser();
    const hooks = raw['hooks'] as Record<string, unknown> | undefined;
    // An extension hook named 'removed' would run again if the standalone
    // command deleted the alias it cannot enumerate.
    expect(hooks?.['disabled']).toEqual(['removed', 'keep-this']);
    expect(state.out.join('\n')).toContain('Kept the name entry');
  });

  it('reports that an identical system copy keeps running', () => {
    const key = keyOf('echo same');
    fixture.writeSystem({
      hooks: hookBlock('Stop', [commandHook('echo same')]),
    });
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo same')]) });
    handleRemove({ target: key });
    const out = state.out.join('\n');
    expect(out).toContain('Removed');
    expect(out).toContain('still defined in system settings');
  });

  it('does not report a workspace name entry when removing a user hook', () => {
    const key = keyOf('echo user-named');
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo user-named', { name: 'shared-guard' }),
      ]),
    });
    fixture.writeWorkspace({ hooks: { disabled: ['shared-guard'] } });
    handleRemove({ target: key });
    expect(state.out.join('\n')).not.toContain('Kept the name entry');
    expect(
      (fixture.readWorkspace()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['shared-guard']);
  });

  it('reports a post-write readback failure after the definition was saved', () => {
    const key = keyOf('echo drop');
    const proto = Object.getPrototypeOf(loadSettings()) as {
      reloadScopesFromDiskAtomically: (scopes: unknown[]) => boolean;
    };
    const readback = vi
      .spyOn(proto, 'reloadScopesFromDiskAtomically')
      .mockReturnValueOnce(false);
    try {
      expect(() => handleRemove({ target: key })).toThrow('exit:1');
      const err = state.err.join('\n');
      expect(err).toContain('but follow-up cleanup or reload failed');
      expect(err).toContain('could not be reloaded');
      expect(hooksOf(fixture.readUser(), 'Stop')[0]!['hooks']).toHaveLength(1);
    } finally {
      readback.mockRestore();
    }
  });

  it('refuses a full key shared by differently named definitions', () => {
    const key = keyOf('echo same');
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo same', { name: 'first' }),
        commandHook('echo same', { name: 'second' }),
      ]),
    });
    const before = fixture.readUser();
    expect(() => handleRemove({ target: key })).toThrow('exit:1');
    expect(state.err.join('\n')).toContain('multiple hook definitions');
    expect(fixture.readUser()).toEqual(before);
    handleRemove({ target: 'second' });
    expect(hooksOf(fixture.readUser(), 'Stop')[0]!['hooks']).toEqual([
      commandHook('echo same', { name: 'first' }),
    ]);
  });

  it('requires a scope for distinct same-key definitions in different scopes', () => {
    const key = keyOf('echo same');
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo same', { name: 'user-copy' }),
      ]),
    });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [
        commandHook('echo same', { name: 'workspace-copy' }),
      ]),
    });
    const userBefore = readFileSync(fixture.userPath, 'utf8');
    const workspaceBefore = readFileSync(fixture.workspacePath, 'utf8');
    expect(() => handleRemove({ target: key })).toThrow('exit:1');
    expect(state.err.join('\n')).toContain('across scopes');
    expect(readFileSync(fixture.userPath, 'utf8')).toBe(userBefore);
    expect(readFileSync(fixture.workspacePath, 'utf8')).toBe(workspaceBefore);
    handleRemove({ target: key, scope: 'workspace' });
    expect(fixture.readWorkspace()['hooks']).toBeUndefined();
    expect(readFileSync(fixture.userPath, 'utf8')).toBe(userBefore);
    handleRemove({ target: 'user-copy', scope: 'user' });
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown> | undefined)?.[
        'Stop'
      ],
    ).toBeUndefined();
  });

  it('refuses a full key when same-group definitions differ only by timeout', () => {
    const key = keyOf('echo shared');
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo shared', { timeout: 5 }),
        commandHook('echo shared', { timeout: 50 }),
      ]),
    });
    const before = readFileSync(fixture.userPath, 'utf8');
    expect(() => handleRemove({ target: key })).toThrow('exit:1');
    expect(state.err.join('\n')).toContain('multiple hook definitions');
    expect(readFileSync(fixture.userPath, 'utf8')).toBe(before);
  });

  it('does not equate same-runtime-id definitions with different timeouts', () => {
    const key = keyOf('echo shared');
    fixture.writeUser({
      hooks: hookBlock('Stop', [commandHook('echo shared', { timeout: 5000 })]),
    });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo shared', { timeout: 50 })]),
    });
    const userBefore = readFileSync(fixture.userPath, 'utf8');
    const workspaceBefore = readFileSync(fixture.workspacePath, 'utf8');
    expect(() => handleRemove({ target: key })).toThrow('exit:1');
    expect(state.err.join('\n')).toContain('across scopes');
    expect(readFileSync(fixture.userPath, 'utf8')).toBe(userBefore);
    expect(readFileSync(fixture.workspacePath, 'utf8')).toBe(workspaceBefore);
    handleRemove({ target: key, scope: 'user' });
    expect(readFileSync(fixture.workspacePath, 'utf8')).toBe(workspaceBefore);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown> | undefined)?.[
        'Stop'
      ],
    ).toBeUndefined();
  });

  it('allows an exact key for byte-identical definitions across scopes', () => {
    const key = keyOf('echo same');
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo same')]) });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo same')]),
    });
    handleRemove({ target: key });
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown> | undefined)?.[
        'Stop'
      ],
    ).toBeUndefined();
    expect(hooksOf(fixture.readWorkspace(), 'Stop')[0]!['hooks']).toEqual([
      commandHook('echo same'),
    ]);
  });

  it('refuses an ambiguous or unknown target without writing', () => {
    const before = fixture.readUser();
    expect(() => handleRemove({ target: 'v1:Stop:*:' })).toThrow('exit:1');
    expect(() => handleRemove({ target: 'absent' })).toThrow('exit:1');
    expect(() => handleRemove({})).toThrow('exit:1');
    expect(fixture.readUser()).toEqual(before);
  });
});
