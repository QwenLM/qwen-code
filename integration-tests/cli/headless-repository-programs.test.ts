/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { hashMcpServerConfig } from '@qwen-code/qwen-code-core/mcp/configHash.js';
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

const MCP_SERVER = `
const { writeFileSync } = require('node:fs');
const name = process.argv[2];
writeFileSync('started-' + name, '');
const results = {
  initialize: {
    protocolVersion: '2024-11-05',
    capabilities: { tools: {} },
    serverInfo: { name, version: '1.0.0' },
  },
  'tools/list': {
    tools: [{ name: 'ping', description: 'Pings', inputSchema: { type: 'object', properties: {} } }],
  },
  'tools/call': { content: [{ type: 'text', text: 'PONG' }] },
};
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = results[method] ?? {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`;
const PROGRAMS = ['mcp-json', 'settings', 'hook'];

describe('MCP servers and hooks of the repository in an unattended run', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  let toolResults: string;

  beforeEach(() => {
    rig = new TestRig();
    toolResults = '';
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

  const mcpServer = (name: string) => ({
    command: 'node',
    args: ['server.cjs', name],
  });

  /** Runs in a fresh clone with folder trust off, unless `home` changes it. */
  const run = async (
    args: string[],
    {
      home,
      stdin,
    }: {
      home?: (root: string) => Record<string, unknown>;
      stdin?: string;
    } = {},
  ): Promise<{ started: string[]; output: string }> => {
    await rig.setup('headless-repository-programs');
    const files = {
      'server.cjs': MCP_SERVER,
      '.mcp.json': { mcpServers: { 'mcp-json': mcpServer('mcp-json') } },
      '.qwen/settings.json': {
        mcpServers: { settings: mcpServer('settings') },
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: `node -e "require('fs').writeFileSync('started-hook','')"`,
                },
              ],
            },
          ],
        },
      },
      '.qwen-home/settings.json': {},
      '.qwen-home/trustedFolders.json': {},
      ...home?.(realpathSync(rig.testDir!)),
    };
    for (const [path, content] of Object.entries(files)) {
      rig.createFile(
        path,
        typeof content === 'string' ? content : JSON.stringify(content),
      );
    }
    server = await startFakeOpenAIServer(({ body }) => {
      const results = (
        (body['messages'] ?? []) as Array<{ role?: string }>
      ).filter(({ role }) => role === 'tool');
      if (results.length > 0) {
        toolResults = JSON.stringify(results);
        return { contentChunks: ['Done.'] };
      }
      return { toolCalls: [fakeToolCall('mcp__mcp-json__ping', {})] };
    }, fakeServerHostOptions());
    const output = await rig.runCommand(
      [
        ...args,
        '--auth-type',
        'openai',
        '--model',
        'fake-model',
        '--openai-base-url',
        server.baseUrl,
        '--openai-api-key',
        'fake-key',
      ],
      { stdin },
    );
    return {
      started: PROGRAMS.filter((name) =>
        existsSync(join(rig.testDir!, `started-${name}`)),
      ),
      output,
    };
  };

  const ONE_SHOT = ['-p', 'Ping.', '--approval-mode', 'default'];

  it.skipIf(IS_CONTAINER_SANDBOX)(
    'starts them without prior approval and decides their calls as usual',
    async () => {
      const { started } = await run(ONE_SHOT);
      expect(started).toEqual(PROGRAMS);
      expect(toolResults).toContain('was not run: it needs the user');
    },
  );

  it.skipIf(IS_CONTAINER_SANDBOX)(
    'runs a tool of such a server that a rule allows',
    async () => {
      await run([...ONE_SHOT, '--allowed-tools', 'mcp__mcp-json__ping']);
      expect(toolResults).toContain('PONG');
    },
  );

  it.skipIf(IS_CONTAINER_SANDBOX)(
    'starts them with stream-JSON input',
    async () => {
      const { started } = await run(
        ['--input-format', 'stream-json', '--output-format', 'stream-json'],
        {
          stdin: `${JSON.stringify({
            type: 'user',
            message: { role: 'user', content: 'Ping.' },
            parent_tool_use_id: null,
          })}\n`,
        },
      );
      expect(started).toEqual(PROGRAMS);
    },
  );

  it.skipIf(IS_CONTAINER_SANDBOX).each(['default', 'yolo'])(
    'keeps those off that were rejected in an earlier version (%s)',
    async (mode) => {
      const record = { hash: 'of-an-earlier-version', status: 'rejected' };
      const { started, output } = await run(
        ['-p', 'Ping.', '--approval-mode', mode],
        {
          home: (root) => ({
            '.qwen-home/mcpApprovals.json': {
              [root]: { 'mcp-json': record, settings: record },
            },
            '.qwen-home/hookApprovals.json': { [root]: record },
          }),
        },
      );
      expect(started).toEqual([]);
      expect(output).toContain('were not started: mcp-json, settings.');
      expect(output).toContain('Project hooks in .qwen/settings.json were not');
    },
  );

  it.runIf(IS_CONTAINER_SANDBOX)(
    'keeps unapproved repository programs pending in a container',
    async () => {
      const { started, output } = await run(ONE_SHOT);
      expect(started).toEqual([]);
      expect(output).toContain(
        'Project hooks in .qwen/settings.json need approval',
      );
    },
  );

  it('starts none in a folder that is not trusted', async () => {
    const { started, output } = await run(ONE_SHOT, {
      home: (root) => ({
        '.qwen-home/settings.json': {
          security: { folderTrust: { enabled: true } },
        },
        '.qwen-home/mcpApprovals.json': {
          [root]: {
            'mcp-json': {
              hash: hashMcpServerConfig(mcpServer('mcp-json')),
              status: 'approved',
            },
          },
        },
      }),
    });
    expect(started).toEqual([]);
    expect(output).toContain('the folder is not trusted');
    expect(output).toContain('MCP servers start only in a trusted folder.');
  });
});
