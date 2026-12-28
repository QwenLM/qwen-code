/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  HOOK_PUBLIC_PROJECTION,
  type ServeWorkspaceHooksStatus,
} from '@qwen-code/acp-bridge/status';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { computeHookKey } from './hooks-management-contract.js';
import {
  enrichWorkspaceHooksStatus,
  sanitizeChildHooksStatus,
} from './workspace-hooks-status.js';

const mockedHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mockedHome.dir || actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

let home: string;
let workspace: string;
let prevHome: string | undefined;

const command = { type: 'command', command: 'echo hi', name: 'hi' };
const brokenCommand = {
  type: 'command',
  command: '/nonexistent/hook-bin',
  commandText: '/nonexistent/hook-bin',
};
const key = computeHookKey('PreToolUse', 'Bash', command);
const brokenKey = computeHookKey('PreToolUse', 'Bash', brokenCommand);

function baseStatus(): ServeWorkspaceHooksStatus {
  return {
    v: 1,
    workspaceCwd: workspace,
    initialized: true,
    disabled: false,
    hooks: [
      {
        kind: 'hook',
        eventName: 'PreToolUse',
        matcher: 'Bash',
        source: 'project',
        enabled: true,
        config: command,
        hookKey: key,
        publicProjection: HOOK_PUBLIC_PROJECTION,
      },
      {
        kind: 'hook',
        eventName: 'PreToolUse',
        matcher: 'Bash',
        source: 'project',
        enabled: true,
        config: brokenCommand,
        hookKey: brokenKey,
        publicProjection: HOOK_PUBLIC_PROJECTION,
      },
    ],
    events: {},
  };
}

