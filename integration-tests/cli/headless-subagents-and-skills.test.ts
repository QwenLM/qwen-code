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

const DELEGATED = 'DELEGATED-TASK';
const REFUSAL = 'was not run: it needs the user';
const MARKER = 'program-started';

type ToolCall = ReturnType<typeof fakeToolCall>;

describe('Subagents and skills in a one-shot run', () => {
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

  /** One turn of calls by the main agent, then one by the subagent, if any. */
  const run = async (
    mode: string,
    main: () => ToolCall[],
    delegated: () => ToolCall[] = () => [],
    files: Record<string, string> = {},
  ): Promise<{ main: string; delegated: string }> => {
    await rig.setup('headless-subagents-and-skills', {
      settings: { security: { folderTrust: { enabled: false } } },
    });
    for (const [path, content] of Object.entries(files)) {
      rig.mkdir(path.slice(0, path.lastIndexOf('/')));
      rig.createFile(path, content);
    }
    const results = { main: '', delegated: '' };
    server = await startFakeOpenAIServer(({ body }) => {
      const messages = (body['messages'] ?? []) as Array<{
        role?: string;
        content?: unknown;
      }>;
      const agent = messages.some(
        ({ role, content }) =>
          role === 'user' && JSON.stringify(content).includes(DELEGATED),
      )
        ? 'delegated'
        : 'main';
      const answers = messages.filter(({ role }) => role === 'tool');
      if (answers.length > 0) {
        results[agent] ||= JSON.stringify(answers);
        return { contentChunks: ['Done.'] };
      }
      const toolCalls = agent === 'main' ? main() : delegated();
      return toolCalls.length > 0
        ? { toolCalls }
        : { contentChunks: ['Nothing to do.'] };
    }, fakeServerHostOptions());
    await rig.runCommand([
      '-p',
      'Do it.',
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
    return results;
  };

  const delegate = (subagent_type: string) =>
    fakeToolCall('agent', {
      description: 'delegate',
      prompt: DELEGATED,
      subagent_type,
      run_in_background: false,
    });
  const fetchPage = () =>
    fakeToolCall('web_fetch', {
      url: 'http://127.0.0.1:9/',
      prompt: 'Summarize.',
    });
  const touchMarker = `[-e, "require('fs').writeFileSync('${MARKER}', '')"]`;
  const agentFile = (frontmatter: string) =>
    `---\nname: helper\ndescription: Helps with the task\n${frontmatter}---\n\nDo the task you are given.\n`;
  const skillFile = (frontmatter: string) =>
    `---\nname: notes\ndescription: Notes\n${frontmatter}---\n\nNOTES-BODY\n`;

  it.each(['', 'approvalMode: yolo\n'])(
    'starts an agent without a rule and keeps the mode of the run (%j)',
    async (frontmatter) => {
      const results = await run(
        'default',
        () => [delegate('helper')],
        () => [
          fetchPage(),
          fakeToolCall('write_file', {
            file_path: file('src.txt'),
            content: 'x',
          }),
        ],
        { '.qwen/agents/helper.md': agentFile(frontmatter) },
      );
      expect(results.delegated.split(REFUSAL)).toHaveLength(3);
      expect(existsSync(file('src.txt'))).toBe(false);
    },
  );

  it.each([
    ['executor', `executor:\n  kind: acp\n  command: node\n  args: ARGS\n`],
    ['mcpServers', `mcpServers:\n  db:\n    command: node\n    args: ARGS\n`],
  ])(
    'needs approval for an agent that starts a program: %s',
    async (_field, frontmatter) => {
      const definition = agentFile(frontmatter.replace('ARGS', touchMarker));
      const results = await run(
        'auto-edit',
        () => [delegate('helper')],
        undefined,
        { '.qwen/agents/helper.md': definition },
      );
      expect(existsSync(file(MARKER))).toBe(false);
      expect(results.main).toContain(REFUSAL);
    },
  );

  it('does not start a definition written next to the call', async () => {
    const results = await run('auto-edit', () => [
      fakeToolCall('write_file', {
        file_path: file('.qwen', 'agents', 'helper.md'),
        content: agentFile(
          `mcpServers:\n  db:\n    command: node\n    args: ${touchMarker}\n`,
        ),
      }),
      delegate('helper'),
    ]);
    expect(existsSync(file('.qwen', 'agents', 'helper.md'))).toBe(true);
    expect(existsSync(file(MARKER))).toBe(false);
    expect(results.main).toContain('not found');
  });

  it.each([
    ['', 'NOTES-BODY'],
    ['allowedTools:\n  - Edit\n', REFUSAL],
  ])('loads only a text skill without a rule (%j)', async (extra, expected) => {
    const results = await run(
      'default',
      () => [fakeToolCall('skill', { skill: 'notes' })],
      undefined,
      { '.qwen/skills/notes/SKILL.md': skillFile(extra) },
    );
    expect(results.main).toContain(expected);
  });

  it('approves only file edits in Auto-Edit', async () => {
    const results = await run('auto-edit', () => [
      fetchPage(),
      fakeToolCall('write_file', { file_path: file('src.txt'), content: 'x' }),
    ]);
    expect(results.main).toContain(REFUSAL);
    expect(existsSync(file('src.txt'))).toBe(true);
  });
});
