/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv[1] !== '/probe.mjs') {
  assert.equal(
    process.argv.length,
    3,
    'Pass the isolated node_modules directory',
  );
  execFileSync(
    '/usr/bin/bwrap',
    [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--ro-bind',
      '/usr',
      '/usr',
      '--ro-bind',
      '/lib',
      '/lib',
      '--ro-bind',
      '/lib64',
      '/lib64',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--tmpfs',
      '/home',
      '--ro-bind',
      process.execPath,
      '/bin/node',
      '--ro-bind',
      resolve(process.argv[2]),
      '/deps',
      '--ro-bind',
      process.argv[1],
      '/probe.mjs',
      '--chdir',
      '/home',
      '/bin/node',
      '/probe.mjs',
    ],
    { env: { PATH: '/bin:/usr/bin' }, stdio: 'inherit', timeout: 90000 },
  );
  process.exit(0);
}
assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
const codex =
  '/deps/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex';
const adapter = '/deps/@agentclientprotocol/codex-acp/dist/index.js';
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.url !== '/v1/responses') return res.writeHead(404).end();
  const continued = body.includes('continue-probe');
  if (continued) assert.ok(body.includes('probe-ok'));
  const hold = !continued && body.includes('hold-probe');
  const item = {
    type: 'message',
    role: 'assistant',
    id: continued ? 'msg_3' : hold ? 'msg_2' : 'msg_1',
    phase: 'final_answer',
    content: [],
  };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const id = continued ? 'resp_3' : hold ? 'resp_2' : 'resp_1';
  send('response.created', { response: { id } });
  send('response.output_item.added', { output_index: 0, item });
  for (const delta of ['probe', '-ok']) {
    send('response.output_text.delta', {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta,
    });
    if (hold) return;
  }
  item.content.push({ type: 'output_text', text: 'probe-ok' });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', {
    response: { id, status: 'completed', output: [item] },
  });
  res.end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

async function probe(acp, local) {
  const home = `/home/${acp ? 'acp' : 'cli'}-${local ? 'local' : 'anonymous'}`;
  const cwd = home + '/empty';
  mkdirSync(cwd, { recursive: true });
  const env = {
    PATH: '/bin:/usr/bin',
    HOME: home,
    CODEX_HOME: home + '/.codex',
    CODEX_PATH: codex,
  };
  mkdirSync(env.CODEX_HOME);
  if (local) {
    writeFileSync(
      env.CODEX_HOME + '/config.toml',
      `model = "gpt-5.4"
model_provider = "probe"
[model_providers.probe]
name = "probe"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
`,
    );
  }
  const sessionId = await run(acp, local, cwd, env);
  if (local) {
    assert.ok(sessionId);
    await run(acp, local, cwd, env, sessionId);
    if (acp) await run(acp, local, cwd, env, sessionId, true);
  }
}

