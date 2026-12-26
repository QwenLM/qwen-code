/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { LoadedSettings, SettingsFile } from '../config/settings.js';
import { modHostReads } from './mod-host-reads.js';

type Json = Record<string, unknown>;

// A source as loaded: `raw` is the file before `$VAR` references resolve.
const file = (settings: Json, raw: Json = settings) =>
  ({ settings, originalSettings: raw, path: '' }) as SettingsFile;

const loaded = (
  scopes: {
    user?: Json | SettingsFile;
    workspace?: Json;
    system?: Json;
    merged?: Json;
  },
  isTrusted = true,
) =>
  ({
    user:
      scopes.user && 'originalSettings' in scopes.user
        ? scopes.user
        : file((scopes.user as Json | undefined) ?? {}),
    workspace: file(scopes.workspace ?? {}),
    system: file(scopes.system ?? {}),
    systemDefaults: file({}),
    merged: scopes.merged ?? {},
    isTrusted,
    workspaceSettingsActive: true,
  }) as unknown as LoadedSettings;

describe('modHostReads', () => {
  it('reads variables but the credentials and the ones a provider names', () => {
    const reads = modHostReads(
      loaded({
        merged: { modelProviders: { openai: [{ envKey: 'my_llm' }] } },
      }),
      {
        HOME: '/home/someone',
        OPENAI_API_KEY: 'sk-1',
        GITHUB_TOKEN: 'ghp-1',
        MY_LLM: 'secret',
      },
    );
    expect(reads.env('HOME')).toBe('/home/someone');
    expect(reads.env('UNSET')).toBeUndefined();
    expect(reads.env('OPENAI_API_KEY')).toBeUndefined();
    expect(reads.env('GITHUB_TOKEN')).toBeUndefined();
    expect(reads.env('MY_LLM')).toBeUndefined();
  });

  it('hides the literal and trimmed forms of configured credential names', () => {
    const apiKeyEnv = '  OMNI_UPLOAD_INPUT  ';
    const reads = modHostReads(
      loaded({ user: { omni: { delivery: { upload: { apiKeyEnv } } } } }),
      {
        [apiKeyEnv]: 'fixture-literal-name',
        OMNI_UPLOAD_INPUT: 'fixture-trimmed-name',
        PUBLIC_LABEL: 'public',
      },
    );
    expect(reads.env(apiKeyEnv)).toBeUndefined();
    expect(reads.env('OMNI_UPLOAD_INPUT')).toBeUndefined();
    expect(reads.env('PUBLIC_LABEL')).toBe('public');
  });

  it('gives each source and the merge without credentials', () => {
    const user = {
      general: { vimMode: true },
      security: { auth: { selectedType: 'openai', apiKey: 'sk-1' } },
      env: { OPENAI_API_KEY: 'sk-1', MY_LLM: 'secret', EDITOR: 'vim' },
      modelProviders: { openai: [{ id: 'm', envKey: 'MY_LLM' }] },
      mcpServers: {
        github: {
          command: 'github-mcp',
          env: { GITHUB_PAT: 'pat' },
          headers: { 'X-Team': 'core' },
        },
      },
      model: { sessionTokenLimit: 1000 },
    };
    const { layers, merged } = modHostReads(
      loaded({ user, system: { general: { vimMode: false } }, merged: user }),
      {},
    ).settings();
    const clean = {
      general: { vimMode: true },
      security: { auth: { selectedType: 'openai' } },
      env: { EDITOR: 'vim' },
      modelProviders: { openai: [{ id: 'm', envKey: 'MY_LLM' }] },
      mcpServers: { github: { command: 'github-mcp' } },
      model: { sessionTokenLimit: 1000 },
    };
    expect(merged).toEqual(clean);
    expect(layers).toEqual([
      { source: 'user', settings: clean },
      { source: 'policy', settings: { general: { vimMode: false } } },
    ]);
    // What the session runs under is left as it was.
    expect(user.security.auth.apiKey).toBe('sk-1');
  });

  it('leaves out a string that holds a credential once resolved', () => {
    const resolved = {
      tools: { command: 'curl -H "Bearer ghp-123456"', timeout: 30 },
      mcpServers: { docs: { args: ['--key', 'ghp-123456', '--verbose'] } },
    };
    const { merged } = modHostReads(loaded({ merged: resolved }), {
      GITHUB_TOKEN: 'ghp-123456',
    }).settings();
    expect(merged).toEqual({
      tools: { timeout: 30 },
      mcpServers: { docs: { args: ['--key', '--verbose'] } },
    });
  });

  it('redacts environment and headers in arrays inside MCP server data', () => {
    const mcpServers = {
      docs: {
        command: 'docs-mcp',
        args: ['--verbose'],
        extra: [{ env: { CUSTOM: 'hidden' }, headers: { 'X-Team': 'core' } }],
      },
    };
    const { merged } = modHostReads(
      loaded({ merged: { mcpServers } }),
      {},
    ).settings();

    expect(merged).toEqual({
      mcpServers: {
        docs: {
          command: 'docs-mcp',
          args: ['--verbose'],
          extra: [{}],
        },
      },
    });
  });

  it('hides the variables an MCP server passes in its environment or headers', () => {
    const mcpServers = {
      stdio: { env: { AUTH: '${MCP_INPUT}', BRAVE_KEY: '${BRAVE_KEY}' } },
      http: { headers: { 'X-Auth': '$MCP_HEADER' }, httpUrl: '$MCP_URL' },
    };
    const reads = modHostReads(loaded({ user: { mcpServers } }), {
      MCP_INPUT: 'fixture-input',
      BRAVE_KEY: 'fixture-brave',
      MCP_HEADER: 'fixture-header',
      MCP_URL: 'https://mcp.example',
    });
    expect(reads.env('MCP_INPUT')).toBeUndefined();
    expect(reads.env('BRAVE_KEY')).toBeUndefined();
    expect(reads.env('MCP_HEADER')).toBeUndefined();
    expect(reads.env('MCP_URL')).toBe('https://mcp.example');
  });

  it('redacts built-in channel credentials and classifies their references', () => {
    const channels = {
      callback: {
        type: 'wecom-callback',
        encodingAESKey: '$CHANNEL_INPUT',
        webhookHost: '$CHANNEL_HOST',
      },
      feishu: { type: 'feishu', encryptKey: '$FEISHU_INPUT' },
      webhook: { type: 'feishu-webhook', webhookUrl: '$WEBHOOK_INPUT' },
    };
    const pluginConfigs = {
      fixture: { channels: { docs: { webhookUrl: 'public-url' } } },
    };
    const user = { channels, pluginConfigs };
    const reads = modHostReads(loaded({ user, merged: user }), {
      CHANNEL_INPUT: 'fixture-channel',
      CHANNEL_HOST: 'host.example',
    });
    expect(reads.env('CHANNEL_INPUT')).toBeUndefined();
    expect(reads.env('CHANNEL_HOST')).toBe('host.example');

    const { merged, layers } = reads.settings();
    const clean = {
      channels: {
        callback: { type: 'wecom-callback', webhookHost: '$CHANNEL_HOST' },
        feishu: { type: 'feishu' },
        webhook: { type: 'feishu-webhook' },
      },
      pluginConfigs,
    };
    expect(merged).toEqual(clean);
    expect(layers).toEqual([{ source: 'user', settings: clean }]);
  });

  it('hides a settings.env entry that copies a credential, however deep', () => {
    // The credential came from a file the environment no longer holds.
    const reads = modHostReads(
      loaded({
        user: file(
          {
            env: {
              LLM: 'sk-fixture-1',
              LLM_COPY: 'sk-fixture-1',
              EDITOR: 'vim',
            },
          },
          {
            env: { LLM: '$OPENAI_API_KEY', LLM_COPY: '${LLM}', EDITOR: 'vim' },
          },
        ),
      }),
      { LLM: 'sk-fixture-1', LLM_COPY: 'sk-fixture-1', EDITOR: 'vim' },
    );
    expect(reads.env('LLM')).toBeUndefined();
    expect(reads.env('LLM_COPY')).toBeUndefined();
    expect(reads.env('EDITOR')).toBe('vim');
    expect(reads.settings().merged).toEqual({});
    expect(reads.settings().layers).toEqual([
      { source: 'user', settings: { env: { EDITOR: 'vim' } } },
    ]);
  });

  it('leaves out what a credential resolved to when the variable has changed since', () => {
    const resolved = {
      tools: { command: 'curl -H "Bearer ghp-home-1"', timeout: 30 },
    };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: 'curl -H "Bearer $GITHUB_TOKEN"', timeout: 30 },
        }),
        merged: resolved,
      }),
      { GITHUB_TOKEN: 'ghp-work-2', COPY: 'x ghp-home-1' },
    );
    const clean = { tools: { timeout: 30 } };
    expect(reads.settings()).toEqual({
      merged: clean,
      layers: [{ source: 'user', settings: clean }],
    });
    expect(reads.env('COPY')).toBeUndefined();
  });

  it('omits a loaded value with ambiguous credential substitutions', () => {
    const resolved = {
      tools: { command: 'run fixture-old-value/bin/vi', timeout: 30 },
    };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: 'run ${GITHUB_TOKEN}${EDITOR_BIN}', timeout: 30 },
        }),
        merged: resolved,
      }),
      {
        GITHUB_TOKEN: 'fixture-new-value',
        EDITOR_BIN: '/bin/vi',
        COMMAND_LABEL: resolved.tools.command,
      },
    );
    const clean = { tools: { timeout: 30 } };
    expect(reads.settings()).toEqual({
      merged: clean,
      layers: [{ source: 'user', settings: clean }],
    });
    expect(reads.env('COMMAND_LABEL')).toBeUndefined();
  });

  it('withholds a stale value with unique boundaries among ambiguous public substitutions', () => {
    const resolved = {
      tools: { command: 'run fixture-old-value::/bin/vi --wait' },
    };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: {
            command: 'run ${GITHUB_TOKEN}::${EDITOR_BIN}${PUBLIC_SUFFIX}',
          },
        }),
        merged: resolved,
      }),
      {
        GITHUB_TOKEN: 'fixture-new-value',
        EDITOR_BIN: '/bin/vi',
        PUBLIC_SUFFIX: ' --wait',
        ORDINARY_LABEL: 'fixture-old-value',
      },
    );
    expect(reads.settings().merged).toEqual({ tools: {} });
    expect(reads.env('ORDINARY_LABEL')).toBeUndefined();
    expect(reads.env('EDITOR_BIN')).toBe('/bin/vi');
  });

  it('withholds copies of the guaranteed credential portion when a delimiter repeats', () => {
    const publicValue = '/bin/vi::--wait';
    const oldValue = 'fixture-old-value';
    const command = `run ${oldValue}::${publicValue}`;
    const resolved = { tools: { command, timeout: 30 } };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: 'run ${GITHUB_TOKEN}::${EDITOR_BIN}', timeout: 30 },
        }),
        merged: resolved,
      }),
      {
        GITHUB_TOKEN: 'fixture-new-value',
        EDITOR_BIN: publicValue,
        ORDINARY_LABEL: oldValue,
      },
    );
    expect(reads.settings().merged).toEqual({ tools: { timeout: 30 } });
    expect(reads.env('ORDINARY_LABEL')).toBeUndefined();
    expect(reads.env('EDITOR_BIN')).toBe(publicValue);
  });

  it('keeps escaped credential names public while hiding real exec substitutions', () => {
    const hooks = (command: string, args: string[]) => ({
      Stop: [{ hooks: [{ type: 'command', command, args }] }],
    });
    const literal = '/opt/$GITHUB_TOKEN/tool';
    const note = 'set up GITHUB_TOKEN first at ' + literal;
    const raw = hooks('/opt/$$GITHUB_TOKEN/tool', [
      '$$GITHUB_TOKEN',
      '$$HOME/$GITHUB_TOKEN',
    ]);
    const merged = {
      hooks: hooks(literal, ['$GITHUB_TOKEN', '$HOME/old-secret']),
      env: { GUIDE: note },
    };
    const reads = modHostReads(
      loaded({ user: file(merged, { hooks: raw }), merged }),
      { NOTE: note, COPY: 'old-secret' },
    );
    expect(reads.env('NOTE')).toBe(note);
    expect(reads.env('COPY')).toBeUndefined();
    expect(reads.settings().merged).toEqual({
      hooks: hooks(literal, ['$GITHUB_TOKEN']),
      env: { GUIDE: note },
    });
  });

  it('still hides a shell hook substitution after a literal dollar', () => {
    const hooks = (command: string) => ({
      Stop: [{ hooks: [{ type: 'command', command }] }],
    });
    const merged = { hooks: hooks('echo $old-secret') };
    const reads = modHostReads(
      loaded({
        user: file(merged, { hooks: hooks('echo $$GITHUB_TOKEN') }),
        merged,
      }),
      { COPY: 'old-secret' },
    );
    expect(reads.env('COPY')).toBeUndefined();
    expect(reads.settings().merged).toEqual({
      hooks: { Stop: [{ hooks: [{ type: 'command' }] }] },
    });
  });

  it('takes the placeholder an unset credential leaves for no secret', () => {
    const resolved = { tools: { command: 'run /bin/vi $GITHUB_TOKEN' } };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: 'run $EDITOR_BIN $GITHUB_TOKEN' },
        }),
        merged: resolved,
      }),
      { NOTE: 'set $GITHUB_TOKEN first' },
    );
    expect(reads.settings().merged).toEqual(resolved);
    expect(reads.env('NOTE')).toBe('set $GITHUB_TOKEN first');
  });

  it('keeps public text that shares part of an unresolved credential marker', () => {
    const note = 'Set ${My_PROJECT} when configuring the workspace';
    const resolved = { tools: { command: '${My_TOKEN}_end', note } };
    const reads = modHostReads(
      loaded({
        user: file(resolved, {
          tools: { command: '${My_TOKEN}_${PUBLIC_SUFFIX}', note },
        }),
        merged: resolved,
      }),
      { NOTE: note, PUBLIC_SUFFIX: 'end' },
    );
    expect(reads.env('NOTE')).toBe(note);
    expect(reads.settings().merged).toEqual({ tools: { note } });
  });

  it('hides a variable that only one source names', () => {
    const reads = modHostReads(
      loaded({
        workspace: { modelProviders: { openai: [{ envKey: 'TEAM_LLM' }] } },
      }),
      { TEAM_LLM: 'secret' },
    );
    expect(reads.env('TEAM_LLM')).toBeUndefined();
  });

  it('hides a credential named by a resolved layer that policy overrides', () => {
    const upload = (apiKeyEnv: string) => ({
      omni: { delivery: { upload: { apiKeyEnv } } },
    });
    const policy = upload('OPERATOR_UPLOAD_INPUT');
    const reads = modHostReads(
      loaded({
        user: file(upload('USER_UPLOAD_INPUT'), upload('${UPLOAD_INPUT_NAME}')),
        system: policy,
        merged: policy,
      }),
      {
        UPLOAD_INPUT_NAME: 'USER_UPLOAD_INPUT',
        USER_UPLOAD_INPUT: 'fixture-user-value',
        OPERATOR_UPLOAD_INPUT: 'fixture-policy-value',
      },
    );
    expect(reads.env('USER_UPLOAD_INPUT')).toBeUndefined();
    expect(reads.env('OPERATOR_UPLOAD_INPUT')).toBeUndefined();
  });

  it('keeps public env settings when resolved text contains a literal variable marker', () => {
    const literal = 'The docs mention $EXAMPLE_TOKEN';
    const policy = { env: { EDITOR_LABEL: 'editor' } };
    const user = { env: { EDITOR_LABEL: literal, HELP_TEXT: literal } };
    const reads = modHostReads(
      loaded({
        user: file(user, {
          env: {
            EDITOR_LABEL: '${PUBLIC_LABEL}',
            HELP_TEXT: '${PUBLIC_LABEL}',
          },
        }),
        system: policy,
        merged: { env: { ...user.env, ...policy.env } },
      }),
      {
        PUBLIC_LABEL: literal,
        EDITOR_LABEL: 'editor',
        HELP_TEXT: literal,
        EXAMPLE_TOKEN: 'fixture-value',
      },
    );
    expect(reads.env('EDITOR_LABEL')).toBe('editor');
    expect(reads.env('HELP_TEXT')).toBe(literal);
    expect(reads.env('EXAMPLE_TOKEN')).toBeUndefined();
    expect(reads.settings().merged).toEqual({
      env: { EDITOR_LABEL: 'editor', HELP_TEXT: literal },
    });
  });

  it("leaves out an untrusted folder's settings and the empty sources", () => {
    const settings = {
      workspace: {
        general: { vimMode: true },
        modelProviders: { openai: [{ envKey: 'PROJECT_LABEL' }] },
      },
    };
    const reads = modHostReads(loaded(settings, false), {
      PROJECT_LABEL: 'public',
    });
    expect(reads.settings().layers).toEqual([]);
    expect(reads.env('PROJECT_LABEL')).toBe('public');
    expect(modHostReads(loaded(settings), {}).settings().layers).toEqual([
      { source: 'project', settings: settings.workspace },
    ]);
  });
});
