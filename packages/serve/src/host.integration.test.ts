/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
} from '@qwen-code/acp-bridge/externalToolGuard';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import { resetServeHost, setServeHost } from './host.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';

// Written to a temp dir, where no package resolves: plain Node, no imports.
const FAKE_ACP_CHILD = `
const readline = require('node:readline');
process.on('SIGTERM', () => process.exit(0));
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const results = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: {},
    _meta: ${JSON.stringify({
      [EXTERNAL_TOOL_GUARD_READY_META_KEY]: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
    })},
  }),
  'session/new': () => ({ sessionId: 'fake-session' }),
  'session/prompt': ({ sessionId, prompt }) => {
    const text = 'echo: ' + prompt.map((block) => block.text).join('');
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        },
      },
    });
    return { stopReason: 'end_turn' };
  },
};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  send({ id, result: results[method]?.(params) ?? {} });
}).on('close', () => process.exit(0));
`;

// Windows taskkill bypasses the fixture's SIGTERM handler and makes
// ProcessRegistry report an unclean exit during daemon shutdown.
describe.skipIf(process.platform === 'win32')('non-CLI serve host', () => {
  // Awaiting the heaviest dynamic import first, as in
  // run-qwen-serve.standby-lifecycle.test.ts.
  beforeAll(async () => {
    await import('./server.js');
  }, 120_000);

  let root: string | undefined;
  let handle: RunHandle | undefined;

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    resetServeHost();
    vi.unstubAllEnvs();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('starts the daemon, opens a session and runs a turn', async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qws-host-')));
    const workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace);
    const child = path.join(root, 'fake-acp-child.cjs');
    fs.writeFileSync(child, FAKE_ACP_CHILD);
    vi.stubEnv('QWEN_RUNTIME_DIR', root);
    vi.stubEnv('QWEN_CLI_ENTRY', child);
    setServeHost({ getVersion: async () => '0.0.0-test-host' });

    handle = await runQwenServe({
      port: 0,
      hostname: '127.0.0.1',
      mode: 'http-bridge',
      workspace,
      maxSessions: 1,
      serveWebShell: false,
    });
    await handle.runtimeReady;

    const client = new DaemonClient({ baseUrl: handle.url });
    expect((await client.capabilities()).qwenCodeVersion).toBe(
      '0.0.0-test-host',
    );

    const { sessionId } = await client.createOrAttachSession({});
    const result = await client.prompt(sessionId, {
      prompt: [{ type: 'text', text: 'hello' }],
    });
    expect(result.stopReason).toBe('end_turn');

    const texts: unknown[] = [];
    for await (const event of client.subscribeEvents(sessionId, {
      lastEventId: 0,
      signal: AbortSignal.timeout(10_000),
    })) {
      const { update } = event.data as {
        update?: { sessionUpdate?: string; content?: { text?: string } };
      };
      if (update?.sessionUpdate === 'agent_message_chunk') {
        texts.push(update.content?.text);
      }
      if (event.type === 'turn_complete') break;
    }
    expect(texts).toEqual(['echo: hello']);
  }, 60_000);
});
