/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// A local MCP server is a child process. These tests start real ones through
// the real client and transport and count the processes that are left, which
// a faked client cannot show: the process starts some way into an attempt,
// and a request that arrives before that has nothing to close yet.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import { toolsOf, world } from '../test-utils/mcp-pool-world.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-real-process-'));
const script = path.join(dir, 'server.cjs');
// Writes a file named after its pid, then answers `initialize` and
// `tools/list` after a delay and leaves when its input ends.
fs.writeFileSync(
  script,
  `const fs = require('fs');
const [, , dir, tool, delay] = process.argv;
fs.writeFileSync(dir + '/' + process.pid, tool);
let buffer = '';
process.stdin.on('data', (data) => {
  buffer += data;
  let end;
  while ((end = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const reply =
      message.method === 'initialize'
        ? { result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } }
        : message.method === 'tools/list'
          ? { result: { tools: [{ name: tool, inputSchema: { type: 'object' } }] } }
          : { error: { code: -32601, message: 'Method not found' } };
    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\\n'), +delay);
  }
});
process.stdin.on('end', () => process.exit(0));
`,
);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const started: number[] = [];
let runs = 0;

function run() {
  const pidDir = path.join(dir, String(++runs));
  fs.mkdirSync(pidDir);
  const server = (tool: string): MCPServerConfig =>
    ({
      command: process.execPath,
      args: [script, pidDir, tool, '30'],
      cwd: dir,
    }) as MCPServerConfig;
  /** The tool names of the server processes of this run that are alive. */
  const alive = () =>
    fs
      .readdirSync(pidDir)
      .filter((pid) => {
        started.push(Number(pid));
        try {
          process.kill(Number(pid), 0);
          return true;
        } catch {
          return false;
        }
      })
      .map((pid) => fs.readFileSync(path.join(pidDir, pid), 'utf8'));
  /**
   * The live processes once they are `want`, or after 5 s. `settleMs` is how
   * long a process that is still to be started gets to show up.
   */
  const aliveSettled = async (want: string[], settleMs = 300) => {
    await wait(settleMs);
    for (let i = 0; i < 100 && alive().join() !== want.join(); i++) {
      await wait(50);
    }
    return alive();
  };
  return { ...world(), server, alive, aliveSettled };
}

afterAll(() => {
  for (const pid of started) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// How long after the add the next request arrives: a number of microtasks,
// the next turn of the event loop, or milliseconds into the handshake.
const moments = [
  '0',
  '1',
  '2',
  '3',
  '4',
  '6',
  '8',
  '12',
  'turn',
  '5ms',
  '60ms',
];
const arrive = async (moment: string) => {
  if (moment === 'turn') await new Promise((resolve) => setImmediate(resolve));
  else if (moment.endsWith('ms')) await wait(parseInt(moment, 10));
  else for (let i = 0; i < Number(moment); i++) await Promise.resolve();
};

describe.skipIf(process.platform === 'win32')(
  'the process of a local MCP server',
  () => {
    it.concurrent.each(
      ['remove', 'disable', 'stop', 'replace'].flatMap((action) =>
        moments.map((moment) => [action, moment] as const),
      ),
    )(
      'is not left behind by a %s that arrives %s after the add',
      async (action, moment) => {
        const { open, close, pool, server, aliveSettled } = run();
        const session = open('s');
        const { manager, registry } = session;
        const added = manager.addRuntimeMcpServer('srv', server('old'), 'c');
        added.catch(() => {});
        await arrive(moment);
        const request =
          action === 'remove'
            ? manager.removeRuntimeMcpServer('srv', 'c')
            : action === 'disable'
              ? registry.disableMcpServer('srv')
              : action === 'stop'
                ? close(session)
                : manager.addRuntimeMcpServer('srv', server('new'), 'c');
        await Promise.allSettled([request, added]);

        const want = action === 'replace' ? ['new'] : [];
        expect(await aliveSettled(want)).toEqual(want);
        expect(toolsOf(session)).toEqual(want);

        await pool.drainAll({ timeoutMs: 3000 });
        // The pool has closed the pipes; a process needs a moment to exit.
        expect(await aliveSettled([], 0)).toEqual([]);
      },
      30_000,
    );

    it.concurrent.each([0, 5, 40])(
      'is gone when a shutdown %i ms into its start returns',
      async (ms) => {
        const { open, pool, server, alive, aliveSettled } = run();
        const added = open('s').manager.addRuntimeMcpServer(
          'srv',
          server('old'),
          'c',
        );
        added.catch(() => {});
        await wait(ms);

        await pool.drainAll({ timeoutMs: 5000 });
        const left = await aliveSettled([], 0);
        await wait(1000);

        expect([left, alive()]).toEqual([[], []]);
      },
      30_000,
    );
  },
);
