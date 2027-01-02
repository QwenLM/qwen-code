/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const harness = fileURLToPath(
  new URL('../startup-benchmark/installed-acp.mjs', import.meta.url),
);

// The replay harness samples RSS with `ps` and kills its process group, so it
// only runs where the installed candidate itself runs.
describe.skipIf(process.platform === 'win32')('installed-acp replay', () => {
  let root;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'qwen-installed-acp-test-'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // Stands in for the installed CLI: answers ACP over stdio and asks the
  // harness's own model server for the reply, so the harness counts the
  // request and records the answer exactly as it does for a real candidate.
  function stubAgent(
    stopReason,
    { stream = false, incrementalMemory = '' } = {},
  ) {
    const bin = join(
      root,
      `acp-agent-${stopReason}-${stream ? 'sse' : 'json'}-${incrementalMemory || 'nomem'}.mjs`,
    );
    writeFileSync(
      bin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = (row) => process.stdout.write(JSON.stringify(row) + '\\n');
const stream = ${JSON.stringify(stream)};
const incrementalMemory = ${JSON.stringify(incrementalMemory)};
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === 'session/new') {
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'stub' } });
  } else if (request.method === 'session/prompt') {
    const userText = request.params.prompt.at(-1).text;
    const response = await fetch(
      process.env.OPENAI_BASE_URL + '/chat/completions',
      {
        method: 'POST',
        body: JSON.stringify({
          stream,
          messages: [{ role: 'user', content: userText }],
        }),
      },
    );
    let text = '';
    if (stream) {
      const sse = await response.text();
      for (const line of sse.split('\\n')) {
        if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
        text += JSON.parse(line.slice(6)).choices[0].delta?.content ?? '';
      }
    } else {
      const completion = await response.json();
      text = completion.choices[0].message.content;
    }
    if (incrementalMemory) {
      const select = incrementalMemory === 'keep';
      const memResponse = await fetch(
        process.env.OPENAI_BASE_URL + '/chat/completions',
        {
          method: 'POST',
          body: JSON.stringify({
            stream: false,
            tools: [{
              type: 'function',
              function: {
                name: 'respond_in_schema',
                parameters: { type: 'object', required: [incrementalMemory] },
              },
            }],
            messages: [
              {
                role: 'system',
                content: select
                  ? 'incremental-memory-extractor. Select durable user statements conservatively.'
                  : 'incremental-memory-extractor. Return changes only.',
              },
              {
                role: 'user',
                content: JSON.stringify(select
                  ? [{ id: 1, text: userText }]
                  : { statements: [userText], existing: [] }),
              },
            ],
          }),
        },
      );
      const memBody = await memResponse.json();
      const parsed = JSON.parse(memBody.choices[0].message.content);
      if (JSON.stringify(parsed) !== JSON.stringify({ [incrementalMemory]: [] })) {
        throw new Error('Wrong response for memory ' + incrementalMemory);
      }
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: request.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text,
          },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: request.id,
      result: { stopReason: ${JSON.stringify(stopReason)} },
    });
  } else {
    send({ jsonrpc: '2.0', id: request.id, result: {} });
  }
}
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }

  function replay(stopReason, options) {
    const run = spawnSync(
      process.execPath,
      [harness, '--bin', stubAgent(stopReason, options), '--turns', '1'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    return {
      ...run,
      rows: run.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    };
  }

  it('records the reply and completion reason of each turn', () => {
    const run = replay('end_turn');
    expect(run.status, run.stderr).toBe(0);
    expect(run.rows.find((row) => row.type === 'turn')).toMatchObject({
      turn: 1,
      reply: 'ACK_1',
      stopReason: 'end_turn',
    });
  });

  it('exercises the SSE streaming branch used by the installed CLI', () => {
    const run = replay('end_turn', { stream: true });
    expect(run.status, run.stderr).toBe(0);
    expect(run.rows.find((row) => row.type === 'turn')).toMatchObject({
      turn: 1,
      reply: 'ACK_1',
      stopReason: 'end_turn',
    });
  });

  it('fails a turn that answers and then reports cancellation', () => {
    const run = replay('cancelled');
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('did not complete');
    expect(run.rows.some((row) => row.type === 'turn')).toBe(false);
  });

  it.each(['keep', 'changes'])(
    'ignores background incremental memory %s queries repeating the turn token',
    (incrementalMemory) => {
      const run = replay('end_turn', { stream: true, incrementalMemory });
      expect(run.status, run.stderr).toBe(0);
      expect(run.rows.find((row) => row.type === 'turn')).toMatchObject({
        turn: 1,
        reply: 'ACK_1',
        stopReason: 'end_turn',
      });
      expect(run.rows.find((row) => row.type === 'summary')).toMatchObject({
        turns: 1,
        unexpected: 0,
        cancelledMemory: 0,
      });
    },
  );
});
