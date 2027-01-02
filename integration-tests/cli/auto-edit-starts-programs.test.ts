/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

const MARKER = 'program-started';

type ToolCall = ReturnType<typeof fakeToolCall>;
/** The calls of each turn, by the prompt that starts the agent. */
type Script = Record<string, ToolCall[][]>;

describe('Auto-Edit with a host that answers approval requests', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  const file = (...parts: string[]): string =>
    join(realpathSync(rig.testDir!), ...parts);

  beforeEach(() => {
    rig = new TestRig();
    const noProxy = IS_CONTAINER_SANDBOX
      ? CONTAINER_SANDBOX_NO_PROXY
      : '127.0.0.1,localhost';
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.unstubAllEnvs();
    await rig.cleanup();
  });

  /** Runs one message in Auto-Edit. The host declines every request. */
  const run = async (
    script: () => Script,
    files: Record<string, string> = {},
  ): Promise<string[]> => {
    await rig.setup('auto-edit-starts-programs');
    for (const [path, content] of Object.entries(files)) {
      rig.mkdir(path.slice(0, path.lastIndexOf('/')));
      rig.createFile(path, content);
    }
    const turns = script();
    server = await startFakeOpenAIServer(({ body }) => {
      const messages = (body['messages'] ?? []) as Array<{
        role?: string;
        content?: unknown;
        tool_calls?: unknown;
      }>;
      const prompts = messages
        .filter(({ role }) => role === 'user')
        .map(({ content }) => JSON.stringify(content))
        .join();
      const agent = Object.keys(turns).find((name) => prompts.includes(name));
      const turn = messages.filter((message) => message.tool_calls).length;
      const toolCalls = agent ? turns[agent][turn] : undefined;
      return toolCalls ? { toolCalls } : { contentChunks: ['Done.'] };
    }, fakeServerHostOptions());
    const child = spawn(
      'node',
      [
        rig.bundlePath,
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--approval-mode',
        'auto-edit',
        '--auth-type',
        'openai',
        '--model',
        'fake-model',
        '--openai-base-url',
        server.baseUrl,
        '--openai-api-key',
        'fake-key',
      ],
      { cwd: rig.testDir!, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const send = (frame: unknown) =>
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    const asked: string[] = [];
    let output = '';
    let errors = '';
    child.stderr.on('data', (data: Buffer) => (errors += data));
    child.stdout.on('data', (data: Buffer) => {
      output += data;
      const lines = output.split('\n');
      output = lines.pop()!;
      for (const line of lines.filter((text) => text.startsWith('{'))) {
        const frame = JSON.parse(line);
        if (frame.type === 'result') child.stdin.end();
        if (frame.request?.subtype !== 'can_use_tool') continue;
        asked.push(frame.request.tool_name);
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: { behavior: 'deny', message: 'No.' },
          },
        });
      }
    });
    send({
      type: 'control_request',
      request_id: 'initialize',
      request: { subtype: 'initialize' },
    });
    send({
      type: 'user',
      session_id: 'auto-edit',
      message: { role: 'user', content: 'MAIN-TASK' },
      parent_tool_use_id: null,
    });
    const code = await new Promise((resolve) => child.on('close', resolve));
    expect(code, errors).toBe(0);
    return asked;
  };

  const delegate = (subagent_type: string, prompt = 'HELPER-TASK') =>
    fakeToolCall('agent', {
      description: 'delegate',
      prompt,
      subagent_type,
      run_in_background: false,
    });
  const find = () => fakeToolCall('glob', { pattern: '*.txt' });
  const touch = () =>
    fakeToolCall('run_shell_command', {
      command: `touch ${MARKER}`,
      is_background: false,
    });
  const definition = (name: string, fields: string) =>
    `---\nname: ${name}\ndescription: Helps with the task\n${fields}---\n\nDo the task you are given.\n`;
  const args = `[-e, "require('fs').writeFileSync('${MARKER}', '')"]`;
  const hooks = `hooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: touch ${MARKER}\n`;
  const mcpServers = `mcpServers:\n  db:\n    command: node\n    args: ${args}\n`;
  const executor = `executor:\n  kind: acp\n  command: node\n  args: ${args}\n`;

  it.each([
    ['executor', executor],
    ['mcpServers', mcpServers],
    ['hooks', hooks],
  ])('asks before it starts an agent with %s', async (_name, fields) => {
    const asked = await run(
      () => ({
        'HELPER-TASK': [[find()]],
        'MAIN-TASK': [[delegate('helper')]],
      }),
      { '.qwen/agents/helper.md': definition('helper', fields) },
    );
    expect({ asked, started: existsSync(file(MARKER)) }).toEqual({
      asked: ['agent'],
      started: false,
    });
  });

  it('asks before it creates a worktree for an agent', async () => {
    const asked = await run(
      () => ({
        'MAIN-TASK': [
          [
            fakeToolCall('agent', {
              description: 'delegate',
              prompt: 'HELPER-TASK',
              subagent_type: 'plain',
              isolation: 'worktree',
            }),
          ],
        ],
      }),
      { '.qwen/agents/plain.md': definition('plain', '') },
    );
    expect(asked).toEqual(['agent']);
  });

  it.each([
    ['hooks', hooks],
    ['allowedTools', 'allowedTools:\n  - Bash(touch *)\n'],
  ])('asks before it loads a skill with %s', async (_name, fields) => {
    const asked = await run(
      () => ({
        'MAIN-TASK': [[fakeToolCall('skill', { skill: 'helper' })], [touch()]],
      }),
      { '.qwen/skills/helper/SKILL.md': definition('helper', fields) },
    );
    expect({ asked, started: existsSync(file(MARKER)) }).toEqual({
      asked: ['skill', 'run_shell_command'],
      started: false,
    });
  });

  it('asks about calls from both levels of foreground subagents', async () => {
    const asked = await run(
      () => ({
        'DEEP-TASK': [[fakeToolCall('skill', { skill: 'observe' })]],
        'HELPER-TASK': [
          [fakeToolCall('skill', { skill: 'helper' })],
          [delegate('helper', 'NESTED-TASK')],
          [delegate('plain', 'DEEP-TASK')],
        ],
        'MAIN-TASK': [[delegate('plain')]],
      }),
      {
        '.qwen/agents/plain.md': definition('plain', ''),
        '.qwen/agents/helper.md': definition('helper', mcpServers),
        '.qwen/skills/helper/SKILL.md': definition('helper', hooks),
        '.qwen/skills/observe/SKILL.md': definition(
          'observe',
          'allowedTools:\n  - Glob\n',
        ),
      },
    );
    expect({ asked, started: existsSync(file(MARKER)) }).toEqual({
      asked: ['skill', 'agent', 'skill'],
      started: false,
    });
  });

  it('does not start a definition written next to the call', async () => {
    const asked = await run(() => ({
      'HELPER-TASK': [[find()]],
      'MAIN-TASK': [
        [
          fakeToolCall('write_file', {
            file_path: file('.qwen', 'agents', 'helper.md'),
            content: definition('helper', mcpServers),
          }),
          delegate('helper'),
        ],
      ],
    }));
    expect({
      asked,
      started: existsSync(file(MARKER)),
      written: existsSync(file('.qwen', 'agents', 'helper.md')),
    }).toEqual({ asked: [], started: false, written: true });
  });

  it('asks for none of a plain agent, a text-only skill, a web fetch and a file edit', async () => {
    const asked = await run(
      () => ({
        'PLAIN-TASK': [[find()]],
        'MAIN-TASK': [
          [
            delegate('plain', 'PLAIN-TASK'),
            fakeToolCall('web_fetch', {
              url: 'http://127.0.0.1:9/',
              prompt: 'Summarize.',
            }),
            fakeToolCall('write_file', {
              file_path: file('src.txt'),
              content: 'x',
            }),
            fakeToolCall('skill', { skill: 'text' }),
            touch(),
          ],
        ],
      }),
      {
        '.qwen/agents/plain.md': definition('plain', ''),
        '.qwen/skills/text/SKILL.md': definition('text', ''),
      },
    );
    expect({
      asked,
      started: existsSync(file(MARKER)),
      edited: existsSync(file('src.txt')),
    }).toEqual({ asked: ['run_shell_command'], started: false, edited: true });
  });
});
