/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { makeRunEnvironment } from './lib.mjs';

const { values } = parseArgs({
  options: {
    bin: { type: 'string' },
    turns: { type: 'string', default: '20' },
    seconds: { type: 'string', default: '0' },
    suggestions: { type: 'boolean', default: false },
    'single-process': { type: 'boolean', default: false },
    'reply-delay-ms': { type: 'string', default: '0' },
  },
});
const turns = Number(values.turns);
const seconds = Number(values.seconds);
const delay = Number(values['reply-delay-ms']);
assert(
  values.bin && path.isAbsolute(values.bin),
  'Pass the absolute path to the installed CLI with --bin',
);
assert(
  Number.isSafeInteger(turns) &&
    turns > 0 &&
    Number.isFinite(seconds) &&
    seconds >= 0 &&
    Number.isFinite(delay) &&
    delay >= 0,
);
// Without --single-process, ps samples the launcher. Compare worker RSS only in single-process runs.
const emit = (row) => console.log(JSON.stringify(row));
function incrementalMemoryResponseKey(body) {
  if (
    !body.messages?.some(
      (message) =>
        message.role === 'system' &&
        JSON.stringify(message.content ?? '').includes(
          'incremental-memory-extractor',
        ),
    )
  )
    return undefined;
  return body.tools?.some(
    ({ function: fn }) =>
      fn?.name === 'respond_in_schema' &&
      fn.parameters?.required?.includes('keep'),
  )
    ? 'keep'
    : 'changes';
}

const calls = new Map();
let sequence = 0;
let unexpected = 0;
let cancelledSuggestions = 0;
let cancelledMemory = 0;
const server = http.createServer(async (req, res) => {
  if (
    req.method === 'GET' &&
    (req.url === '/v1/models' || req.url === '/props')
  ) {
    res.writeHead(404).end();
    return;
  }
  const id = ++sequence;
  const data = [];
  let kind = 'unknown';
  let mark;
  res.once('close', () => {
    if (res.writableFinished) return;
    if (kind === 'suggestion') cancelledSuggestions++;
    else if (kind === 'memory') cancelledMemory++;
    else unexpected++;
    emit({
      type: 'aborted',
      id,
      kind,
      mark,
      complete: req.complete,
      received: data.reduce((n, x) => n + x.length, 0),
      expected: req.headers['content-length'],
    });
  });
  try {
    for await (const chunk of req) data.push(chunk);
    const body = JSON.parse(Buffer.concat(data).toString());
    const tail = JSON.stringify(body.messages?.at(-1) ?? '').slice(-1500);
    mark = tail.match(/QWEN_REPLAY_(\d+)_END/)?.[1];
    const memoryKey = incrementalMemoryResponseKey(body);
    kind = memoryKey
      ? 'memory'
      : tail.includes('Reply with ONLY the suggestion')
        ? 'suggestion'
        : mark
          ? 'main'
          : 'other';
    if (kind === 'main') calls.set(mark, (calls.get(mark) ?? 0) + 1);
    if (delay && kind === 'suggestion') await sleep(delay);
    if (res.destroyed) return;
    const content =
      kind === 'main'
        ? 'ACK_' + mark
        : kind === 'memory'
          ? JSON.stringify({ [memoryKey]: [] })
          : 'Continue';
    const meta = {
      id: 'local-' + id,
      created: 1700000000,
      model: 'bench-model',
    };
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ...meta,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const finish of [false, true]) {
      const chunk = {
        ...meta,
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: finish ? {} : { role: 'assistant', content },
            finish_reason: finish ? 'stop' : null,
          },
        ],
      };
      res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  } catch {
    if (!req.aborted) {
      emit({
        type: 'unexpected',
        id,
        method: req.method,
        path: req.url.split('?')[0],
      });
      unexpected++;
      res.writeHead(400).end();
    }
  }
});
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-installed-acp-'));
let child;
let closed;
function stopGroup() {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const run = makeRunEnvironment({
    root,
    cold: true,
    modelServer: {
      baseUrl: () => 'http://127.0.0.1:' + server.address().port + '/v1',
    },
  });
  const settings = path.join(run.env.QWEN_HOME, 'settings.json');
  fs.writeFileSync(
    settings,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(settings, 'utf8')),
      ui: { enableFollowupSuggestions: values.suggestions },
      telemetry: { enabled: false },
    }),
  );
  fs.writeFileSync(
    path.join(run.env.QWEN_HOME, 'trustedFolders.json'),
    JSON.stringify({ [run.cwd]: 'TRUST_FOLDER' }),
  );
  child = spawn(values.bin, ['--acp'], {
    cwd: run.cwd,
    env: {
      ...run.env,
      CI: '1',
      ...(values['single-process'] ? { QWEN_CODE_NO_RELAUNCH: 'true' } : {}),
      QWEN_CODE_DISABLE_TELEMETRY: '1',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
    detached: true,
  });
  closed = once(child, 'close');
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let requestId = 0;
  let text = '';
  async function ask(method, params) {
    const id = ++requestId;
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
    );
    const timer = setTimeout(stopGroup, 60000);
    try {
      while (true) {
        const line = await lines.next();
        assert(!line.done, 'ACP ended during ' + method);
        const reply = JSON.parse(line.value);
        const u = reply.params?.update;
        if (u?.sessionUpdate === 'agent_message_chunk') text += u.content.text;
        if (reply.id === undefined) continue;
        assert.equal(reply.id, id);
        assert(!reply.error, reply.error?.message);
        return reply.result;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  await ask('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await ask('session/new', {
    cwd: run.cwd,
    mcpServers: [],
  });
  assert(sessionId);
  const start = performance.now();
  for (let turn = 1; turn <= turns; turn++) {
    const due = start + (seconds * 1000 * (turn - 1)) / Math.max(1, turns - 1);
    if (due > performance.now()) await sleep(due - performance.now());
    text = '';
    const at = performance.now();
    const result = await ask('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'QWEN_REPLAY_' + turn + '_END' }],
    });
    const ms = performance.now() - at;
    const reply = text.trim();
    assert.equal(reply, 'ACK_' + turn);
    assert.equal(
      result?.stopReason,
      'end_turn',
      'turn ' + turn + ' did not complete',
    );
    assert.equal(calls.get(String(turn)), 1);
    const rssKiB = Number(
      execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], {
        encoding: 'utf8',
      }).trim(),
    );
    assert(rssKiB > 0);
    emit({
      type: 'turn',
      turn,
      ms,
      rssKiB,
      pid: child.pid,
      reply,
      stopReason: result.stopReason,
    });
  }
  child.stdin.end();
  const timeout = setTimeout(stopGroup, 10000);
  const [code, signal] = await closed;
  clearTimeout(timeout);
  assert.equal(signal, null);
  assert.equal(code, 0);
  await new Promise((resolve) => server.close(resolve));
  emit({
    type: 'summary',
    turns,
    seconds: (performance.now() - start) / 1000,
    cancelledSuggestions,
    cancelledMemory,
    singleProcess: values['single-process'],
    unexpected,
  });
  assert.equal(unexpected, 0);
  assert.equal(calls.size, turns);
  for (const n of calls.values()) assert.equal(n, 1);
} finally {
  if (child?.pid) {
    stopGroup();
    await closed;
  }
  server.closeAllConnections();
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
}
