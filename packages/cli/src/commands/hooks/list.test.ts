/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../../test-utils/hook-settings-fixture.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { handleList } from './list.js';
import { computeHookKey } from '../../config/hook-management.js';
import { commandArgument } from './common.js';

const state = vi.hoisted(() => ({
  workspace: '',
  out: [] as string[],
  err: [] as string[],
  workspaceTrusted: true,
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
        workspaceTrusted: state.workspaceTrusted,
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

const expectedKey = (command: string, event: string): string | null =>
  commandArgument(
    computeHookKey(commandHook(command) as unknown as HookConfig, event),
  );

describe('qwen hooks list', () => {
  let fixture: HookSettingsFixture;

  beforeEach(() => {
    state.out = [];
    state.err = [];
    state.workspaceTrusted = true;
    fixture = createHookSettingsFixture('hooks-list-');
    state.workspace = fixture.workspace;
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('/Users/dev/.local/bin/notify'),
          commandHook('echo ok', { timeout: 60000 }),
        ]),
        disabled: [
          computeHookKey(
            commandHook('echo ok') as unknown as HookConfig,
            'PreToolUse',
          ),
        ],
      },
    });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo ws')]),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  it('prints one key line and one attribute line per hook', () => {
    handleList({});
    const expectedKeys = [
      expectedKey('/Users/dev/.local/bin/notify', 'PreToolUse'),
      expectedKey('echo ok', 'PreToolUse'),
      expectedKey('echo ws', 'Stop'),
    ];
    const keyLines = state.out.filter((line) =>
      expectedKeys.some((expected) => expected === line),
    );
    expect(keyLines).toHaveLength(3);
    expect(state.out).toContain(expectedKeys[0]);
    expect(state.out).toContain(expectedKeys[2]);
    expect(state.out.join('\n')).toContain('user · PreToolUse');
    expect(state.out.join('\n')).toContain('workspace · Stop');
    expect(state.out.join('\n')).toContain('3 hook(s)');
  });

  it('marks health and the persisted disabled state', () => {
    handleList({});
    const text = state.out.join('\n');
    expect(text).toContain('[broken]');
    expect(text).toContain('[warning] legacy_ms_timeout');
    expect(text).toContain('enabled');
    expect(text).toContain('disabled (hooks.disabled in user)');
    state.out = [];
    handleList({ json: true });
    const row = state.out
      .map((line) => JSON.parse(line))
      .find((value) => value.displayText === 'echo ok');
    expect(row).toMatchObject({
      enabled: false,
      disabledReason: 'hooks.disabled',
    });
  });

  it('shows each disabling scope once without changing the definition scope', () => {
    const hook = commandHook('echo ws', { name: 'notify' });
    const key = computeHookKey(hook as unknown as HookConfig, 'Stop');
    fixture.writeSystem({ hooks: { disabled: [key] } });
    fixture.writeSystemDefaults({ hooks: { disabled: ['notify'] } });
    fixture.writeUser({ hooks: { disabled: ['notify', key] } });
    fixture.writeWorkspace({
      hooks: { ...hookBlock('Stop', [hook]), disabled: ['notify'] },
    });

    handleList({});

    expect(state.out.join('\n')).toContain(
      'workspace · Stop · * · disabled (hooks.disabled in system, systemDefaults, user, workspace)',
    );
  });

  it('keeps a workspace disable local to the project hook with that name', () => {
    fixture.writeUser({
      hooks: hookBlock('Stop', [commandHook('echo user', { name: 'notify' })]),
    });
    fixture.writeWorkspace({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo ws', { name: 'notify' })]),
        disabled: ['notify'],
      },
    });

    handleList({});

    const text = state.out.join('\n');
    expect(text).toContain('user · Stop · * · enabled (settings)');
    expect(text).toContain(
      'workspace · Stop · * · disabled (hooks.disabled in workspace)',
    );
  });

  it.each([
    {
      disableAllHooks: true,
      trusted: true,
      expected: 'disabled (disableAllHooks)',
    },
    {
      disableAllHooks: false,
      trusted: false,
      expected: 'withheld (untrusted workspace)',
    },
  ])(
    'prioritizes $expected over hooks.disabled',
    ({ disableAllHooks, trusted, expected }) => {
      state.workspaceTrusted = trusted;
      fixture.writeUser({ disableAllHooks, hooks: { disabled: ['notify'] } });
      fixture.writeWorkspace({
        hooks: hookBlock('Stop', [commandHook('echo ws', { name: 'notify' })]),
      });

      handleList({});

      const text = state.out.join('\n');
      expect(text).toContain(`workspace · Stop · * · ${expected}`);
      expect(text).not.toContain('hooks.disabled in');
    },
  );

  it('--broken keeps only hooks with findings', () => {
    handleList({ broken: true });
    const expectedKeys = [
      expectedKey('/Users/dev/.local/bin/notify', 'PreToolUse'),
      expectedKey('echo ok', 'PreToolUse'),
    ];
    const keyLines = state.out.filter((line) =>
      expectedKeys.some((expected) => expected === line),
    );
    expect(keyLines).toHaveLength(2);
    expect(state.out.join('\n')).not.toContain('echo ws');
    expect(state.out.join('\n')).toContain('2 hook(s) with findings');
  });

  it('--json emits one parseable object per hook', () => {
    handleList({ json: true });
    const rows = state.out.map((line) => JSON.parse(line));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      scope: 'user',
      eventName: 'PreToolUse',
      matcher: '*',
      enabled: true,
      disabledReason: null,
    });
    expect(rows[0].hookKey).toMatch(/^v1:PreToolUse:\*:[0-9a-f]{16}$/);
    expect(rows.map((row) => row.health.status).sort()).toEqual([
      'broken',
      'ok',
      'warning',
    ]);
  });

  it('does not report an untrusted workspace hook as runnable', () => {
    state.workspaceTrusted = false;
    handleList({ json: true });
    const rows = state.out.map((line) => JSON.parse(line));
    const row = rows.find((entry) => entry.scope === 'workspace');
    expect(row).toMatchObject({
      enabled: false,
      disabledReason: 'untrusted-workspace',
      trusted: false,
    });

    state.out = [];
    handleList({});
    expect(state.out.join('\n')).toContain('withheld (untrusted workspace)');
  });

  it('--json --broken filters the same rows', () => {
    handleList({ json: true, broken: true });
    expect(state.out.map((line) => JSON.parse(line))).toHaveLength(2);
  });

  it('normalizes a non-string optional name without losing the hook', () => {
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook('echo valid', { name: 'valid' }),
        { type: 'http', url: 'https://example.invalid', name: {} },
      ]),
    });
    fixture.writeWorkspace({});
    const before = fixture.readUser();
    expect(() => handleList({})).not.toThrow();
    expect(state.out.join('\n')).toContain('2 hook(s)');
    state.out = [];
    handleList({ json: true });
    expect(state.out.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ name: 'valid', displayText: 'echo valid' }),
      expect.objectContaining({
        name: null,
        displayText: 'https://example.invalid',
        health: expect.objectContaining({ status: 'warning' }),
      }),
    ]);
    expect(fixture.readUser()).toEqual(before);
  });

  it('reports disableAllHooks and keeps every row disabled', () => {
    fixture.writeUser({
      disableAllHooks: true,
      hooks: hookBlock('PreToolUse', [commandHook('echo ok')]),
    });
    handleList({});
    expect(state.out.join('\n')).toContain('disabled (disableAllHooks)');
    expect(state.out.join('\n')).toContain(
      'All hooks are disabled by disableAllHooks.',
    );
  });

  it('labels a system-scope hook as system, not user', () => {
    fixture.writeSystem({
      hooks: hookBlock('Stop', [commandHook('echo sys')]),
    });
    handleList({});
    const text = state.out.join('\n');
    expect(text).toContain('system · Stop');
    expect(text).not.toContain('user · Stop');
  });

  it('sanitizes control characters in a hook key', () => {
    fixture.writeUser({
      hooks: hookBlock(
        'PreToolUse',
        [commandHook('/Users/dev/no-tool')],
        'Bash\x1b[31m\nInjected',
      ),
    });
    handleList({});
    for (const line of state.out) {
      expect(line).not.toContain('\x1b');
    }
    state.out = [];
    handleList({ json: true });
    const row = state.out
      .map((line) => JSON.parse(line))
      .find((value) => value.eventName === 'PreToolUse')!;
    expect(row.hookKey).toContain('\x1b[31m\nInjected');
  });

  it('reports an empty configuration', () => {
    fixture.writeUser({});
    fixture.writeWorkspace({});
    handleList({});
    expect(state.out).toEqual(['No hooks configured in settings.']);
  });

  it('reports no findings for --broken on a healthy configuration', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo ok')]) });
    fixture.writeWorkspace({});
    handleList({ broken: true });
    expect(state.out).toEqual(['No broken or warning hooks found.']);
  });

  it('does not crash on truthy non-string matchers and keeps JSON matcher a string', () => {
    fixture.writeUser({
      hooks: {
        PreToolUse: [
          { matcher: ['Bash'], hooks: [commandHook('echo a')] },
          { matcher: [], hooks: [commandHook('echo b')] },
          { matcher: 123, hooks: [commandHook('echo c')] },
        ],
      },
    });
    expect(() => handleList({})).not.toThrow();
    expect(state.out.join('\n')).toContain('4 hook(s)');
    state.out = [];
    handleList({ json: true });
    const rows = state.out.map(
      (line) => JSON.parse(line) as { matcher: unknown; displayText: string },
    );
    expect(rows.map((row) => row.matcher)).toEqual(['Bash', '*', '123', '*']);
    expect(rows.map((row) => row.displayText)).toEqual([
      'echo a',
      'echo b',
      'echo c',
      'echo ws',
    ]);
  });

  it('still prints the untrusted footnote for an empty --broken result', () => {
    state.workspaceTrusted = false;
    fixture.writeUser({});
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo ok')]),
    });
    handleList({ broken: true });
    const output = state.out.join('\n');
    expect(output).toContain('No broken or warning hooks found.');
    expect(output).toContain(
      'Workspace is untrusted: its hooks are listed but do not run.',
    );
  });
});
