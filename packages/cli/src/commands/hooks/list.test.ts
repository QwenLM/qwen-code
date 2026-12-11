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
import { handleList } from './list.js';

const state = vi.hoisted(() => ({
  workspace: '',
  out: [] as string[],
  err: [] as string[],
}));

vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return {
    ...actual,
    loadSettings: () =>
      actual.loadSettings(state.workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      }),
  };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: (line: string) => {
    state.out.push(line);
  },
  writeStderrLine: (line: string) => {
    state.err.push(line);
  },
}));

describe('qwen hooks list', () => {
  let fixture: HookSettingsFixture;

  beforeEach(() => {
    state.out = [];
    state.err = [];
    fixture = createHookSettingsFixture('hooks-list-');
    state.workspace = fixture.workspace;
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook('/Users/dev/.local/bin/notify'),
        commandHook('echo ok', { timeout: 60000 }),
      ]),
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
    const keyLines = state.out.filter((line) => line.startsWith('v1:'));
    expect(keyLines).toHaveLength(3);
    expect(keyLines.some((line) => line.startsWith('v1:PreToolUse:*:'))).toBe(
      true,
    );
    expect(keyLines.some((line) => line.startsWith('v1:Stop:*:'))).toBe(true);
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
  });

  it('--broken keeps only hooks with findings', () => {
    handleList({ broken: true });
    const keyLines = state.out.filter((line) => line.startsWith('v1:'));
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

  it('--json --broken filters the same rows', () => {
    handleList({ json: true, broken: true });
    expect(state.out.map((line) => JSON.parse(line))).toHaveLength(2);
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
});
