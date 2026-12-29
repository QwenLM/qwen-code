/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A Mod on the built CLI reads the turn it just watched, tool call and result
 * included, and how the session is signed in.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { removeScratchDir } from '../scratch-dir.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const run = promisify(execFile);
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

const MOD = `export function register(on) {
  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    const last = await $.session.messages({ last: 2 });
    $.ui.log(JSON.stringify({
      rows: await $.session.messages(),
      last,
      after: await $.session.messages({ after: last[0].uuid }),
      gone: await $.session.messages({ after: 'no-such-row' }),
      agent: await $.session.messages({ agentId: 'agent-1' }),
      identity: await $.session.identity(),
    }), { to: 'transcript' });
    return result;
  });
}`;

type Message = Record<string, unknown>;

describe('a Mod reading the session in headless runs', () => {
  let server: FakeOpenAIServer;
  let scratch: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'qwen-mods-messages-'));
    workspace = join(scratch, 'workspace');
    const home = join(scratch, 'home');
    const qwenHome = join(home, '.qwen');
    const plugin = join(scratch, 'messages-mod');
    for (const directory of [
      workspace,
      qwenHome,
      join(plugin, '.claude-plugin'),
      join(plugin, 'hooks'),
    ])
      mkdirSync(directory, { recursive: true });
    writeFileSync(join(workspace, 'notes.txt'), 'alpha notes\n');
    json(join(qwenHome, 'settings.json'), {
      experimental: { mods: true },
      general: { enableAutoUpdate: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      privacy: { usageStatisticsEnabled: false },
      security: { folderTrust: { enabled: false } },
    });
    json(join(plugin, '.claude-plugin/plugin.json'), {
      name: 'messages-mod',
      version: '1.0.0',
    });
    json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
    writeFileSync(join(plugin, 'hooks/register.js'), MOD);
    server = await startFakeOpenAIServer(({ body }) =>
      JSON.stringify(body['messages']).includes('alpha notes')
        ? { content: 'The notes say alpha.' }
        : {
            content: 'Reading the notes.',
            toolCalls: [
              fakeToolCall(
                'read_file',
                { file_path: join(workspace, 'notes.txt') },
                'call-notes',
              ),
            ],
          },
    );
    env = {
      PATH: process.env['PATH'],
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      QWEN_SANDBOX: 'false',
      QWEN_CODE_DISABLE_CRON: '1',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
      QWEN_CODE_NO_RELAUNCH: '1',
      QWEN_USAGE_STATISTICS_ENABLED: 'false',
    };
    await run(
      process.execPath,
      [bundle, 'extensions', 'install', plugin, '--consent'],
      { cwd: workspace, env, timeout: 120_000 },
    );
  });

  afterAll(async () => {
    await server?.close();
    if (scratch) await removeScratchDir(scratch);
  });

  async function readTurn(prompt: string) {
    const { stdout } = await run(
      process.execPath,
      [
        bundle,
        '-p',
        prompt,
        '--auth-type',
        'openai',
        '--model',
        'fixture',
        '--openai-base-url',
        server.baseUrl,
        '--openai-api-key',
        'fixture',
        '--output-format',
        'json',
      ],
      { cwd: workspace, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const messages = JSON.parse(stdout) as Message[];
    expect(messages.at(-1)).toMatchObject({ is_error: false });
    const logged = messages
      .filter(
        (message) =>
          message['type'] === 'system' && message['subtype'] === 'ui_log',
      )
      .map((message) => (message['data'] as { text: string }).text);
    expect(logged).toHaveLength(1);
    return JSON.parse(logged[0]!);
  }

  it('reads the turn as rows, cut and paged, and the sign-in kind', async () => {
    const read = await readTurn('What do the notes say?');

    const notes = expect.stringContaining('alpha notes');
    expect(read.rows).toEqual([
      { role: 'user', text: 'What do the notes say?', toolUses: [] },
      {
        role: 'assistant',
        text: 'Reading the notes.',
        toolUses: [
          {
            tool_use_id: 'call-notes',
            tool: 'read_file',
            input: { file_path: join(workspace, 'notes.txt') },
            text: notes,
          },
        ],
      },
      {
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [
          { tool_use_id: 'call-notes', text: notes, isError: false },
        ],
      },
      { role: 'assistant', text: 'The notes say alpha.', toolUses: [] },
    ]);
    expect(read.last).toEqual(
      read.rows
        .slice(-2)
        .map((row: object) => ({ ...row, uuid: expect.any(String) })),
    );
    expect(read.after).toEqual([read.last[1]]);
    expect(read.gone).toEqual({ deny: 'No row no-such-row to read on from.' });
    expect(read.agent).toEqual({
      deny: 'Qwen Code reads no conversation of agent agent-1.',
    });
    expect(read.identity).toEqual({ kind: 'api-key', isVerified: false });
  });

  it('keeps the typed attachment reference without exposing its text to Mods', async () => {
    const prompt = 'Summarize @notes.txt';
    const firstRequest = server.requests.length;
    const read = await readTurn(prompt);

    expect(
      JSON.stringify(server.requests[firstRequest]?.body['messages']),
    ).toContain('alpha notes');
    expect(JSON.stringify(read.rows)).not.toContain('alpha notes');
    expect(read.rows).toEqual([
      { role: 'user', text: prompt, toolUses: [] },
      { role: 'assistant', text: 'The notes say alpha.', toolUses: [] },
    ]);
  });
});
