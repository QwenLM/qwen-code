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

const OUTER = 'OUTER-TASK';
const TASK = 'AGENT-TASK';
const NEXT = 'NEXT-TASK';
const PROMPT = 'Yes, allow once';

describe.skipIf(pickE2eRenderer() !== 'ink' || IS_CONTAINER_SANDBOX)(
  'approvals of agents in Ink',
  () => {
    let scratch: string;
    let server: FakeOpenAIServer;
    let session: InteractiveSession;
    let nextAgentRan: boolean;

    const agent = (args: Record<string, unknown>) =>
      fakeToolCall('agent', { description: 'Write a file', ...args });
    const see = (text: string) =>
      vi.waitFor(
        async () => {
          const screen = await session.viewport();
          expect(screen.includes(text), screen).toBe(true);
        },
        { timeout: 30_000, interval: 200 },
      );

    beforeEach(() => {
      nextAgentRan = false;
      scratch = mkdtempSync(join(tmpdir(), 'qwen-agent-approvals-'));
      for (const name of ['workspace', 'home', 'runtime'])
        mkdirSync(join(scratch, name));
    });

    afterEach(async () => {
      await session?.close();
      await server?.close();
      rmSync(scratch, { recursive: true, force: true });
    });

    /**
     * The agent with TASK runs `touch agent-file`, the one with OUTER starts it.
     * The result of a fork makes the parent start the one with NEXT.
     */
    const start = async (launch: ReturnType<typeof fakeToolCall>) => {
      server = await startFakeOpenAIServer(({ body }) => {
        const messages = (body['messages'] ?? []) as Array<{
          role?: string;
          content?: unknown;
        }>;
        // What the agent was told; a fork also has the calls of its parent.
        const told = JSON.stringify(
          messages
            .filter(({ role }) => role === 'user' || role === 'tool')
            .map(({ content }) => content),
        );
        const last = JSON.stringify(messages.at(-1));
        const finished = last.includes('"tool"') && !last.includes(TASK);
        if (told.includes(NEXT)) {
          nextAgentRan = true;
          return { content: 'NEXT-DONE' };
        }
        if (told.includes(TASK))
          return finished
            ? { content: 'AGENT-DONE' }
            : {
                toolCalls: [
                  fakeToolCall('run_shell_command', {
                    command: 'touch agent-file',
                    is_background: false,
                  }),
                ],
              };
        if (last.includes('AGENT-DONE') && !finished)
          return {
            toolCalls: [
              agent({
                subagent_type: 'general-purpose',
                prompt: NEXT,
                run_in_background: false,
              }),
            ],
          };
        if (finished) return { content: 'PARENT-DONE' };
        return {
          toolCalls: [
            told.includes(OUTER)
              ? agent({
                  subagent_type: 'general-purpose',
                  prompt: TASK,
                  run_in_background: false,
                })
              : launch,
          ],
        };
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
      await session.send('Have a helper write a file.');
    };
    const expectFile = () =>
      vi.waitFor(
        () =>
          expect(existsSync(join(scratch, 'workspace', 'agent-file'))).toBe(
            true,
          ),
        { timeout: 30_000 },
      );

    it('asks for an agent that another foreground agent started', async () => {
      await start(
        agent({
          subagent_type: 'general-purpose',
          prompt: OUTER,
          run_in_background: false,
        }),
      );
      await see(PROMPT);
      session.pressKey('\r');
      await expectFile();
      await see('PARENT-DONE');
    }, 120_000);

    it('asks for a fork that was started without run_in_background', async () => {
      await start(agent({ subagent_type: 'fork', prompt: TASK }));
      await see('PARENT-DONE');
      await see('needs approval');
      session.pressKey('\x1b[B');
      await see('▸ main');
      session.pressKey('\x1b[B');
      await see('▸ ○');
      session.pressKey('\r');
      await see(PROMPT);
      session.pressKey('\r');
      await expectFile();
      await vi.waitFor(() => expect(nextAgentRan).toBe(true), {
        timeout: 30_000,
      });
    }, 120_000);
  },
);
