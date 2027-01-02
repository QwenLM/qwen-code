/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSettingsDiagnostics,
  getSettingsWarnings,
  loadSettings,
} from './settings.js';

function command(timeout: unknown) {
  return { type: 'command', command: 'private-command', timeout };
}

function write(file: string, hooks: unknown[], extra: object = {}) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      $version: 4,
      hooks: { PreToolUse: [{ hooks }] },
      ...extra,
    }),
  );
}

describe('command hook timeout warnings', () => {
  let root: string;
  let workspace: string;
  let user: string;
  let system: string;
  let defaults: string;

  beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), 'hook-timeouts-'));
    workspace = join(root, 'project');
    fs.mkdirSync(workspace);
    user = join(root, 'home', 'settings.json');
    system = join(root, 'system.json');
    defaults = join(root, 'defaults.json');
    write(user, []);
    vi.stubEnv('QWEN_HOME', dirname(user));
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', system);
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', defaults);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function load(workspaceTrusted = true) {
    return loadSettings(workspace, {
      workspaceTrusted,
      skipLoadEnvironment: true,
    });
  }

  it('identifies a workspace hook by position without echoing untrusted text', () => {
    const file = join(workspace, '.qwen', 'settings.json');
    const name = '\x1b[31mprivate-name\x1b[0m\u202e\u200b\ufeff';
    write(file, [], {
      disableAllHooks: true,
      hooks: {
        PreToolUse: [
          { hooks: [command(10)] },
          {
            matcher: 'private-matcher',
            hooks: [command(20), { ...command(1500), name }],
          },
        ],
      },
    });
    const settings = load();
    const warnings = getSettingsWarnings(settings);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(file);
    expect(warnings[0]).toContain('hooks.PreToolUse[1].hooks[1].timeout');
    expect(warnings[0]).toContain('would be read as 1500 ms');
    expect(warnings[0]).toContain('1.5 seconds');
    expect(warnings[0]).not.toMatch(/private-|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });

  it('checks both managed scopes even when the workspace is untrusted', () => {
    write(system, [command(1000)], { hideWindowTitle: true });
    write(defaults, [command('60000')], { hideWindowTitle: true });
    const warnings = getSettingsWarnings(load(false));
    expect(warnings).toHaveLength(2);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(system),
        expect.stringContaining(defaults),
      ]),
    );
    expect(warnings.join('\n')).toContain('60000 ms');
    expect(warnings.join('\n')).not.toContain('hideWindowTitle');
  });

  it('limits detailed warnings per file even in an untrusted workspace', () => {
    const file = join(workspace, '.qwen', 'settings.json');
    const hooks = Array.from({ length: 10 }, () => command(1500));
    write(user, [command(3000)]);
    write(file, [...hooks, command(999)]);
    const exact = getSettingsWarnings(load(false));
    expect(exact).toHaveLength(11);
    expect(exact.join('\n')).not.toContain('Showing only');

    write(file, [...hooks, command(999), ...hooks]);
    const warnings = getSettingsWarnings(load(false));
    expect(warnings).toHaveLength(12);
    expect(warnings).toContainEqual(expect.stringContaining('3000 ms'));
    expect(warnings).toContainEqual(
      expect.stringContaining('hooks.PreToolUse[0].hooks[9].timeout'),
    );
    expect(warnings).toContain(
      `Warning: Showing only the first 10 legacy command hook timeouts in ${file}.`,
    );
  });

  it('lists migrations first alongside key and timeout warnings', () => {
    write(user, [command(1500)], { hideWindowTitle: true });
    const settings = load();
    settings.migrationWarnings.push('migrated settings');

    expect(getSettingsWarnings(settings)).toEqual([
      'Warning: migrated settings',
      expect.stringContaining('hideWindowTitle'),
      expect.stringContaining('1500 ms'),
    ]);
  });

  it('keeps migration identifiers scoped and independent of private values', () => {
    function migration(file: string, value: string) {
      write(user, []);
      write(system, []);
      write(file, [], { $version: 3, general: { gitCoAuthor: value } });
      const entries = [...getSettingsDiagnostics(load())];
      expect(entries).toHaveLength(1);
      const [warning, id] = entries[0]!;
      expect(warning).toContain(value);
      expect(id).not.toContain(value);
      return id;
    }

    const userId = migration(user, 'bad-user-value');
    expect(migration(user, 'other-user-value')).toBe(userId);
    expect(migration(system, 'bad-user-value')).not.toBe(userId);
  });

  it('uses the resolved timeout without changing the saved placeholder', () => {
    vi.stubEnv('HOOK_TIMEOUT', '1500');
    write(user, [command('${HOOK_TIMEOUT}')]);
    const settings = load();
    const warnings = getSettingsWarnings(settings);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('1500 ms');
    expect(warnings[0]).toContain('1.5 seconds');
    expect(fs.readFileSync(user, 'utf8')).toContain('${HOOK_TIMEOUT}');
  });

  it('skips invalid exec arguments and blank executables but keeps shell commands', () => {
    write(user, [
      { ...command(10000), args: 'oops' },
      { ...command(10000), args: ['ok', 1] },
      { ...command(10000), command: ' ', args: [] },
      { ...command(10000), command: '' },
      { ...command(10000), command: ' ' },
      { ...command(10000), args: [] },
    ]);
    const warnings = getSettingsWarnings(load());
    expect(warnings).toEqual([
      expect.stringContaining('hooks.PreToolUse[0].hooks[4].timeout'),
      expect.stringContaining('hooks.PreToolUse[0].hooks[5].timeout'),
    ]);
  });

  it('only suggests seconds when the command timeout can be rewritten', () => {
    write(user, [
      command(999),
      command(1000),
      command(999999),
      command(1000000),
      command(1800000),
      command('30s'),
      {
        type: 'http',
        url: 'https://example.invalid',
        name: 'named',
        timeout: 10000,
      },
      {
        type: 'http',
        url: 'https://example.invalid',
        name: 'other',
        command: 'ignored',
        timeout: 10000,
      },
      { type: 'prompt', prompt: 'unused', timeout: 10000 },
    ]);
    const warnings = getSettingsWarnings(load());
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('hooks.PreToolUse[0].hooks[1].timeout');
    expect(warnings[0]).toContain('1000 ms');
    expect(warnings[0]).toContain('1 second ');
    expect(warnings[1]).toContain('hooks.PreToolUse[0].hooks[2].timeout');
    expect(warnings[1]).toContain('999.999 seconds');
  });

  it('ignores malformed groups and strips controls from the source path', () => {
    write(user, [], {
      hooks: {
        PreToolUse: [null, { hooks: {} }, { hooks: [null, command(5000)] }],
        Stop: 'invalid',
        'unknown\u202e': [{ hooks: [command(1000)] }],
      },
    });
    const settings = load();
    settings.user.path = '\x1b[32muser\u202e\u2028\u2029\n.json';
    const warnings = getSettingsWarnings(settings);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('user.json');
    expect(warnings[0]).toContain('hooks.PreToolUse[2].hooks[1].timeout');
    expect(warnings[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });
});
