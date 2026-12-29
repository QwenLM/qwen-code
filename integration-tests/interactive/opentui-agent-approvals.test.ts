/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { pickE2eRenderer } from '../renderer-matrix.js';
import { IS_CONTAINER_SANDBOX } from '../test-helper.js';
import { InteractiveSession } from './interactive-session.js';

const TASK = 'AGENT-TASK';
const DRAFT = 'half a thought';
const PROMPT = 'Yes, allow once';

describe.skipIf(pickE2eRenderer() !== 'opentui' || IS_CONTAINER_SANDBOX)(
  'approvals of agents in OpenTUI',
  () => {
    let scratch: string;
    let server: FakeOpenAIServer;
    let session: InteractiveSession;
    const file = (name: string) => join(scratch, 'workspace', name);
    const see = (text: string, visible = true) =>
      vi.waitFor(
        async () => {
          const screen = await session.viewport();
          expect(screen.includes(text), screen).toBe(visible);
        },
        { timeout: 30_000, interval: 200 },
      );
    const touch = (name: string) =>
      fakeToolCall('run_shell_command', {
        command: `touch ${name}`,
        is_background: false,
      });

    beforeEach(() => {
      scratch = mkdtempSync(join(tmpdir(), 'qwen-agent-approvals-'));
      for (const name of ['workspace', 'home', 'runtime'])
        mkdirSync(join(scratch, name));
    });

    afterEach(async () => {
      await session?.close();
      await server?.close();
      rmSync(scratch, { recursive: true, force: true });
    });

    /** The agent runs `touch agent-file`; the main conversation runs `main`. */
    const start = async (
      main: Array<ReturnType<typeof fakeToolCall>> = [],
      env: Record<string, string> = {},
      agentMayAct: Promise<void> = Promise.resolve(),
    ) => {
      server = await startFakeOpenAIServer(async ({ body }) => {
        const messages = (body['messages'] ?? []) as Array<{
          role?: string;
          tool_calls?: unknown;
        }>;
        const prompts = JSON.stringify(
          messages.filter(({ role }) => role === 'user'),
        );
        // The main conversation also holds the text of `/fork`.
        const isAgent = prompts.includes(TASK) && !prompts.includes(DRAFT);
        if (isAgent) await agentMayAct;
        const calls = isAgent ? [touch('agent-file')] : main;
        const call = calls[messages.filter((m) => m.tool_calls).length];
        return call
          ? { toolCalls: [call] }
          : { content: isAgent ? 'AGENT-DONE' : 'MAIN-DONE' };
      });
      const home = join(scratch, 'home');
      writeFileSync(
        join(home, 'settings.json'),
        JSON.stringify({
          $version: 4,
          security: {
            auth: { selectedType: 'openai' },
            folderTrust: { enabled: false },
          },
          general: { enableAutoUpdate: false, showSessionRecap: false },
          ui: { enableFollowupSuggestions: false },
          memory: E2E_MEMORY_SETTINGS_DEFAULTS,
          experimental: { mods: false },
        }),
      );
      for (const name of ['system.json', 'defaults.json'])
        writeFileSync(join(scratch, name), JSON.stringify({ $version: 4 }));
      session = await InteractiveSession.start({
        cwd: join(scratch, 'workspace'),
        cols: 100,
        rows: 40,
        inheritEnv: false,
        env: {
          PATH: process.env['PATH'],
          HOME: scratch,
          QWEN_HOME: home,
          QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
          QWEN_CODE_SYSTEM_SETTINGS_PATH: join(scratch, 'system.json'),
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(scratch, 'defaults.json'),
          TERM: 'xterm-256color',
          LANG: 'en_US.UTF-8',
          QWEN_CODE_LANG: 'en',
          QWEN_SANDBOX: 'false',
          QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
          QWEN_CODE_MODELS_DEV_REFRESH: 'off',
          NO_PROXY: 'localhost,127.0.0.1',
          no_proxy: 'localhost,127.0.0.1',
          ...env,
        },
        args: [
          '--auth-type',
          'openai',
          '--openai-api-key',
          'fake-key',
          '--openai-base-url',
          server.baseUrl,
          '--model',
          'fake-model',
          '--approval-mode',
          'auto-edit',
        ],
      });
    };
    const agent = (args: Record<string, unknown>) =>
      fakeToolCall('agent', {
        subagent_type: 'general-purpose',
        description: 'Write a file',
        prompt: `${TASK} Write a file.`,
        ...args,
      });

    it.each([
      ['allows', '\r', true],
      ['declines', '\x1b', false],
    ])(
      '%s a call of a foreground subagent',
      async (_answer, key, ran) => {
        await start([agent({ run_in_background: false })]);
        await session.send('Have a helper write a file.');
        await see(PROMPT);
        await see('Requested by general-purpose');
        session.pressKey(key);
        await see(PROMPT, false);
        if (ran) await see('MAIN-DONE');
        else await session.idle(1_000, 30_000);
        expect(existsSync(file('agent-file'))).toBe(ran);
      },
      120_000,
    );

    it('asks for a background agent once the draft is gone', async () => {
      let letAgentAct = () => {};
      await start([], {}, new Promise((resolve) => (letAgentAct = resolve)));
      await session.send(`/fork ${TASK} Write a file.`);
      await session.idle(1_000, 30_000);
      session.pressKey(DRAFT);
      await see(DRAFT);
      letAgentAct();
      await see('needs your approval');
      expect(await session.viewport()).toContain(DRAFT);
      expect(await session.viewport()).not.toContain(PROMPT);

      session.pressKey('\r');
      await see(PROMPT);
      session.pressKey('\r');
      await vi.waitFor(
        () => expect(existsSync(file('agent-file'))).toBe(true),
        {
          timeout: 30_000,
        },
      );
      await see(PROMPT, false);
    }, 120_000);

    it('asks for a teammate', async () => {
      await start(
        [
          fakeToolCall('team_create', { team_name: 'crew' }),
          agent({ name: 'helper' }),
        ],
        { QWEN_CODE_ENABLE_AGENT_TEAM: '1' },
      );
      await session.send('Have a teammate write a file.');
      await see(PROMPT);
      await see('Requested by helper');
      session.pressKey('\r');
      await vi.waitFor(
        () => expect(existsSync(file('agent-file'))).toBe(true),
        {
          timeout: 30_000,
        },
      );
      await see(PROMPT, false);
    }, 120_000);
  },
);
