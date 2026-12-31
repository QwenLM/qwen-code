/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  parseBatch,
  runBatch,
  parseTask,
  prepare,
  runSession,
  collect,
} from '../managed-dogfood.mjs';

import { summary, modelDuration, observe } from '../managed-dogfood-record.mjs';

function directoryAlias(dir) {
  const alias = path.join(path.dirname(dir), path.basename(dir).toUpperCase());
  if (!fs.existsSync(alias)) fs.symlinkSync(dir, alias, 'junction');
  return alias;
}

it('validates batch assignments before dispatch', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'd44-'));
  try {
    const a = path.join(d, 'a'),
      b = path.join(d, 'b');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const parse = (ids, roots, tasks, ...rest) =>
      parseBatch([
        '--workers',
        ids,
        '--roots',
        roots,
        '--tasks',
        tasks,
        ...rest,
      ]);
    const roots = [a, b].join(',');
    const jobs = parse(
      'A,B',
      roots,
      'review:1,verify-pr:2',
      '--round-dir',
      'round',
    );
    expect(jobs.map((j) => [j.nodeId, j.task.name, j.task.round])).toEqual([
      ['A', 'review', undefined],
      ['B', 'verify-pr', 'round'],
    ]);
    expect(() => parse('A,A', roots, 'triage:1,review:2')).toThrow();
    expect(() => parse('A,B', roots, 'triage:1')).toThrow();
    expect(() => parse('A,B', roots, 'review:1,verify-pr:2')).toThrow();
    expect(() => parse('A,B', `${a},${d}`, 'review:1,triage:2')).toThrow(
      'overlap',
    );
    expect(() => parse('A,B', `${a},${a}`, 'review:1,triage:2')).toThrow(
      'overlap',
    );
    const alias = directoryAlias(a);
    const child = path.join(alias, 'child');
    fs.mkdirSync(child);
    for (const pair of [
      [a, alias],
      [a, child],
      [child, a],
    ]) {
      expect(() => parse('A,B', pair.join(','), 'review:1,triage:2')).toThrow(
        'overlap',
      );
    }
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

it('starts both jobs and waits for the slower one even if its peer fails', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'd44-'));
  const started = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  try {
    const batch = runBatch(
      [{ nodeId: 'A' }, { nodeId: 'B' }],
      d,
      new AbortController().signal,
      async ({ nodeId }, out) => {
        started.push(nodeId);
        if (nodeId === 'A') await gate;
        fs.writeFileSync(
          path.join(out, 'run.json'),
          JSON.stringify({
            version: 1,
            nodeId,
            task: 'review',
            turn: 'passed',
            cleanup: nodeId === 'A' ? 'closed' : 'failed',
            inputTokens: 7,
          }),
        );
        if (nodeId === 'B') throw Error('close pending');
      },
    );
    expect(started).toEqual(['A', 'B']);
    expect(fs.existsSync(path.join(d, 'summary.json'))).toBe(false);
    release();
    await expect(batch).rejects.toThrow('B: close pending');
    const report = JSON.parse(
      fs.readFileSync(path.join(d, 'summary.json'), 'utf8'),
    );
    expect(report.rows.map((x) => x.worker)).toEqual(['A', 'B']);
    expect(report.totals).toMatchObject({
      runs: 2,
      inputTokens: 14,
      failures: 1,
      cleanupFailures: 1,
    });
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
const sha = 'a'.repeat(40);
const input = { skill: { name: 'review' }, text: 'test' };
afterEach(() => vi.resetAllMocks());

it.each(['0', '-1', '--publish', '1;echo', '01'])('rejects %s', (number) => {
  expect(() => parseTask(['review', number])).toThrow();
});
it('requires a round for verify-pr and rejects publishing', () => {
  expect(() => parseTask(['verify-pr', '42'])).toThrow();
  expect(() => parseTask(['triage', '42', '--publish'])).toThrow();
});

it('rejects a moving head and mismatched or linked evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd41-ut-'));
  const target = { number: 42, headRefOid: sha, baseRefOid: 'b'.repeat(40) };
  const args = parseTask(['verify-pr', '42', root]);
  const invoke = (head, base = target.baseRefOid) => {
    const read = vi
      .fn()
      .mockReturnValueOnce(JSON.stringify(target))
      .mockReturnValueOnce('diff')
      .mockReturnValueOnce(
        JSON.stringify({ headRefOid: head, baseRefOid: base }),
      );
    return prepare(args, root, read);
  };
  try {
    await expect(invoke('moved')).rejects.toThrow('changed head');
    await expect(invoke(sha, 'c'.repeat(40))).rejects.toThrow(
      'changed head/base',
    );
    const save = (pr) =>
      fs.writeFileSync(
        path.join(root, 'context.json'),
        JSON.stringify({ ...target, repo: 'QwenLM/qwen-code', pr }),
      );
    save(43);
    await expect(invoke(sha)).rejects.toThrow('mismatch');
    save(42);
    fs.symlinkSync('context.json', path.join(root, 'report.md'));
    await expect(invoke(sha)).rejects.toThrow('Invalid evidence');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function events(...items) {
  const bytes = new TextEncoder().encode(
    items
      .map(
        ([type, data, turnId = 't']) =>
          `data:${JSON.stringify({ turnId, type, data })}\r\n\r\n`,
      )
      .join(''),
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
it('rejects a truncated completion', async () => {
  await expect(
    collect(events(['turn.completed', { stopReason: 'max_tokens' }]), 't'),
  ).rejects.toThrow('Incomplete response');
});
const done = [
  'turn.completed',
  { stopReason: 'end_turn', usage: { inputTokens: 42 } },
];
const tool = (name) => [
  'item.tool_call.updated',
  { name, status: 'completed' },
];
const delta = (text) => ['item.output_text.delta', { text }];

it('keeps only final text from this turn and counts observed tools', async () => {
  const r = await collect(
    events(
      [...done, 'old'],
      delta('progress'),
      tool('skill'),
      tool('read_file'),
      ['stream.reconciled', {}, 'old'],
      ['item.reasoning.delta', { text: 'private' }],
      delta('完成'),
      done,
    ),
    't',
  );
  expect(r.text).toBe('完成');
  expect(r.tools).toHaveLength(2);
  expect(r.usage.inputTokens).toBe(42);
});

function fixture(response) {
  let status = 'running';
  return vi.fn(async (route) => {
    if (route === 'turns/cancel') status = 'cancelled';
    return {
      'sessions/create': { sessionId: 's' },
      'turns/submit': { turnId: 't' },
      'events/stream': response,
      'sessions/get': { activeTurn: { turnId: 't', status }, status: 'closed' },
    }[route];
  });
}

it('does not save a draft after the server retracts streamed text', async () => {
  const api = fixture(
    events(
      tool('skill'),
      tool('read_file'),
      delta('withdrawn'),
      ['stream.reconciled', {}],
      delta('replacement'),
      done,
    ),
  );
  const run = {};
  const save = vi.fn();
  await expect(
    runSession(api, 'w', input, new AbortController().signal, save, run),
  ).rejects.toThrow('stream.reconciled');
  expect(save).not.toHaveBeenCalled();
  expect(run).toMatchObject({
    turn: 'failed',
    errorStage: 'stream',
    cancelStatus: 'cancelled',
    cleanup: 'closed',
  });
});

it.each([
  'turn.failed',
  'turn.recovery_blocked',
  'action.updated',
  'truncated',
])('rejects %s and tries to close', async (type) => {
  const api = fixture(events([type, {}]));
  const save = vi.fn();
  await expect(
    runSession(api, 'w', input, new AbortController().signal, save),
  ).rejects.toThrow();
  expect(api).toHaveBeenCalledWith('turns/cancel', {
    sessionId: 's',
    turnId: 't',
  });
  expect(api).toHaveBeenCalledWith('sessions/close', { sessionId: 's' });
  expect(save).not.toHaveBeenCalled();
});
it('preserves failed turn usage and code without private text', async () => {
  const run = {};
  const api = fixture(
    events([
      'turn.failed',
      {
        code: 'hosted_turn_failed',
        message: 'private',
        usage: { inputTokens: 99, outputTokens: 0 },
      },
    ]),
  );
  await expect(
    runSession(api, 'w', input, new AbortController().signal, vi.fn(), run),
  ).rejects.toThrow('hosted_turn_failed');
  expect(run).toMatchObject({
    turn: 'failed',
    cleanup: 'closed',
    code: 'hosted_turn_failed',
    errorStage: 'stream',
    inputTokens: 99,
    outputTokens: 0,
  });
  expect(JSON.stringify(run)).not.toContain('private');
});

it('counts distinct tool failures and measured workspace wait only', () => {
  const r = {};
  const on = observe(r);
  for (const [status, createdAt] of [
    ['queued', 10],
    ['queued', 10],
    ['pending', 30],
    ['failed', 40],
    ['failed', 50],
  ])
    on({
      type: 'item.tool_call.updated',
      createdAt,
      data: { toolCallId: 'a', kind: 'tool_call_update', status },
    });
  expect(r).toEqual({
    workspaceWaits: 1,
    workspaceWaitMs: 20,
    toolFailures: 1,
  });
});

it('sums only matching main requests, deduplicates directories and separates cleanup errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd42-'));
  const sessionId = '33066e7a-a9c3-45be-886f-706be78d1cc8';
  try {
    const sessions = path.join(dir, 'telemetry/sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const lines = [
      { sessionId, source: 'main', durationMs: 7 },
      { sessionId, source: 'main', durationMs: 3 },
      { sessionId: 'other', source: 'main', durationMs: 4 },
      { sessionId, source: 'other', durationMs: 9 },
    ];
    fs.writeFileSync(
      path.join(sessions, sessionId + '.jsonl'),
      lines.map((line) => JSON.stringify(line)).join('\n'),
    );
    expect(modelDuration(dir, sessionId)).toBe(10);
    expect(modelDuration(undefined, sessionId)).toBeUndefined();
    fs.writeFileSync(
      path.join(dir, 'run.json'),
      JSON.stringify({
        version: 1,
        turn: 'passed',
        cleanup: 'failed',
        inputTokens: 20,
      }),
    );
    fs.writeFileSync(
      path.join(sessions, 'run.json'),
      JSON.stringify({
        version: 1,
        turn: 'not_started',
        cleanup: 'not_started',
        errorStage: 'prepare',
      }),
    );
    const { rows, totals } = summary([
      dir,
      dir,
      sessions,
      directoryAlias(sessions),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[1].modelMs).toBe('-');
    expect(totals).toEqual({
      runs: 2,
      failures: 2,
      cleanupFailures: 1,
      inputTokens: 20,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('interrupts an established stream and waits for cancellation before closing', async () => {
  const controller = new AbortController();
  const run = {};
  const save = vi.fn();
  const calls = [];
  let cancelled = false;
  const stream = new ReadableStream(
    {
      pull(c) {
        controller.abort();
        c.enqueue(
          new TextEncoder().encode(
            [tool('skill'), tool('read_file'), delta('late'), done]
              .map(
                ([type, data]) =>
                  `data:${JSON.stringify({ turnId: 't', type, data })}\n\n`,
              )
              .join(''),
          ),
        );
        c.close();
      },
    },
    { highWaterMark: 0 },
  );
  const fallback = fixture(
    new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
  );
  const api = async (route, body) => {
    calls.push(route);
    if (route === 'turns/cancel') {
      expect(body).toEqual({ sessionId: 's', turnId: 't' });
      cancelled = true;
      return { status: 'accepted' };
    }
    if (route === 'sessions/get')
      return {
        activeTurn: {
          turnId: 't',
          status: cancelled ? 'cancelled' : 'running',
        },
        status: calls.includes('sessions/close') ? 'closed' : 'active',
      };
    return fallback(route);
  };
  await expect(
    runSession(api, 'w', input, controller.signal, save, run),
  ).rejects.toThrow();
  expect(calls.slice(-5)).toEqual([
    'sessions/get',
    'turns/cancel',
    'sessions/get',
    'sessions/close',
    'sessions/get',
  ]);
  expect(run).toMatchObject({
    turn: 'interrupted',
    cancelStatus: 'cancelled',
    cleanup: 'closed',
  });
  expect(save).not.toHaveBeenCalled();
});

it('does not submit after interruption', async () => {
  const api = fixture();
  await expect(
    runSession(api, 'w', input, AbortSignal.abort(), vi.fn()),
  ).rejects.toThrow();
  expect(api.mock.calls.map((x) => x[0])).not.toContain('turns/submit');
  expect(api).toHaveBeenCalledWith('sessions/close', { sessionId: 's' });
});
it('does not accept prose as proof of skill execution', async () => {
  const api = fixture(events(delta('all done'), done));
  await expect(
    runSession(api, 'w', input, new AbortController().signal, vi.fn()),
  ).rejects.toThrow('Missing');
});
it('saves the result before surfacing a close failure', async () => {
  const impl = fixture(
    events(tool('skill'), tool('read_file'), delta('ok'), done),
  );
  const save = vi.fn();
  const api = async (route) => {
    if (route === 'sessions/close') throw Error('close failed');
    return impl(route);
  };
  const run = {};
  await expect(
    runSession(api, 'w', input, new AbortController().signal, save, run),
  ).rejects.toThrow('close failed');
  expect(run).toMatchObject({
    turn: 'passed',
    cleanup: 'failed',
    errorStage: 'cleanup',
    inputTokens: 42,
  });
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ text: 'ok', turnId: 't' }),
  );
});