function load() {
  return loadSettings(workspace, {
    skipLoadEnvironment: true,
    workspaceTrusted: true,
  });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-enrich-home-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-enrich-ws-'));
  prevHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = home;
  mockedHome.dir = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = prevHome;
  mockedHome.dir = '';
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('enrichWorkspaceHooksStatus', () => {
  it('attaches hookKey and health, and counts broken entries', () => {
    const enriched = enrichWorkspaceHooksStatus(baseStatus(), load());
    expect(enriched.hooks[0].hookKey).toBe(key);
    expect(enriched.hooks[0].health).toEqual({ status: 'ok' });
    expect(enriched.hooks[1].hookKey).toBe(brokenKey);
    expect(enriched.hooks[1].health?.status).toBe('broken');
    expect(enriched.brokenCount).toBe(1);
    expect(enriched.allHooksDisabled).toBe(false);
    expect(enriched.disabledHookKeys).toBeUndefined();
  });

  it.each([{}, { commandText: 'node task.js' }])(
    'keeps legacy rows %j read-only beside a literal shell sibling',
    (display) => {
      const status = baseStatus();
      const shell = { type: 'command' as const, command: 'node' };
      status.hooks[0].config = { ...shell, ...display };
      delete status.hooks[0].hookKey;
      delete status.hooks[0].publicProjection;
      status.hooks.push({
        ...status.hooks[0],
        publicProjection: HOOK_PUBLIC_PROJECTION,
        config: shell,
        hookKey: computeHookKey('PreToolUse', 'Bash', shell),
      });
      const result = enrichWorkspaceHooksStatus(status, load());
      expect(result.hooks[0].hookKey).toBeUndefined();
      expect(result.hooks[2].hookKey).toBe(
        computeHookKey('PreToolUse', 'Bash', shell),
      );
      expect(result.hooks[2].ambiguous).toBeUndefined();
    },
  );

  it.each(['command', 'script'])(
    'checks literal dollars in the matched %s without exposing display metadata',
    (kind) => {
      const missing = path.join(workspace, '$$HOME', 'missing.js');
      const config = {
        type: 'command' as const,
        command: kind === 'command' ? missing : process.execPath,
        args: kind === 'command' ? [] : [missing],
      };
      fs.writeFileSync(
        path.join(home, 'settings.json'),
        JSON.stringify({
          hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [config] }] },
        }),
      );
      const status = baseStatus();
      const wire = {
        type: 'command' as const,
        command: config.command,
        commandText: config.command,
      };
      status.hooks = [
        {
          ...status.hooks[0],
          source: 'user',
          hookKey: computeHookKey('PreToolUse', 'Bash', config),
          config: wire,
        },
      ];
      const result = enrichWorkspaceHooksStatus(status, load());
      expect(result.brokenCount).toBe(1);
      expect(result.hooks[0].health).toEqual({
        status: 'broken',
        code: kind === 'command' ? 'missing_executable' : 'missing_script',
      });
      expect(result.hooks[0].config).toEqual(wire);
    },
  );

  it.each(['system', 'systemDefaults', 'extensions'] as const)(
    'checks literal executable and script paths in %s without exposing resolved values',
    (scope) => {
      const settings = load();
      const raw = './$$HOME/missing.js';
      const configs = [
        { type: 'command' as const, command: raw, args: [] },
        { type: 'command' as const, command: process.execPath, args: [raw] },
      ];
      if (scope !== 'extensions') {
        const hooks = configs.map(({ command, args }) => ({
          type: 'command' as const,
          command: command.replace('$$', '$'),
          args: args.map((arg) => arg.replace('$$', '$')),
          commandForDisplay: command,
          argsForDisplay: args,
        }));
        Object.assign(settings[scope].settings, {
          hooks: { PreToolUse: [{ matcher: 'Bash', hooks }] },
        });
      }
      const status = baseStatus();
      status.hooks = configs.map((config, index) => ({
        ...status.hooks[index],
        source: scope === 'extensions' ? 'extensions' : 'system',
        hookKey: computeHookKey('PreToolUse', 'Bash', config),
        config: {
          type: 'command',
          command: config.command,
          ...(scope === 'extensions' && {
            dollarEscapesResolved: true as const,
          }),
          commandText: [config.command, ...config.args]
            .map((word) => (/\s/.test(word) ? JSON.stringify(word) : word))
            .join(' '),
        },
        health: { status: 'ok' },
      }));
      const result = enrichWorkspaceHooksStatus(
        sanitizeChildHooksStatus(status),
        settings,
      );
      expect(result.hooks.map((row) => row.health)).toEqual([
        { status: 'broken', code: 'missing_executable' },
        { status: 'broken', code: 'missing_script' },
      ]);
      expect(result.hooks.map((row) => row.config)).toEqual(
        status.hooks.map((row) => row.config),
      );
    },
  );

  it.each(['executable', 'script'])(
    'keeps literal $$ in an extension %s when the loader did not resolve escapes',
    (kind) => {
      const raw = './a$$b.sh';
      fs.writeFileSync(path.join(workspace, raw), '', { mode: 0o700 });
      const command = kind === 'script' ? process.execPath : raw;
      const args = kind === 'script' ? [raw] : [];
      const status = baseStatus();
      status.hooks = [
        {
          ...status.hooks[0],
          source: 'extensions',
          hookKey: computeHookKey('PreToolUse', 'Bash', {
            type: 'command',
            command,
            args,
          }),
          config: {
            type: 'command',
            command,
            commandText: [command, ...args]
              .map((word) => (/\s/.test(word) ? JSON.stringify(word) : word))
              .join(' '),
          },
          health: { status: 'ok' },
        },
      ];
      const result = enrichWorkspaceHooksStatus(
        sanitizeChildHooksStatus(status),
        load(),
      );
      expect(result.hooks[0].health).toEqual({ status: 'ok' });
      expect(result.brokenCount).toBe(0);
    },
  );

  it('does not infer an extension script from an unmatched display string', () => {
    const status = baseStatus();
    status.hooks = [
      {
        ...status.hooks[0],
        source: 'extensions',
        config: {
          type: 'command',
          command: process.execPath,
          commandText: process.execPath + ' ./$$HOME/missing.js',
        },
      },
    ];
    expect(
      enrichWorkspaceHooksStatus(sanitizeChildHooksStatus(status), load())
        .brokenCount,
    ).toBe(0);
  });

  it('checks exec scripts from the matched settings row without exposing resolved arguments', () => {
    const status = baseStatus();
    const config = {
      type: 'command' as const,
      command: 'node',
      args: ['secret-script.js'],
    };
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [config] }] },
      }),
    );
    status.hooks[0] = {
      ...status.hooks[0],
      source: 'user',
      hookKey: computeHookKey('PreToolUse', 'Bash', config),
      config: {
        type: 'command',
        command: 'node',
        commandText: 'node ${SCRIPT}',
      },
    };
    const result = enrichWorkspaceHooksStatus(status, load());
    expect(result.hooks[0].health?.code).toBe('missing_script');
    expect(JSON.stringify(result)).not.toContain('secret-script.js');
    fs.writeFileSync(path.join(workspace, 'secret-script.js'), '');
    expect(
      enrichWorkspaceHooksStatus(status, load()).hooks[0].health?.status,
    ).toBe('ok');
  });

  it('prefers the child-supplied hookKey over a wire-only computation', () => {
    // The wire redacts exec-form args, so a wire-only key would miss them;
    // the child computes the key from its registry config instead.
    const childKey = computeHookKey('PreToolUse', 'Bash', {
      type: 'command',
      command: '/bin/echo',
      args: ['resolved-secret'],
    });
    const status = baseStatus();
    status.hooks[0] = {
      ...status.hooks[0],
      hookKey: childKey,
      config: {
        type: 'command',
        command: '/bin/echo',
        commandText: '/bin/echo ${TOKEN}',
      },
    };
    const enriched = enrichWorkspaceHooksStatus(status, load());
    expect(enriched.hooks[0].hookKey).toBe(childKey);
    expect(enriched.hooks[0].hookKey).not.toBe(
      computeHookKey('PreToolUse', 'Bash', status.hooks[0].config),
    );
  });

  it('overlays persisted disable state onto enabled entries', () => {
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: { disabled: [key] } }),
    );
    const enriched = enrichWorkspaceHooksStatus(baseStatus(), load());
    expect(enriched.disabledHookKeys).toBeUndefined();
    expect(enriched.hooks[0].enabled).toBe(false);
    expect(enriched.hooks[0].disabledReason).toBe('disabled_by_key');
    expect(enriched.hooks[1].enabled).toBe(true);
  });

  it('unions disabled keys across user and workspace scopes, deduplicated', () => {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ hooks: { disabled: ['u1', 'shared'] } }),
    );
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: { disabled: ['shared', 'w1'] } }),
    );
    const enriched = enrichWorkspaceHooksStatus(baseStatus(), load());
    expect(enriched.disabledHookKeys).toBeUndefined();
  });

  it('reports the effective disableAllHooks and its supplying scope', () => {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ disableAllHooks: true }),
    );
    expect(enrichWorkspaceHooksStatus(baseStatus(), load())).toMatchObject({
      allHooksDisabled: true,
      allHooksDisabledScope: 'user',
    });
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ disableAllHooks: false }),
    );
    expect(enrichWorkspaceHooksStatus(baseStatus(), load())).toMatchObject({
      allHooksDisabled: false,
      allHooksDisabledScope: 'workspace',
    });
  });

  it.each([true, false])(
    'honors system=%s over workspace and user',
    (value) => {
      const settings = load();
      settings.system.settings.disableAllHooks = value;
      settings.workspace.settings.disableAllHooks = !value;
      settings.user.settings.disableAllHooks = !value;
      const status = baseStatus();
      status.disabled = !value;
      expect(enrichWorkspaceHooksStatus(status, settings)).toMatchObject({
        disabled: !value,
        allHooksDisabled: value,
        allHooksDisabledScope: 'system',
      });
    },
  );

  it.each([true, false])(
    'distinguishes an overridable system default (%s) and lets user and workspace win over it',
    (defaultVal) => {
      const onlyDefault = load();
      onlyDefault.systemDefaults.settings.disableAllHooks = defaultVal;
      expect(
        enrichWorkspaceHooksStatus(baseStatus(), onlyDefault),
      ).toMatchObject({
        allHooksDisabled: defaultVal,
        allHooksDisabledScope: 'systemDefaults',
      });

      const withUser = load();
      withUser.systemDefaults.settings.disableAllHooks = defaultVal;
      withUser.user.settings.disableAllHooks = !defaultVal;
      expect(enrichWorkspaceHooksStatus(baseStatus(), withUser)).toMatchObject({
        allHooksDisabled: !defaultVal,
        allHooksDisabledScope: 'user',
      });

      const withWorkspace = load();
      withWorkspace.systemDefaults.settings.disableAllHooks = defaultVal;
      withWorkspace.user.settings.disableAllHooks = !defaultVal;
      withWorkspace.workspace.settings.disableAllHooks = defaultVal;
      expect(
        enrichWorkspaceHooksStatus(baseStatus(), withWorkspace),
      ).toMatchObject({
        allHooksDisabled: defaultVal,
        allHooksDisabledScope: 'workspace',
      });
    },
  );

  it('enforces HookRegistry scope isolation: workspace hooks.disabled only affects project hooks, never user/extensions/session', () => {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ hooks: { disabled: [key, key] } }),
    );
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: { disabled: [key] } }),
    );
    const status = baseStatus();
    status.hooks.push(
      { ...status.hooks[0], source: 'user' },
      { ...status.hooks[0], source: 'extensions' },
      { ...status.hooks[0], source: 'session' },
    );
    const result = enrichWorkspaceHooksStatus(status, load());
    expect(result.disabledHookKeys).toBeUndefined();
    expect(result.hooks[0].disabledScopes).toEqual(['user', 'workspace']);
    expect(result.hooks[0].enabled).toBe(false);
    expect(result.hooks[2].disabledScopes).toEqual(['user']);
    expect(result.hooks[2].enabled).toBe(false);
    expect(result.hooks[3].disabledScopes).toEqual(['user']);
    expect(result.hooks[3].enabled).toBe(false);
    expect(result.hooks[4].enabled).toBe(true);
    expect(result.hooks[4].disabledScopes).toBeUndefined();

    // Workspace-only hooks.disabled must never mark an extension or user hook disabled.
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({}));
    const wsOnly = enrichWorkspaceHooksStatus(baseStatus(), load());
    expect(wsOnly.hooks[0].disabledScopes).toEqual(['workspace']);
    expect(wsOnly.hooks[0].enabled).toBe(false);
    const extStatus = baseStatus();
    extStatus.hooks = [{ ...status.hooks[0], source: 'extensions' }];
    const extResult = enrichWorkspaceHooksStatus(extStatus, load());
    expect(extResult.hooks[0].disabledScopes).toBeUndefined();
    expect(extResult.hooks[0].enabled).toBe(true);
  });

  it('attributes name-form disable entries to the scopes that hold them', () => {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ hooks: { disabled: ['hi'] } }),
    );
    const status = baseStatus();
    status.hooks.push(
      { ...status.hooks[0], source: 'user' },
      { ...status.hooks[0], source: 'extensions' },
    );
    const result = enrichWorkspaceHooksStatus(status, load());
    expect(result.hooks[0].disabledScopes).toEqual(['user']);
    expect(result.hooks[0].enabled).toBe(false);
    expect(result.hooks[1].disabledScopes).toBeUndefined();
    expect(result.hooks[2].disabledScopes).toEqual(['user']);
    expect(result.hooks[2].enabled).toBe(false);
    expect(result.hooks[3].disabledScopes).toEqual(['user']);
    expect(result.hooks[3].enabled).toBe(false);
  });

  it('keeps workspace name entries scoped to project hooks', () => {
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: { disabled: ['hi'] } }),
    );
    const status = baseStatus();
    status.hooks.push(
      { ...status.hooks[0], source: 'user' },
      { ...status.hooks[0], source: 'extensions' },
    );
    const result = enrichWorkspaceHooksStatus(status, load());
    expect(result.hooks[0].disabledScopes).toEqual(['workspace']);
    expect(result.hooks[0].enabled).toBe(false);
    expect(result.hooks[2].disabledScopes).toBeUndefined();
    expect(result.hooks[2].enabled).toBe(true);
    expect(result.hooks[3].disabledScopes).toBeUndefined();
    expect(result.hooks[3].enabled).toBe(true);
  });

  it('resolves a system name entry from the system scope env expansion', () => {
    const systemPath = path.join(workspace, 'system-settings.json');
    fs.writeFileSync(
      systemPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: 'command',
                  command: 'echo sys',
                  name: '${HOOK_NAME}',
                },
              ],
            },
          ],
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ hooks: { disabled: ['notify'] } }),
    );
    const prevPath = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
    const prevName = process.env['HOOK_NAME'];
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = systemPath;
    process.env['HOOK_NAME'] = 'notify';
    try {
      const status = baseStatus();
      status.hooks = [
        {
          ...status.hooks[0],
          source: 'system',
          config: {
            type: 'command',
            command: 'echo sys',
            name: '${HOOK_NAME}',
          },
          hookKey: computeHookKey('PreToolUse', 'Bash', {
            type: 'command',
            command: 'echo sys',
          }),
        },
      ];
      const result = enrichWorkspaceHooksStatus(status, load());
      expect(result.hooks[0].disabledScopes).toEqual(['user']);
      expect(result.hooks[0].enabled).toBe(false);
    } finally {
      if (prevPath === undefined) {
        delete process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
      } else {
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = prevPath;
      }
      if (prevName === undefined) delete process.env['HOOK_NAME'];
      else process.env['HOOK_NAME'] = prevName;
    }
  });

  it('still strips leaked secrets from child-supplied health.message on exec rows', () => {
    const status = baseStatus();
    status.hooks[0] = {
      ...status.hooks[0],
      config: {
        type: 'command',
        command: '/opt/${SECRET}/run',
        commandText: '/opt/${SECRET}/run --flag',
      },
      health: {
        status: 'broken',
        code: 'missing_executable',
        message: 'Executable not found: /opt/leaked-secret/run',
      },
    };
    const result = enrichWorkspaceHooksStatus(status, load());
    expect(result.hooks[0].health).toEqual({
      status: 'broken',
      code: 'missing_executable',
    });
    expect(JSON.stringify(result)).not.toContain('leaked-secret');

    // Also strip leaked secrets on shell-form non-user/project entries with `$`
    const shellExt = baseStatus();
    shellExt.hooks = [
      {
        ...shellExt.hooks[0],
        source: 'extensions',
        config: {
          type: 'command',
          command: '/opt/$SECRET/run.sh',
        },
        health: {
          status: 'broken',
          code: 'missing_executable',
          message: 'Executable not found: /opt/leaked-shell-secret/run.sh',
        },
      },
    ];
    const shellResult = enrichWorkspaceHooksStatus(shellExt, load());
    expect(shellResult.hooks[0].health).toEqual({
      status: 'broken',
      code: 'missing_executable',
    });
    expect(JSON.stringify(shellResult)).not.toContain('leaked-shell-secret');
  });

  it('flags every same-source key collision, not unrelated entries', () => {
    const status = baseStatus();
    status.hooks.push({
      ...status.hooks[0],
      config: { ...command, timeout: 10 },
    });
    expect(
      enrichWorkspaceHooksStatus(status, load()).hooks.map(
        (row) => row.ambiguous,
      ),
    ).toEqual([true, undefined, true]);
  });

  it('keeps a collision read-only even when the registry folds it into one row', () => {
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [command, { ...command, timeout: 10 }] },
          ],
        },
      }),
    );
    const result = enrichWorkspaceHooksStatus(baseStatus(), load());
    expect(result.hooks[0].ambiguous).toBe(true);
    expect(result.hooks[1].ambiguous).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'uses the runtime environment PATH and preserves legacy_ms_timeout messages on exec hooks',
    () => {
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-env-bin-'));
      try {
        const tool = path.join(binDir, 'overlay-tool');
        fs.writeFileSync(tool, '#!/bin/sh\n', { mode: 0o755 });
        const execHook = {
          type: 'command' as const,
          command: 'overlay-tool',
          args: ['--check'],
          timeout: 5000,
        };
        const status = baseStatus();
        status.hooks = [
          {
            kind: 'hook',
            eventName: 'PreToolUse',
            matcher: 'Bash',
            source: 'project',
            enabled: true,
            hookKey: computeHookKey('PreToolUse', 'Bash', execHook),
            config: {
              type: 'command',
              command: 'overlay-tool',
              commandText: 'overlay-tool --check',
              timeout: 5000,
            },
          },
        ];
        const withOverlay = enrichWorkspaceHooksStatus(status, load(), {
          PATH: binDir,
        });
        expect(withOverlay.hooks[0].health).toMatchObject({
          status: 'warning',
          code: 'legacy_ms_timeout',
          message: expect.stringContaining('5000'),
        });
        const withoutTool = enrichWorkspaceHooksStatus(status, load(), {
          PATH: '',
        });
        expect(withoutTool.hooks[0].health).toEqual({
          status: 'broken',
          code: 'missing_executable',
        });
      } finally {
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it('retains current child literal data without exposing its transport marker', () => {
    const result = sanitizeChildHooksStatus(baseStatus());
    expect(result.hooks[0].config).toEqual(command);
    expect(result.hooks[0].matcher).toBe('Bash');
    expect(result.hooks[0].hookKey).toBe(key);
    expect(result.hooks[0].enabled).toBe(true);
    expect(result.hooks[0].publicProjection).toBeUndefined();
  });

  it('fails closed on secret-bearing text and management identity from a legacy child', () => {
    const secret = 'legacy-child-secret';
    const status = baseStatus();
    status.hooks = [
      {
        kind: 'hook',
        eventName: 'PreToolUse',
        source: 'user',
        enabled: false,
        matcher: secret,
        hookKey: `v1:PreToolUse:${secret}:aaaaaaaaaaaaaaaa`,
        disabledReason: `disabled ${secret}`,
        hookId: secret,
        config: {
          type: 'command',
          command: `/resolved/${secret}/hook`,
          commandText: `/resolved/${secret}/hook ${secret}`,
          env: { TOKEN: secret },
          name: secret,
          description: secret,
          timeout: 30,
          async: true,
        },
        health: { status: 'broken', code: 'missing_script', message: secret },
        muteMessage: `Last error: spawn ${secret} ENOENT`,
      },
      {
        kind: 'hook',
        eventName: 'PreToolUse',
        source: 'user',
        enabled: true,
        config: {
          type: 'http',
          url: `https://${secret}@example.invalid`,
          headers: { Authorization: `Bearer ${secret}` },
          name: secret,
          timeout: 30,
        },
      },
    ] as unknown as ServeWorkspaceHooksStatus['hooks'];
    expect(JSON.stringify(status)).toContain(secret);

    const result = sanitizeChildHooksStatus(status);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.hooks[0].config).toEqual({
      type: 'command',
      command: '',
      timeout: 30,
      async: true,
    });
    expect(result.hooks[0].hookKey).toBeUndefined();
    expect(result.hooks[0].matcher).toBeUndefined();
    expect(result.hooks[0].disabledReason).toBeUndefined();
    expect(result.hooks[0].hookId).toBeUndefined();
    expect(result.hooks[0].muteMessage).toBeUndefined();
    expect(result.hooks[0].health).toEqual({
      status: 'broken',
      code: 'missing_script',
    });
    expect(result.hooks[1].config).toEqual({
      type: 'http',
      url: '',
      timeout: 30,
    });
    expect(status.hooks[0]).toHaveProperty('config.env.TOKEN', secret);

    const withoutHealth = enrichWorkspaceHooksStatus(
      sanitizeChildHooksStatus({ ...status, hooks: [status.hooks[1]] }),
      load(),
    );
    expect(withoutHealth.hooks[0].health).toBeUndefined();
    expect(withoutHealth.brokenCount).toBe(0);
  });

  it('drops compound legacy metadata without dropping validated scalar state', () => {
    const secret = 'nested-legacy-secret';
    const status = baseStatus();
    const entry = {
      ...status.hooks[0],
      source: { token: secret },
      eventName: { token: secret },
      enabled: { token: secret },
      sequential: { token: secret },
      config: {
        type: 'command',
        command: secret,
        timeout: { token: secret },
        async: { token: secret },
        shell: { token: secret },
      },
      health: {
        status: 'broken',
        code: { token: secret },
        message: { token: secret },
      },
    } as unknown as ServeWorkspaceHooksStatus['hooks'][number];
    // This is deliberately an older payload without the current projection.
    delete entry.publicProjection;
    const result = sanitizeChildHooksStatus({
      ...status,
      hooks: [entry],
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.hooks[0].config).toEqual({
      type: 'command',
      command: '',
    });
    expect(result.hooks[0].source).toBe('session');
    expect(result.hooks[0].eventName).toBe('unknown');
    expect(result.hooks[0].enabled).toBe(false);
    expect(result.hooks[0].sequential).toBeUndefined();
    expect(result.hooks[0].health).toEqual({ status: 'broken' });

    const valid = sanitizeChildHooksStatus({
      ...status,
      hooks: [
        {
          ...entry,
          source: 'user',
          eventName: 'PreToolUse',
          enabled: true,
          sequential: true,
          config: {
            type: 'command',
            command: 'literal',
            timeout: 30,
            async: false,
            shell: 'bash',
          },
          health: { status: 'broken', code: 'missing_script' },
        },
      ],
    });
    expect(valid.hooks[0].source).toBe('user');
    expect(valid.hooks[0].enabled).toBe(true);
    expect(valid.hooks[0].sequential).toBe(true);
    expect(valid.hooks[0].config).toEqual({
      type: 'command',
      command: '',
      timeout: 30,
      async: false,
      shell: 'bash',
    });
    expect(valid.hooks[0].health).toEqual({
      status: 'broken',
      code: 'missing_script',
    });
    expect(entry.config.timeout).toEqual({ token: secret });
  });

  it('keeps the approval fields and idle placeholder shape intact', () => {
    const idle: ServeWorkspaceHooksStatus = {
      v: 1,
      workspaceCwd: workspace,
      initialized: false,
      disabled: false,
      hooks: [],
      events: {},
      pendingApproval: true,
      pendingApprovalHash: 'h',
      pendingApprovalHooks: ['line'],
    };
    const enriched = enrichWorkspaceHooksStatus(idle, load());
    expect(enriched.pendingApproval).toBe(true);
    expect(enriched.pendingApprovalHash).toBe('h');
    expect(enriched.hooks).toEqual([]);
    expect(enriched.brokenCount).toBe(0);
  });

  it('does not replay free-form child error envelopes after enrichment', () => {
    const secret = 'expanded-hook-error-secret';
    for (const legacy of [false, true]) {
      const status = baseStatus();
      if (legacy) {
        for (const entry of status.hooks) {
          delete entry.publicProjection;
          entry.config = { type: 'command', command: secret };
        }
      }
      // Match the typed API at its boundary while deliberately carrying
      // malformed cells that a legacy child can send at runtime.
      const childStatus = {
        ...status,
        errors: [
          {
            kind: 'hooks',
            status: 'error',
            error: `spawn /expanded/${secret} ENOENT`,
            errorKind: 'parse_error',
            hint: `diagnostic: ${secret}`,
          },
          {
            kind: 'session_hooks',
            status: 'error',
            error: secret,
            errorKind: secret,
          },
          { kind: 'other', status: 'error', error: secret },
          null,
          secret,
        ] as unknown as ServeWorkspaceHooksStatus['errors'],
      };
      const sanitized = sanitizeChildHooksStatus(childStatus);
      const enriched = enrichWorkspaceHooksStatus(sanitized, load());
      for (const result of [sanitized, enriched]) {
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(result.errors).toEqual([
          {
            kind: 'hooks',
            status: 'error',
            error: 'Hook execution status unavailable.',
            errorKind: 'parse_error',
          },
          {
            kind: 'session_hooks',
            status: 'error',
            error: 'Hook execution status unavailable.',
          },
        ]);
      }
      expect(childStatus.errors?.[0]?.error).toContain(secret);

      for (const malformed of [
        secret,
        { kind: 'hooks', status: 'error', error: secret, hint: secret },
      ]) {
        const raw = {
          ...baseStatus(),
          errors: malformed,
        } as unknown as ServeWorkspaceHooksStatus;
        const sanitized = sanitizeChildHooksStatus(raw);
        expect(JSON.stringify(sanitized)).not.toContain(secret);
        expect(sanitized.errors).toBeUndefined();
        const enriched = enrichWorkspaceHooksStatus(sanitized, load());
        expect(JSON.stringify(enriched)).not.toContain(secret);
        expect(enriched.errors).toBeUndefined();
      }
    }
  });
});
