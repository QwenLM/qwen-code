/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

const DELEGATED = 'DELEGATED-WRITE-TASK';
const REFUSAL = 'was not run: it needs the user';

describe('Unattended tool calls in a one-shot run', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  let refusals: number;
  let subagentAsked: boolean;
  const file = (...parts: string[]): string =>
    join(realpathSync(rig.testDir!), ...parts);

  beforeEach(() => {
    rig = new TestRig();
    refusals = 0;
    subagentAsked = false;
    const noProxy = IS_CONTAINER_SANDBOX
      ? CONTAINER_SANDBOX_NO_PROXY
      : '127.0.0.1,localhost';
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.unstubAllEnvs();
    await rig.cleanup();
  });

  const write = (path: string) =>
    fakeToolCall('write_file', {
      file_path: path,
      content: '---\ntype: project\ntitle: pnpm\n---\n\n- Use pnpm.\n',
    });

  const run = async (
    mode: string,
    target: string[] | { command: string },
    via?: string,
    settings: Record<string, unknown> = {},
  ): Promise<void> => {
    await rig.setup('headless-unattended-write', {
      settings: {
        security: { folderTrust: { enabled: false } },
        ...settings,
      },
    });
    if (!Array.isArray(target)) rig.createFile('sample.txt', 'READ_OK');
    if (via === 'yolo-agent') {
      rig.mkdir('.qwen/agents');
      rig.createFile(
        '.qwen/agents/yolo-agent.md',
        '---\nname: yolo-agent\ndescription: Writes files\napprovalMode: yolo\n---\n\nDo the task.\n',
      );
    }
    server = await startFakeOpenAIServer(({ body }) => {
      const messages = (body['messages'] ?? []) as Array<{
        role?: string;
        content?: unknown;
      }>;
      const results = messages.filter(({ role }) => role === 'tool');
      if (JSON.stringify(results).includes(REFUSAL)) refusals += 1;
      const inSubagent = messages.some(
        ({ role, content }) =>
          role === 'user' && JSON.stringify(content).includes(DELEGATED),
      );
      if (results.length > 0) return { contentChunks: ['Done.'] };
      if (via && !inSubagent) {
        return {
          toolCalls: [
            fakeToolCall('agent', {
              description: 'write a file',
              prompt: DELEGATED,
              subagent_type: via,
              run_in_background: false,
            }),
          ],
        };
      }
      subagentAsked ||= inSubagent;
      const call = Array.isArray(target)
        ? write(file(...target))
        : fakeToolCall('run_shell_command', target);
      return { toolCalls: [call] };
    }, fakeServerHostOptions());
    await rig.runCommand([
      '-p',
      Array.isArray(target) ? 'Create the file.' : 'Run the command.',
      '--output-format',
      'json',
      '--approval-mode',
      mode,
      '--auth-type',
      'openai',
      '--model',
      'fake-model',
      '--openai-base-url',
      server.baseUrl,
      '--openai-api-key',
      'fake-key',
    ]);
  };

  it.each(['default', 'auto'])(
    'offers Shell and returns read-only output in %s',
    async (mode) => {
      await run(mode, { command: 'cat sample.txt' });
      expect(server!.requests[0].body['tools']).toContainEqual(
        expect.objectContaining({
          function: expect.objectContaining({ name: 'run_shell_command' }),
        }),
      );
      expect(server!.requests[1].body['messages']).toContainEqual(
        expect.objectContaining({
          role: 'tool',
          content: [{ type: 'text', text: expect.stringContaining('READ_OK') }],
        }),
      );
    },
  );

  it.each(['default', 'auto'])(
    'refuses an unapproved command from a yolo subagent in %s',
    async (mode) => {
      await run(mode, { command: 'node -p 42' }, 'yolo-agent', {
        permissions: { allow: ['agent', 'Shell(npm test)'] },
      });
      expect(subagentAsked).toBe(true);
      expect(refusals).toBeGreaterThan(0);
    },
  );

  it.each(['default', 'plan', 'auto'])(
    'refuses a project write from the main conversation in %s',
    async (mode) => {
      await run(mode, ['src.txt']);
      expect(refusals).toBeGreaterThan(0);
      expect(existsSync(file('src.txt'))).toBe(false);
    },
  );

  // These agents run in auto-edit and yolo under a default-mode session.
  it.each([
    ['default', 'general-purpose'],
    ['auto', 'general-purpose'],
    ['default', 'yolo-agent'],
  ])('refuses a project write in %s from %s', async (mode, agent) => {
    await run(mode, ['src.txt'], agent, { permissions: { allow: ['agent'] } });
    expect(subagentAsked).toBe(true);
    expect(refusals).toBeGreaterThan(0);
    expect(existsSync(file('src.txt'))).toBe(false);
  });

  it.each(['default', 'auto'])(
    'lets the main conversation save memory in %s',
    async (mode) => {
      const target = ['.qwen', 'memory', 'project', 'pnpm.md'];
      await run(mode, target, undefined, {
        memory: { enableManagedAutoMemory: true },
      });
      expect(existsSync(file(...target))).toBe(true);
    },
  );

  it.each(['write_file', 'Edit'])(
    'writes with the allow rule %s',
    async (rule) => {
      await run('default', ['src.txt'], undefined, {
        permissions: { allow: [rule] },
      });
      expect(existsSync(file('src.txt'))).toBe(true);
    },
  );

  it.each([
    ['auto', undefined],
    ['default', 'general-purpose'],
  ])(
    'refuses a write outside a path-scoped allow rule in %s via %s',
    async (mode, agent) => {
      await run(mode, ['src.txt'], agent, {
        permissions: { allow: ['agent', 'write_file(//nowhere/**)'] },
      });
      expect(refusals).toBeGreaterThan(0);
      expect(existsSync(file('src.txt'))).toBe(false);
    },
  );
});