async function run(acp, local, cwd, env, restore, resume = false) {
  console.log(env.HOME, resume ? 'resume' : restore ? 'restore' : 'start');
  const child = spawn(
    acp ? '/bin/node' : codex,
    acp ? [adapter] : ['app-server', '--stdio'],
    { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let seq = 0;
  function send(method, params, notification = false) {
    const id = notification ? undefined : ++seq;
    child.stdin.write(
      JSON.stringify({ jsonrpc: acp ? '2.0' : undefined, id, method, params }) +
        '\n',
    );
    return id;
  }
  async function until(match) {
    for (;;) {
      const { value, done } = await lines.next();
      assert(!done, 'unexpected EOF');
      const frame = JSON.parse(value);
      if (acp) assert.equal(frame.jsonrpc, '2.0');
      if (!frame.method) assert.ok(frame.result || frame.error);
      if (frame.error && local) assert.fail(frame.error.message);
      if (match(frame)) return frame;
    }
  }
  function request(method, params) {
    const id = send(method, params);
    return until((f) => f.id === id);
  }
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  try {
    const { result: init } = await request(
      'initialize',
      acp
        ? { protocolVersion: 1, clientCapabilities: {} }
        : {
            clientInfo: { name: 'probe', version: '1' },
            capabilities: { experimentalApi: false },
          },
    );
    if (acp) {
      assert.equal(init.protocolVersion, 1);
      assert.equal(init.agentInfo.version, '2.17.0');
      assert.equal(init.agentCapabilities.loadSession, true);
    } else {
      assert.match(init.userAgent, /0\.180\.0/);
      send('initialized', undefined, true);
      if (!local) {
        const { result } = await request('account/read', {
          refreshToken: false,
        });
        assert.equal(result.account, null);
        assert.equal(result.requiresOpenaiAuth, true);
        return;
      }
    }
    if (restore) {
      if (acp) {
        if (resume)
          assert.ok(init.agentCapabilities.sessionCapabilities.resume);
        const id = send(resume ? 'session/resume' : 'session/load', {
          sessionId: restore,
          cwd,
          mcpServers: [],
        });
        let replay = '';
        await until((f) => {
          if (
            f.params?.sessionId === restore &&
            f.params.update?.sessionUpdate === 'agent_message_chunk'
          )
            replay += f.params.update.content.text;
          return f.id === id;
        });
        assert.equal(replay, resume ? '' : 'probe-ok');
        if (resume) {
          const { result } = await request('session/prompt', {
            sessionId: restore,
            prompt: [{ type: 'text', text: 'continue-probe' }],
          });
          assert.equal(result.stopReason, 'end_turn');
        }
      } else {
        const { result } = await request('thread/resume', {
          threadId: restore,
        });
        assert.equal(result.thread.id, restore);
        assert.ok(
          result.thread.turns.some((t) =>
            t.items.some(
              (i) => i.type === 'agentMessage' && i.text === 'probe-ok',
            ),
          ),
        );
      }
      if (acp) await request('session/close', { sessionId: restore });
      return;
    }
    const start = await request(
      acp ? 'session/new' : 'thread/start',
      acp
        ? { cwd, mcpServers: [] }
        : {
            cwd,
            ephemeral: false,
            approvalPolicy: 'never',
            sandbox: 'read-only',
          },
    );
    if (!local) {
      assert.equal(start.error.code, -32000);
      assert.equal(start.error.message, 'Authentication required');
      return;
    }
    const sessionId = acp ? start.result.sessionId : start.result.thread.id;
    for (const cancel of [false, true]) {
      const input = [
        { type: 'text', text: cancel ? 'hold-probe' : 'ok-probe' },
      ];
      const id = send(
        acp ? 'session/prompt' : 'turn/start',
        acp ? { sessionId, prompt: input } : { threadId: sessionId, input },
      );
      const chunks = [];
      const itemId = cancel ? 'msg_2' : 'msg_1';
      let finalText;
      const turnId = acp
        ? undefined
        : (await until((f) => f.id === id)).result.turn.id;
      const end = await until(({ method, params: p, id: reply }) => {
        if (acp && reply === id) return true;
        if (method === 'turn/completed') {
          assert.equal(p.threadId, sessionId);
          assert.equal(p.turn.id, turnId);
          return true;
        }
        if (method === 'item/completed' && p.item.type === 'agentMessage') {
          assert.equal(p.item.id, itemId);
          assert.equal(p.item.phase, 'final_answer');
          finalText = p.item.text;
        }
        if (acp) {
          if (
            method !== 'session/update' ||
            p.update.sessionUpdate !== 'agent_message_chunk'
          )
            return false;
          assert.equal(p.sessionId, sessionId);
          assert.equal(p.update.content.type, 'text');
          if (!p.update.messageId) {
            assert.match(p.update.content.text, /^Warning: Model metadata/);
            console.log('ACP unkeyed metadata warning');
            return false;
          }
          assert.equal(p.update.messageId, itemId);
          chunks.push(p.update.content.text);
        } else {
          if (method !== 'item/agentMessage/delta') return false;
          assert.equal(p.threadId, sessionId);
          assert.equal(p.turnId, turnId);
          assert.equal(p.itemId, itemId);
          chunks.push(p.delta);
        }
        if (cancel && chunks.length === 1)
          send(
            acp ? 'session/cancel' : 'turn/interrupt',
            acp ? { sessionId } : { threadId: sessionId, turnId },
            acp,
          );
        return false;
      });
      assert.deepEqual(chunks, cancel ? ['probe'] : ['probe', '-ok']);
      if (!acp && !cancel) assert.equal(finalText, 'probe-ok');
      const status = acp ? end.result.stopReason : end.params.turn.status;
      assert.equal(
        status,
        acp
          ? cancel
            ? 'cancelled'
            : 'end_turn'
          : cancel
            ? 'interrupted'
            : 'completed',
      );
      console.log(chunks, status);
    }
    return sessionId;
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null)
      await once(child, 'exit');
    clearTimeout(timer);
    assert.equal(child.exitCode, 0);
  }
}
try {
  for (const local of [false, true])
    for (const acp of [false, true]) await probe(acp, local);
} finally {
  server.close();
  server.closeAllConnections();
}
