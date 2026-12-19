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
  function stubAgent(stopReason) {
    const bin = join(root, `acp-agent-${stopReason}.mjs`);
    writeFileSync(
      bin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = (row) => process.stdout.write(JSON.stringify(row) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === 'session/new') {
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'stub' } });
  } else if (request.method === 'session/prompt') {
    const response = await fetch(
      process.env.OPENAI_BASE_URL + '/chat/completions',
      {
        method: 'POST',
        body: JSON.stringify({
          messages: [
            { role: 'user', content: request.params.prompt.at(-1).text },
          ],
        }),
      },
    );
    const completion = await response.json();
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: request.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: completion.choices[0].message.content,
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

  function replay(stopReason) {
    const run = spawnSync(
      process.execPath,
      [harness, '--bin', stubAgent(stopReason), '--turns', '1'],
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

  it('fails a turn that answers and then reports cancellation', () => {
    const run = replay('cancelled');
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('did not complete');
    expect(run.rows.some((row) => row.type === 'turn')).toBe(false);
  });
});
