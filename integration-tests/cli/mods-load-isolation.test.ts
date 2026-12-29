/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One faulty Mod beside a healthy one on the built CLI, in headless runs and in
 * an ACP session: the fault must stay with the Mod that caused it.
 */

import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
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

const HEALTHY = `export function register(on) {
  on('session.start', async ($, e, next) => {
    $.ui.log('healthy started');
    await $.command.register({ name: 'healthy', description: 'Answer' });
    return next(e);
  });
  on('command.run', { command: 'healthy' }, () => ({ text: 'healthy ran' }));
}`;

type Message = Record<string, unknown>;

describe('a faulty Mod beside a healthy one', () => {
  let server: FakeOpenAIServer | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await server?.close();
    if (scratch) await removeScratchDir(scratch);
    server = scratch = undefined;
  });

  async function setup(
    mods: Record<string, string>,
    sessionStartMessage = false,
  ) {
    scratch = mkdtempSync(join(tmpdir(), 'qwen-mods-load-isolation-'));
    const workspace = join(scratch, 'workspace');
    const home = join(scratch, 'home');
    const qwenHome = join(home, '.qwen');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(qwenHome, { recursive: true });
    json(join(qwenHome, 'settings.json'), {
      experimental: { mods: true },
      general: { enableAutoUpdate: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      privacy: { usageStatisticsEnabled: false },
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
      ...(sessionStartMessage && {
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command:
                    'node -e \'console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"SessionStart",initialUserMessage:"HOOK-MESSAGE"}}))\'',
                },
              ],
            },
          ],
        },
      }),
    });
    const env = {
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
      QWEN_USAGE_STATISTICS_ENABLED: 'false',
    };
    for (const [name, source] of Object.entries(mods)) {
      const plugin = join(scratch, name);
      mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
      mkdirSync(join(plugin, 'hooks'), { recursive: true });
      json(join(plugin, '.claude-plugin/plugin.json'), {
        name,
        version: '1.0.0',
      });
      json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
      writeFileSync(join(plugin, 'hooks/register.js'), source);
      await run(
        process.execPath,
        [bundle, 'extensions', 'install', plugin, '--consent'],
        { cwd: workspace, env, timeout: 120_000 },
      );
    }
    const executeHeadless = (prompt: string, format: string) =>
      run(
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
          server!.baseUrl,
          '--openai-api-key',
          'fixture',
          '--output-format',
          format,
        ],
        {
          cwd: workspace,
          env,
          timeout: 240_000,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
    const headless = async (prompt: string) => {
      let stdout: string;
      try {
        ({ stdout } = await executeHeadless(prompt, 'json'));
      } catch (error) {
        // A failed run exits 1 and still prints its result.
        ({ stdout } = error as { stdout: string });
      }
      const messages = JSON.parse(stdout) as Message[];
      return { messages, result: messages.at(-1)! };
    };
    return { workspace, env, headless, executeHeadless };
  }

  it.each([
    ['throws while it registers', `throw new Error('BROKEN-MOD');`],
    ['does not parse', `export function register( {`],
  ])('keeps the healthy Mod when another one %s', async (_fault, broken) => {
    server = await startFakeOpenAIServer(() => ({ content: 'Answer' }));
    const { headless } = await setup({
      'broken-mod': broken,
      healthy: HEALTHY,
    });
    const { messages, result } = await headless('/healthy');
    expect(result).toMatchObject({ is_error: false, result: 'healthy ran' });
    // The person has to learn that a Mod they installed is not running.
    expect(messages).toContainEqual(
      expect.objectContaining({
        subtype: 'ui_log',
        data: {
          plugin: 'broken-mod',
          text: expect.stringContaining('This Mod did not load: '),
        },
      }),
    );
    // A prompt that uses no Mod at all is answered too.
    expect((await headless('Say hi')).result).toMatchObject({
      is_error: false,
      result: 'Answer',
    });
  });

  it('tells a headless run of a hook that fails and keeps running', async () => {
    server = await startFakeOpenAIServer(() => ({ content: 'Answer' }));
    const { headless } = await setup({
      'failing-hook': `export function register(on) {
        on('turn.start', () => { throw new Error('BROKEN-HOOK'); });
      }`,
      healthy: HEALTHY,
    });
    const { messages, result } = await headless('Say hi');
    expect(result).toMatchObject({ is_error: false, result: 'Answer' });
    expect(
      messages.filter(
        ({ data }) =>
          (data as Message | undefined)?.['plugin'] === 'failing-hook',
      ),
    ).toEqual([
      expect.objectContaining({
        subtype: 'ui_log',
        data: {
          plugin: 'failing-hook',
          text: 'turn.start hook skipped: Error: BROKEN-HOOK',
        },
      }),
    ]);
  });

  it('reports failures once across the SessionStart message and user turn', async () => {
    server = await startFakeOpenAIServer(({ body }) => {
      const messages = body['messages'] as Message[];
      const prompt = messages.findLast(({ role }) => role === 'user');
      const startup = JSON.stringify(prompt?.['content'] ?? '').includes(
        'HOOK-MESSAGE',
      );
      return { content: startup ? 'Startup answer' : 'User answer' };
    });
    const { executeHeadless } = await setup(
      {
        'always-fails': `export function register(on) {
          on('turn.start', () => { throw new Error('EVERY-TURN'); });
        }`,
        'startup-failure': `export function register(on) {
          on('turn.start', { text: 'HOOK-MESSAGE' }, () => {
            throw new Error('STARTUP-ONLY');
          });
        }`,
      },
      true,
    );
    const diagnostics = [
      'turn.start hook skipped: Error: EVERY-TURN',
      'turn.start hook skipped: Error: STARTUP-ONLY',
    ];
    for (const format of ['json', 'stream-json']) {
      const { stdout } = await executeHeadless('Say hi', format);
      const messages: Message[] =
        format === 'json'
          ? JSON.parse(stdout)
          : stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
      expect(messages[0]).toMatchObject({ subtype: 'init' });
      expect(messages.at(-1)).toMatchObject({
        is_error: false,
        result: 'User answer',
      });
      expect(
        messages
          .filter(({ type }) => type === 'result')
          .map(({ result }) => result),
      ).toEqual(
        format === 'json' ? ['User answer'] : ['Startup answer', 'User answer'],
      );
      expect(
        messages
          .filter(({ subtype }) => subtype === 'ui_log')
          .map(({ data }) => (data as Message)['text']),
      ).toEqual(diagnostics);
    }

    const { stdout, stderr } = await executeHeadless('Say hi', 'text');
    expect(stdout.trim()).toBe('User answer');
    expect(
      stderr.match(/\[Mod [^\]]+\] turn\.start hook skipped: [^\n]+/g),
    ).toEqual([
      `[Mod always-fails] ${diagnostics[0]}`,
      `[Mod startup-failure] ${diagnostics[1]}`,
    ]);
  });

  it('keeps the healthy Mod in an ACP session', async () => {
    server = await startFakeOpenAIServer(() => ({ content: 'Answer' }));
    const { workspace, env } = await setup({
      'broken-mod': `throw new Error('BROKEN-MOD');`,
      healthy: HEALTHY,
    });
    const child = spawn(process.execPath, [bundle, '--acp'], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...env,
        OPENAI_API_KEY: 'fixture',
        OPENAI_BASE_URL: server.baseUrl,
        OPENAI_MODEL: 'fixture',
        QWEN_MODEL: 'fixture',
      },
    });
    const logs: string[] = [];
    let answer = '';
    try {
      const client = new ClientSideConnection(
        () => ({
          sessionUpdate: async ({ update }) => {
            if (
              update.sessionUpdate === 'agent_message_chunk' &&
              update.content.type === 'text'
            )
              answer += update.content.text;
          },
          requestPermission: async () => ({
            outcome: { outcome: 'cancelled' },
          }),
          extNotification: async (method, params) => {
            if (method === 'qwen/notify/session/mod-log')
              logs.push(`${params['plugin']}: ${params['text']}`);
          },
        }),
        ndJsonStream(
          Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
        ),
      );
      await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
      const { sessionId } = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      const { stopReason } = await client.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'Say hi' }],
      });
      expect(stopReason).toBe('end_turn');
      expect(answer).toBe('Answer');
      await vi.waitFor(() => {
        expect(logs).toContainEqual(
          expect.stringMatching(/^broken-mod: This Mod did not load: .*BROKEN/),
        );
        expect(logs).toContain('healthy: healthy started');
      });
    } finally {
      const closed = new Promise((done) => child.once('close', done));
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await closed;
      }
    }
  });
});
