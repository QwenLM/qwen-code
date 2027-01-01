/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { initializeI18n } from '../i18n/index.js';
import { commandMetadata } from './command-metadata.js';
// Static imports run during Vitest's collect phase (avoiding test-body timeout
// on cold transform) and compile to sequential awaits in vite-node. Do not
// replace them with `Promise.all([import(...), ...])`: concurrent dynamic
// imports entering overlapping cycles in @qwen-code/qwen-code-core from
// different entry points deadlock vite-node's circular-dependency check with
// no test timeout.
import { mcpCommand } from './mcp.js';
import { backupCommand } from './backup.js';
import { memoryCommand } from './memory.js';
import { extensionsCommand } from './extensions.js';
import { authCommand } from './auth.js';
import { hooksCommand } from './hooks.js';
import { channelCommand } from '@qwen-code/serve/support/commands/channel.js';
import { boardCommand } from './board.js';
import { serveCommand } from '@qwen-code/serve/support/commands/serve.js';
import { daemonCommand } from '@qwen-code/serve/support/commands/daemon.js';
import { attachCommand } from '@qwen-code/serve/support/commands/attach.js';
import { sessionsCommand } from './sessions.js';
import { agentsCommand } from './agents.js';
import { batchCommand } from './batch.js';
import { updateCommand } from './update.js';
import { sandboxCommand } from './sandbox.js';
import { workerCommand } from './worker.js';

const expected = [
  {
    key: 'mcp',
    command: 'mcp',
    describe: 'Manage MCP servers',
    aliases: [],
  },
  {
    key: 'backup',
    command: 'backup',
    describe:
      'Back up and restore Qwen data or offline Managed H2 using a directory or OSS',
    aliases: [],
  },
  {
    key: 'memory',
    command: 'memory',
    describe: 'Preview and import external memories',
    aliases: [],
  },
  {
    key: 'extensions',
    command: 'extensions <command>',
    describe: 'Manage Qwen Code extensions.',
    aliases: [],
  },
  {
    key: 'auth',
    command: 'auth',
    describe: 'Configure authentication (removed)',
    aliases: [],
  },
  {
    key: 'hooks',
    command: 'hooks <command>',
    describe: 'List, diagnose, disable, enable and remove hooks.',
    aliases: ['hook'],
  },
  {
    key: 'channel',
    command: 'channel',
    describe: 'Manage messaging channels (Telegram, Discord, etc.)',
    aliases: [],
  },
  {
    key: 'board',
    command: 'board',
    describe: 'Share work with other agents through a board',
    aliases: [],
  },
  {
    key: 'serve',
    command: 'serve',
    describe:
      'Run Qwen Code as a local HTTP daemon (Stage 1 experimental: --http-bridge)',
    aliases: [],
  },
  {
    key: 'daemon',
    command: 'daemon',
    describe: 'Inspect and control local qwen serve daemons',
    aliases: [],
  },
  {
    key: 'attach',
    command: 'attach',
    describe: 'Attach a terminal to a running daemon session',
    aliases: [],
  },
  {
    key: 'sessions',
    command: 'sessions',
    describe: 'Manage Qwen Code sessions',
    aliases: [],
  },
  {
    key: 'agents',
    command: 'agents',
    describe: 'Session agents: join a coordinator as a runtime',
    aliases: [],
  },
  {
    key: 'batch',
    command: 'batch',
    describe: 'Run many independent requests through the DashScope Batch API',
    aliases: [],
  },
  {
    key: 'update',
    command: 'update',
    describe: 'Check for Qwen Code updates and install if available',
    aliases: [],
  },
  {
    key: 'sandbox',
    command: 'sandbox [cmd...]',
    describe:
      'Inspect tool confinement, verify it, or run one confined command',
    aliases: [],
  },
  {
    key: 'worker',
    command: 'worker <command>',
    describe: 'Connect this machine as a Personal NAT Worker',
    aliases: [],
  },
];

const originals = [
  mcpCommand,
  backupCommand,
  memoryCommand,
  extensionsCommand,
  authCommand,
  hooksCommand,
  channelCommand,
  boardCommand,
  serveCommand,
  daemonCommand,
  attachCommand,
  sessionsCommand,
  agentsCommand,
  batchCommand,
  updateCommand,
  sandboxCommand,
  workerCommand,
];

describe('top-level command metadata contract', () => {
  it('matches all original registrations and keeps update as a getter', async () => {
    await initializeI18n('en');
    expect(Object.keys(commandMetadata)).toEqual(
      expected.map((row) => row.key),
    );
    expect(
      originals.map((command, index) => ({
        key: expected[index].key,
        command: command.command,
        describe: command.describe,
        aliases: command.aliases ?? [],
      })),
    ).toEqual(expected);
    for (const [index, command] of originals.entries()) {
      const descriptor = Object.getOwnPropertyDescriptor(command, 'describe');
      if (expected[index].key === 'update') {
        expect(descriptor?.get).toBeTypeOf('function');
      } else {
        expect(descriptor?.get).toBeUndefined();
        expect(descriptor?.value).toBe(expected[index].describe);
      }
      expect(command).not.toHaveProperty('deprecated');
      expect(command).not.toHaveProperty('middlewares');
    }
  });
});
