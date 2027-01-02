/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  cleanupTmpDir,
  createTmpDir,
} from '../test-utils/file-system-test-helpers.js';
import { ReadFileTool } from '../tools/read-file.js';
import { attachToolOutputProvenance } from '../tools/tool-output-size.js';
import { StalledToolGuard } from './stalled-tool-guard.js';

function sequence(isCompleted?: () => boolean) {
  const guard = new StalledToolGuard(isCompleted);
  let serial = 0;
  return (
    name: string,
    args: Record<string, unknown>,
    output: string,
    truncated = false,
    text = '',
  ) => {
    const id = String(++serial);
    const parts = attachToolOutputProvenance(
      [{ functionResponse: { name, id, response: { output } } }],
      {
        callId: id,
        toolName: name,
        promptId: 'test',
        toolType: 'native',
        truncated,
      },
    );
    return guard.observe(
      {
        role: 'model',
        parts: [
          ...(text ? [{ text }] : []),
          { functionCall: { name, args, id } },
        ],
      },
      { role: 'user', parts },
    )?.action;
  };
}

function waitSequence() {
  const send = sequence();
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const launch = () =>
    send(
      'run_shell_command',
      { command: 'sleep 295', is_background: true },
      'Background shell started.\nid: ' + now,
    );
  const poll = (delay: number, status: string) => {
    launch();
    now += delay;
    return send('get_status', { job: 'demo' }, status);
  };
  return { send, launch, poll, elapse: (ms: number) => (now += ms), clock };
}

const FOUND = {
  name: 'grep_search',
  args: { pattern: 'rule', path: '/src' },
  output:
    'Found 1 match for pattern "rule" in path "/src":\n---\n/src/a:1: rule',
};
const EMPTY = {
  name: 'grep_search',
  args: { pattern: 'rule', path: '/skill' },
  output: 'No matches found for pattern "rule" in the workspace directory.',
};

function batchSequence() {
  const guard = new StalledToolGuard();
  let serial = 0;
  return (
    calls: Array<{
      name: string;
      args: Record<string, unknown>;
      output: string;
    }>,
  ) => {
    const round = calls.map((call) => ({ ...call, id: String(++serial) }));
    return guard.observe(
      {
        role: 'model',
        parts: round.map(({ id, name, args }) => ({
          functionCall: { id, name, args },
        })),
      },
      {
        role: 'user',
        parts: round.map(
          ({ id, name, output }) =>
            attachToolOutputProvenance(
              [{ functionResponse: { id, name, response: { output } } }],
              {
                callId: id,
                toolName: name,
                promptId: 'test',
                toolType: 'native',
              },
            )[0],
        ),
      },
    )?.action;
  };
}

it('only stops consecutive unavailable approvals for this compacted transcript', () => {
  const guard = new StalledToolGuard();
  const transcript = '/chat/current.jsonl';
  const deny = (
    args: Record<string, unknown>,
    unavailable = true,
    path?: string,
  ) => {
    const name = 'glob' in args ? 'grep_search' : 'read_file';
    const id = 'lookup';
    const parts = attachToolOutputProvenance(
      [{ functionResponse: { id, name, response: { error: 'denied' } } }],
      {
        callId: id,
        promptId: 'test',
        toolName: name,
        toolType: 'native',
        approvalRequired: unavailable ? true : undefined,
      },
    );
    const pending = { role: 'user', parts };
    const action = guard.observe(
      { role: 'model', parts: [{ functionCall: { id, name, args } }] },
      pending,
      path,
    )?.action;
    if (action === 'warn')
      expect(pending.parts.at(-1)?.text).toContain('Continue from the summary');
    return action;
  };
  const read = { file_path: transcript };
  expect(deny(read)).toBeUndefined();
  expect(deny(read, true, transcript)).toBe('warn');
  expect(deny(read, false, transcript)).toBeUndefined();
  expect(deny({ ...read, limit: 1 }, true, transcript)).toBe('warn');
  expect(
    deny({ path: '/chat', glob: '*.jsonl' }, true, transcript),
  ).toBeUndefined();
  expect(
    deny({ file_path: '/chat/other.jsonl' }, true, transcript),
  ).toBeUndefined();
  expect(deny({ ...read, offset: 1 }, true, transcript)).toBe('warn');
  expect(
    deny(
      { path: '/chat', glob: 'current.jsonl', pattern: 'a' },
      true,
      transcript,
    ),
  ).toBeUndefined();
  expect(deny({ ...read, offset: 2, limit: 3 }, true, transcript)).toBe('stop');
});

it('requires every result to be a matching unavailable approval for the same live transcript', () => {
  const guard = new StalledToolGuard();
  const path = '/chat/a.jsonl';
  const send = (other = path, active = path, approval = true) => {
    const name = 'read_file';
    const calls = [active, other].map((file_path, i) => ({
      id: String(i),
      name,
      args: { file_path },
    }));
    const parts = calls.map(
      ({ id }, i) =>
        attachToolOutputProvenance(
          [{ functionResponse: { id, name, response: { error: 'denied' } } }],
          {
            callId: id,
            toolName: name,
            promptId: 'test',
            toolType: 'native',
            approvalRequired: !i || approval ? true : undefined,
          },
        )[0],
    );
    return guard.observe(
      { role: 'model', parts: calls.map((functionCall) => ({ functionCall })) },
      { role: 'user', parts },
      active,
    )?.action;
  };
  expect(send()).toBe('warn');
  expect(send('/chat/b.jsonl')).toBeUndefined();
  expect(send()).toBe('warn');
  expect(send(path, path, false)).toBeUndefined();
  expect(send()).toBe('warn');
  expect(send('/chat/child/../a.jsonl')).toBeUndefined();
  expect(send()).toBe('warn');
  expect(send()).toBeUndefined();
  expect(send('/chat/b.jsonl', '/chat/b.jsonl')).toBe('warn');
});

it('escalates narrated denied transcript lookups until a result breaks it', () => {
  const guard = new StalledToolGuard();
  const transcript = '/chat/current.jsonl';
  const id = 'lookup';
  const observe = (response: Record<string, unknown>) =>
    guard.observe(
      {
        role: 'model',
        parts: [
          { text: 'Let me check the transcript again.' },
          {
            functionCall: {
              id,
              name: 'read_file',
              args: { file_path: transcript },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: attachToolOutputProvenance(
          [{ functionResponse: { id, name: 'read_file', response } }],
          {
            callId: id,
            promptId: 'test',
            toolName: 'read_file',
            toolType: 'native',
            approvalRequired: response['error'] ? true : undefined,
          },
        ),
      },
      transcript,
    )?.action;
  // The model's own narration is neither progress nor a person's response.
  expect(observe({ error: 'denied' })).toBe('warn');
  expect(observe({ error: 'denied' })).toBeUndefined();
  expect(observe({ error: 'denied' })).toBe('stop');
  expect(
    observe({ output: 'Showing lines 1-1 of 1 total lines.\n\n---\n\nok\n' }),
  ).toBeUndefined();
  expect(observe({ error: 'denied' })).toBe('warn');
});

it('counts denied transcript rounds across aliases, batches and runtime reminders', () => {
  const guard = new StalledToolGuard();
  const transcript = '/chat/current.jsonl';
  const calls = [
    {
      id: 'r',
      name: 'read_file',
      args: { file_path: '/chat/./current.jsonl' },
    },
    {
      id: 'g',
      name: 'grep_search',
      args: { path: '/chat/', glob: 'current.jsonl', pattern: 'a' },
    },
  ];
  const last = {
    role: 'model',
    parts: calls.map((functionCall) => ({ functionCall })),
  };
  const denied = calls.flatMap(({ id, name }) =>
    attachToolOutputProvenance(
      [{ functionResponse: { id, name, response: { error: 'denied' } } }],
      {
        callId: id,
        promptId: 'p',
        toolName: name,
        toolType: 'native',
        approvalRequired: true,
      },
    ),
  );
  const reminder = {
    text: '<system-reminder>unfinished todo</system-reminder>',
  };
  const round = (runtime = true, results = denied) => {
    const pending = { role: 'user', parts: [...results, reminder] };
    const action = guard.observe(last, pending, transcript, runtime)?.action;
    expect(pending.parts).toContain(reminder);
    return action;
  };
  expect(round()).toBe('warn');
  // Identical text from the caller still interrupts the sequence.
  expect(round(false)).toBeUndefined();
  expect(round()).toBe('warn');
  const success = {
    functionResponse: {
      id: 'g',
      name: 'grep_search',
      response: { output: 'found' },
    },
  };
  expect(round(true, [denied[0], success])).toBeUndefined();
  expect(round()).toBe('warn');
  expect(round(true, [...denied].reverse())).toBeUndefined();
  expect(round()).toBe('stop');
});

it('only counts growing limits for the same complete search', () => {
  const send = sequence();
  const match = 'Found 1 match for pattern "log" in /src:\n---\na.ts:4: log()';
  const grep = (limit: number, output = match, truncated = false) =>
    send(
      'grep_search',
      { pattern: 'log', path: '/src', limit },
      output,
      truncated,
    );
  for (let i = 1; i < 12; i++)
    expect(grep(i, match + '\n---\n[1 line truncated] ...')).toBeUndefined();
  for (let i = 1; i < 12; i++)
    expect(
      grep(i, match + '\n---\n[Search did not complete: partial results.]'),
    ).toBeUndefined();
  for (let i = 1; i < 12; i++) expect(grep(i, match, true)).toBeUndefined();
  for (let i = 1; i < 12; i++) expect(grep(i, match + i)).toBeUndefined();
  const actions = Array.from({ length: 11 }, (_, i) => grep(20 + i));
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
  expect(grep(31, match + ' changed')).toBeUndefined();
});

it('counts a complete search whose matches quote the renderer notices', () => {
  // A matched source line can end with either notice verbatim, so only the
  // renderer's own trailing notice may discard a search as incomplete.
  const truncated = '/src/a:1: [1 line truncated] ...';
  const incomplete = '/src/a:2: [Search did not complete: partial results.]';
  const cycle = (body: string, tail = '', cut = false) => {
    const send = sequence();
    const output =
      'Found 2 matches for pattern "notice" in path "/src":\n---\n' +
      body +
      tail;
    return Array.from({ length: 11 }, () =>
      send('grep_search', { pattern: 'notice', path: '/src' }, output, cut),
    ).filter(Boolean);
  };
  const escalated = ['warn', 'compact', 'stop'];
  expect(cycle(`${truncated}\n${incomplete}`)).toEqual(escalated);
  expect(cycle(`${incomplete}\n${truncated}`)).toEqual(escalated);
  expect(cycle(truncated, '\n---\n[1 line truncated] ...')).toEqual([]);
  expect(
    cycle(`${incomplete}\n/src/a:3: example ... [1 line truncated] ...`),
  ).toEqual(escalated);
  // grep's mid-line character cut quotes that same tail, so only the producer's
  // own truncated flag can discard the search.
  expect(
    cycle('File: /src/a.ts\nL1: example...', ' [1 line truncated] ...', true),
  ).toEqual([]);
});

it('bounds the alternating search cycle in #21548 without treating failures alone as repetition', () => {
  const send = sequence();
  const missing =
    'Search did not complete for pattern "rule" in path "missing". No valid matches were returned.';
  const empty =
    'No matches found for pattern "rule" in the workspace directory.';
  const grep = (path: string, glob: string, output: string) =>
    send('grep_search', { pattern: 'rule', path, glob }, output);
  for (let i = 0; i < 12; i++)
    expect(grep('/missing', '*', missing)).toBeUndefined();
  const cycle = (glob: string, line: string) => [
    grep(
      '/src',
      glob,
      `Found 1 match for pattern "rule" in path "/src" (filter: "${glob}"):\n---\n/src/a:1: ${line}`,
    ),
    grep('/skill', glob, empty),
    grep('/memory', glob, missing),
    grep('/memories', glob, missing),
  ];
  for (let i = 0; i < 5; i++)
    expect(cycle('*', String(i)).filter(Boolean)).toEqual([]);
  const actions = ['*.md', '*', '**/*'].flatMap((glob) => cycle(glob, 'rule'));
  expect(actions.indexOf('warn')).toBe(6);
  expect(actions.indexOf('compact')).toBe(8);
  expect(actions.indexOf('stop')).toBe(10);
  expect(cycle('**/*', 'new match')[0]).toBeUndefined();
});

it.each(['ripgrep', 'grouped'])(
  'ignores %s result order but keeps each matching line with its file',
  (format) => {
    const send = sequence();
    const grep = (reverse: boolean, swapFiles: boolean) => {
      const hits = ['a', 'b'].map((file, i) => {
        const text = 'rule ' + (swapFiles ? 1 - i : i);
        return format === 'ripgrep'
          ? `/src/${file}:4:${text}`
          : `File: /src/${file}\nL4: ${text}\n---`;
      });
      if (reverse) hits.reverse();
      return send(
        'grep_search',
        { pattern: 'rule', path: '/src' },
        'Found 2 matches for pattern "rule" in path "/src":\n---\n' +
          hits.join('\n'),
      );
    };
    for (let i = 0; i < 12; i++)
      expect(grep(false, i % 2 === 0)).toBeUndefined();
    const actions = Array.from({ length: 10 }, (_, i) =>
      grep(i % 2 === 0, false),
    );
    expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
  },
);

it('escalates an unchanged search batch whose response order alternates', () => {
  const send = batchSequence();
  // The same two results keep coming back; only their order changes, so the
  // positive search still separates one empty result from the next.
  const actions = Array.from({ length: 11 }, (_, i) =>
    send(i % 2 ? [EMPTY, FOUND] : [FOUND, EMPTY]),
  );
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
});

it('bounds an empty search alternating with a mixed batch in either order', () => {
  for (const mixed of [
    [EMPTY, FOUND],
    [FOUND, EMPTY],
  ]) {
    const send = batchSequence();
    // The mixed batch's positive result also separates the empty-only batch's
    // result from its own, so neither order may clear the streak.
    const actions = Array.from({ length: 12 }, (_, i) =>
      send(i % 2 ? mixed : [EMPTY]),
    );
    expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
  }
});

it('bounds rapid empty retries after a hit but allows new filters and paced polling', () => {
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const retry = (gap: number, vary: boolean) => {
      const send = batchSequence();
      send([FOUND]);
      return Array.from({ length: 11 }, (_, i) => {
        now += gap;
        const args = {
          ...FOUND.args,
          glob: vary ? '*.' + i : '*.txt',
          limit: 10 + i,
        };
        return send([{ ...EMPTY, args }]);
      }).filter(Boolean);
    };
    expect(retry(100, false)).toEqual(['warn', 'compact', 'stop']);
    expect(retry(100, true)).toEqual([]);
    expect(retry(10_000, false)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it('allows one search to alternate between hits and no matches as files change', () => {
  const send = batchSequence();
  for (let i = 0; i < 14; i++) {
    expect(
      send([{ ...FOUND, output: i % 2 ? EMPTY.output : FOUND.output }]),
    ).toBeUndefined();
  }
});

it('allows a changing filter whose results alternate as the file changes', () => {
  const send = batchSequence();
  // A fresh glob each round over one target while that file alternates, so
  // every result differs from the latest batch on it and none is its baseline.
  const actions = Array.from({ length: 14 }, (_, i) =>
    send([
      {
        name: 'grep_search',
        args: { pattern: 'rule', path: '/src', glob: '*'.repeat(i + 1) },
        output: i % 2 ? EMPTY.output : FOUND.output,
      },
    ]),
  );
  expect(actions.filter(Boolean)).toEqual([]);
});

it.each([
  { kind: 'empty', other: EMPTY.output },
  { kind: 'different match', other: FOUND.output },
])('bounds stable filters with a $kind alongside another hit', ({ other }) => {
  const send = batchSequence();
  const filtered = (glob: string, output: string) => ({
    name: 'grep_search',
    args: { pattern: 'rule', path: '/src', glob },
    output,
  });
  // Both filters keep returning their own unchanged outcome, so neither one
  // may overwrite the other's comparison baseline.
  const batch = [
    filtered(
      '*.ts',
      'Found 1 match for pattern "rule" in path "/src" (filter: "*.ts"):\n---\n/src/a.ts:1: rule',
    ),
    filtered('*.md', other),
  ];
  const actions = Array.from({ length: 11 }, () => send(batch));
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
});

it('bounds changing filters whose own distinct matches never change', () => {
  const filtered = (glob: string, file: string, line: string) => ({
    name: 'grep_search',
    args: { pattern: 'rule', path: '/src', glob },
    output: `Found 1 match for pattern "rule" in path "/src" (filter: "${glob}"):\n---\n/src/${file}:1: ${line}`,
  });
  // Each filter keeps returning its own unchanged hits under a fresh glob, so
  // neither result may become the other's comparison baseline.
  const batch = (wide: string, line: string, reverse: boolean) => {
    const calls = [
      filtered('*.ts' + wide, 'a.ts', line),
      filtered('*.md' + wide, 'b.md', line),
    ];
    return reverse ? calls.reverse() : calls;
  };
  for (const reverse of [false, true]) {
    const stable = batchSequence();
    const actions = Array.from({ length: 11 }, (_, i) =>
      stable(batch('*'.repeat(i), 'rule', reverse)),
    );
    expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
  }
  const changed = batchSequence();
  const progressing = Array.from({ length: 12 }, (_, i) =>
    changed(batch('*'.repeat(i), 'rule ' + i, false)),
  );
  expect(progressing.filter(Boolean)).toEqual([]);
});

it('does not reset a redundant lookup streak by switching between reads and searches', () => {
  const send = sequence();
  const actions = Array.from({ length: 12 }, (_, i) =>
    i % 2
      ? send(
          'read_file',
          { file_path: i % 4 === 1 ? '/src/./a' : '/src/a' },
          'same',
        )
      : send(
          'grep_search',
          { pattern: 'same' },
          'Found 1 match for pattern "same" in the workspace directory:\n---\n/src/a:1: same',
        ),
  );
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
});

it('allows pagination and changes at already covered positions', () => {
  const send = sequence();
  for (let i = 0; i < 14; i++) {
    for (const offset of [i, 0]) {
      expect(
        send(
          'read_file',
          { file_path: '/a', offset, limit: 1 },
          'Showing lines ' +
            (offset + 1) +
            '-' +
            (offset + 1) +
            ' of 30 total lines.\n\n---\n\n' +
            i,
        ),
      ).toBeUndefined();
    }
  }
});

it('escalates repeated reads at a nonzero offset with a continuation hint', async () => {
  const dir = await createTmpDir({
    'page.txt': 'one\ntwo\nthird line here\nfourth line here\nfive',
  });
  onTestFinished(() => cleanupTmpDir(dir));
  const config = makeFakeConfig({
    targetDir: dir,
    cwd: dir,
    truncateToolOutputThreshold: 20,
  });
  onTestFinished(() => config.shutdown());
  const args = { file_path: join(dir, 'page.txt'), offset: 2, limit: 3 };
  const { llmContent } = await new ReadFileTool(config).buildAndExecute(
    args,
    new AbortController().signal,
  );
  if (typeof llmContent !== 'string') throw new Error('Expected a text page');
  expect(llmContent).toContain('offset=3');

  const send = sequence();
  const actions = Array.from({ length: 11 }, () =>
    send('read_file', args, llmContent, true),
  );
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
});

it('tracks the first file line at offset zero after a continuation hint', () => {
  const send = sequence();
  const read = (limit: number, page: string) =>
    send('read_file', { file_path: '/a', offset: 0, limit }, page, true);
  // Use different wording to keep the parser independent of the hint text.
  const hinted =
    'Showing lines 1-2 of at least 4 total lines. Resume at offset=1.\n\n---\n\n' +
    'first\nsec... [truncated]';
  expect(read(3, hinted)).toBeUndefined();

  // The shorter page repeats line 1 even though its header is different.
  const first = 'Showing lines 1-1 of 5 total lines.\n\n---\n\nfirst';
  const actions = Array.from({ length: 6 }, () => read(1, first));
  expect(actions.filter(Boolean)).toEqual(['warn']);
});

it('keeps earlier windows when a streaming read reports a different lower bound', () => {
  const send = sequence();
  const read = (offset: number, limit: number) => {
    const end = offset + limit;
    const body = Array.from({ length: limit }, (_, i) =>
      String(offset + i + 1),
    );
    return send(
      'read_file',
      { file_path: '/large.log', offset, limit },
      `Showing lines ${offset + 1}-${end} of at least ${end + 1} total lines.\n\n---\n\n${body.join('\n')}`,
    );
  };
  expect(read(0, 60)).toBeUndefined();
  expect(read(60, 40)).toBeUndefined();
  const actions = Array.from({ length: 10 }, (_, i) => read(10 + i, 2));
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
});

it('treats a resized file as new read evidence', () => {
  const send = sequence();
  const body = Array.from({ length: 10 }, (_, i) => 'line ' + i).join('\n');
  const window = (total: number) =>
    send(
      'read_file',
      { file_path: '/app.log', offset: 0, limit: 10 },
      `Showing lines 1-10 of ${total} total lines.\n\n---\n\n${body}`,
    );
  for (let total = 200; total < 215; total++)
    expect(window(total)).toBeUndefined();
  const whole = (count: number) =>
    send(
      'read_file',
      { file_path: '/shrinking.txt' },
      Array.from({ length: count }, (_, i) => 'line ' + i).join('\n'),
    );
  for (let count = 20; count > 8; count--) expect(whole(count)).toBeUndefined();
  // An unchanged file at a stable size still escalates.
  expect(Array.from({ length: 7 }, () => whole(8)).filter(Boolean)).toEqual([
    'warn',
  ]);
});

it('counts unchanged reads even when the assistant narrates each call', () => {
  const send = sequence();
  const args = { file_path: '/src/app.ts', offset: 5, limit: 2 };
  const hit =
    'Wasted call — file src/app.ts unchanged since it was last read in this conversation.';
  const read = (output: string, i: number) =>
    send('read_file', args, output, output !== hit, `Checking again (${i}).`);
  const window = 'Showing lines 6-7 of 20 total lines.\n\n---\n\na\nb';
  expect(read(window, 0)).toBeUndefined();
  for (let i = 1; i <= 5; i++) expect(read(hit, i)).toBeUndefined();
  expect(read(window + ' changed', 6)).toBeUndefined();
  for (let i = 7; i <= 11; i++) expect(read(hit, i)).toBeUndefined();
  expect(read(hit, 12)).toBe('warn');
  expect(read(hit, 13)).toBeUndefined();
  expect(read(hit, 14)).toBe('compact');
  expect(read(window + ' changed', 15)).toBeUndefined();
  expect(read(hit, 16)).toBe('stop');
});

it('still resets a read streak on a narrated search', () => {
  const send = sequence();
  const read = () => send('read_file', { file_path: '/app.ts' }, 'line');
  for (let i = 0; i < 6; i++) expect(read()).toBeUndefined();
  expect(
    send(FOUND.name, FOUND.args, FOUND.output, false, 'Checking usage.'),
  ).toBeUndefined();
  for (let i = 0; i < 6; i++) expect(read()).toBeUndefined();
  expect(read()).toBe('warn');
});

it('escalates repeated unchanged-read placeholders for full and ranged reads', () => {
  const placeholder =
    'Wasted call — file src/app.ts unchanged since it was last read in this conversation. ' +
    'Refer to that earlier content instead. If you cannot retrieve it (e.g. after context compaction) ' +
    'or suspect the file was modified outside the read/edit tools, re-read with a different offset/limit.';
  const ranged = sequence();
  const window =
    'Showing lines 537-546 of 901 total lines.\n\n---\n\n' +
    Array.from({ length: 10 }, (_, i) => 'line ' + (537 + i)).join('\n');
  expect(
    ranged(
      'read_file',
      { file_path: '/src/app.ts', offset: 536, limit: 10 },
      window,
      true,
    ),
  ).toBeUndefined();
  // Simulate cache hits before compaction, a post-compaction cache-miss return of
  // the same lines, and a subsequent cache hit.
  const rangedActions = [
    ...Array.from({ length: 8 }, () =>
      ranged(
        'read_file',
        { file_path: '/src/app.ts', offset: 536, limit: 10 },
        placeholder,
      ),
    ),
    ranged(
      'read_file',
      { file_path: '/src/app.ts', offset: 536, limit: 10 },
      window,
      true,
    ),
    ranged(
      'read_file',
      { file_path: '/src/app.ts', offset: 536, limit: 10 },
      placeholder,
    ),
  ];
  expect(rangedActions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);

  const full = sequence();
  expect(
    full('read_file', { file_path: '/src/app.ts' }, 'const x = 1;'),
  ).toBeUndefined();
  const fullActions = Array.from({ length: 10 }, () =>
    full('read_file', { file_path: '/src/app.ts' }, placeholder),
  );
  expect(fullActions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
});

it('breaks an unchanged-read placeholder streak on new lines and ignores truncated or multi-line files', () => {
  const placeholder =
    'Wasted call — file src/app.ts unchanged since it was last read in this conversation. ' +
    'Refer to that earlier content instead.';
  const send = sequence();
  // Truncated output matching the placeholder text is not treated as a cache hit.
  for (let i = 0; i < 12; i++) {
    expect(
      send('read_file', { file_path: '/src/app.ts' }, placeholder, true),
    ).toBeUndefined();
  }
  // A multi-line file quoting the placeholder on line 1 is treated as normal content.
  const doc = `${placeholder}\nsecond line`;
  expect(
    send('read_file', { file_path: '/docs/note.md' }, doc),
  ).toBeUndefined();
  expect(
    Array.from({ length: 6 }, () =>
      send('read_file', { file_path: '/docs/note.md' }, doc),
    ).filter(Boolean),
  ).toEqual(['warn']);

  // Reading a new unread range breaks a placeholder streak.
  const batch = batchSequence();
  const seenRange = {
    name: 'read_file',
    args: { file_path: '/src/app.ts', offset: 0, limit: 2 },
    output: 'Showing lines 1-2 of 20 total lines.\n\n---\n\nline 1\nline 2',
  };
  const stub = {
    name: 'read_file',
    args: { file_path: '/src/app.ts', offset: 0, limit: 2 },
    output: placeholder,
  };
  expect(batch([seenRange])).toBeUndefined();
  for (let i = 0; i < 5; i++) expect(batch([stub])).toBeUndefined();
  expect(
    batch([
      stub,
      {
        name: 'read_file',
        args: { file_path: '/src/app.ts', offset: 2, limit: 2 },
        output: 'Showing lines 3-4 of 20 total lines.\n\n---\n\nline 3\nline 4',
      },
    ]),
  ).toBeUndefined();
  // Combining a placeholder with an already-seen read or repeated search still escalates.
  expect(batch([FOUND])).toBeUndefined();
  const mixedActions = Array.from({ length: 10 }, () => batch([stub, FOUND]));
  expect(mixedActions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
});

it('recognizes immediate background waits with fresh IDs and allows paced checks', () => {
  const { poll, clock } = waitSequence();
  try {
    for (let i = 0; i < 12; i++)
      expect(poll(30_000, 'running')).toBeUndefined();
    for (let i = 0; i < 12; i++) expect(poll(100, 'step ' + i)).toBeUndefined();
    expect(
      Array.from({ length: 7 }, () => poll(100, 'running')).filter(Boolean),
    ).toEqual(['warn']);
    expect(poll(100, 'done')).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it('counts only rapid reads of the running sleep announced by each launch', () => {
  const { send, clock, elapse } = waitSequence();
  let serial = 0;
  const poll = (delay: number, changes: object = {}, otherFile = false) => {
    const id = `bg_${++serial}`;
    const path = `/tmp/shell-${id}.status`;
    const command = 'sleep 295';
    const description = `Background launch check ${serial}`;
    send(
      'run_shell_command',
      { command, is_background: true, description: `  ${description}  ` },
      `Background shell started.\nid: ${id}\noutput file: /tmp/shell-${id}.output\nstatus file: ${path}\n`,
    );
    elapse(delay);
    return send(
      'read_file',
      { file_path: otherFile ? '/tmp/other.status' : path },
      JSON.stringify({
        id,
        command,
        status: 'running',
        description,
        pid: serial,
        toolUseId: `call-${serial}`,
        startTime: Date.now() - delay,
        updatedAt: Date.now(),
        ...changes,
      }),
    );
  };
  try {
    for (let i = 0; i < 12; i++) expect(poll(10_000)).toBeUndefined();
    for (let i = 0; i < 12; i++) {
      elapse(5_000);
      expect(poll(5_000)).toBeUndefined();
    }
    for (let i = 0; i < 12; i++) expect(poll(100, {}, true)).toBeUndefined();
    for (let i = 0; i < 12; i++)
      expect(poll(100, { progress: i })).toBeUndefined();
    for (let i = 0; i < 8; i++)
      expect(poll(100, { description: 'phase ' + i })).toBeUndefined();
    for (let i = 0; i < 6; i++) expect(poll(100)).toBeUndefined();
    expect(poll(100, { status: 'completed' })).toBeUndefined();
    expect(Array.from({ length: 11 }, () => poll(100)).filter(Boolean)).toEqual(
      ['warn', 'compact', 'stop'],
    );
  } finally {
    clock.mockRestore();
  }
});

it('only counts fast unchanged reads after the same sleep has completed', () => {
  const { send, clock, elapse } = waitSequence();
  const path = '/tmp/shell-bg_1.status';
  const command = 'sleep 40';
  const read = (
    status: string,
    limit: number,
    truncated = false,
    text?: string,
  ) =>
    send(
      'read_file',
      { file_path: path, limit },
      JSON.stringify({ id: 'bg_1', command, status }),
      truncated,
      text,
    );
  try {
    send(
      'run_shell_command',
      { command, is_background: true },
      `Background shell started.\nid: bg_1\nstatus file: ${path}\n`,
      false,
      'I will monitor this task until it finishes.',
    );
    for (let i = 0; i < 12; i++)
      expect(read('running', i + 20)).toBeUndefined();
    expect(read('running', 20, false, 'Still running.')).toBeUndefined();
    for (let i = 0; i < 8; i++) {
      elapse(13_000);
      expect(read('running', i + 20)).toBeUndefined();
    }
    for (let i = 0; i < 12; i++) {
      elapse(10_000);
      expect(read('completed', i + 20)).toBeUndefined();
    }
    for (let i = 0; i < 5; i++)
      expect(read('completed', i + 20)).toBeUndefined();
    expect(read('completed', 25, true)).toBeUndefined();
    expect(
      Array.from({ length: 9 }, (_, i) => read('completed', i + 20)).filter(
        Boolean,
      ),
    ).toEqual(['warn', 'compact']);
    elapse(30_000);
    expect(
      send(
        'read_file',
        { file_path: path, limit: 28 },
        'Wasted call — file shell-bg_1.status unchanged since it was last read in this conversation.',
      ),
    ).toBeUndefined();
    expect(read('completed', 30)).toBe('stop');
  } finally {
    clock.mockRestore();
  }
});

it('requires a completed job and previously seen lines for status windows', () => {
  let completed = false;
  const send = sequence(() => completed);
  send(
    'run_shell_command',
    { command: 'sleep 40', is_background: true },
    'Background shell started.\nid: bg_1\nstatus file: /tmp/job.status\n',
  );
  const read = (limit: number) =>
    send(
      'read_file',
      { file_path: '/tmp/job.status', limit },
      `Showing lines 1-${limit} of 13 total lines.\n\n---\n\n` +
        ['{', '  "id": "bg_1",', '  "status": "completed",']
          .slice(0, limit)
          .join('\n'),
      true,
    );
  for (let i = 0; i < 12; i++) expect(read(2)).toBeUndefined();
  completed = true;
  for (let i = 0; i < 6; i++) expect(read(2)).toBeUndefined();
  expect(read(3)).toBeUndefined();
  for (let i = 0; i < 5; i++) expect(read(1)).toBeUndefined();
  expect(read(2)).toBe('warn');
});

it('keeps paced completed reads exempt across a coverage-cache reset', () => {
  const send = sequence(() => true);
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const path = '/tmp/job.status';
  const read = (limit: number, delay = 10_000) => {
    now += delay;
    return send(
      'read_file',
      { file_path: path, limit },
      `Showing lines 1-${limit} of 13 total lines.\n\n---\n\n` +
        ['{', '  "id": "bg_1",', '  "status": "completed",']
          .slice(0, limit)
          .join('\n'),
      true,
    );
  };
  try {
    send(
      'run_shell_command',
      { command: 'sleep 40', is_background: true },
      `Background shell started.\nid: bg_1\nstatus file: ${path}\n`,
    );
    // The weighted charge is text plus path plus 64 per line, so eight
    // 250,000-character reads cross the 2,000,000-character bound.
    const filler = 'x'.repeat(250_000);
    for (let i = 0; i < 8; i++)
      expect(
        send('read_file', { file_path: `/f${i}` }, filler),
      ).toBeUndefined();
    for (let i = 0; i < 12; i++) expect(read(3)).toBeUndefined();
    // The exemption comes from the pacing, not from a disarmed detector.
    expect(Array.from({ length: 9 }, () => read(3, 0)).filter(Boolean)).toEqual(
      ['warn', 'compact'],
    );
    expect(read(3, 0)).toBe('stop');
  } finally {
    clock.mockRestore();
  }
});

it('leaves a productive shell command after a rapid wait alone', () => {
  const { send, launch, elapse, clock } = waitSequence();
  try {
    const actions = Array.from({ length: 12 }, () => {
      launch();
      elapse(100);
      return send('run_shell_command', { command: 'node next.js' }, 'success');
    });
    expect(actions.filter(Boolean)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it('does not carry a read streak across a background launch', () => {
  const { send, launch, elapse, clock } = waitSequence();
  try {
    const read = () =>
      send(
        'read_file',
        { file_path: '/a', offset: 0, limit: 1 },
        'Showing lines 1-1 of 30 total lines.\n\n---\n\nsame',
      );
    expect(read()).toBeUndefined();
    const actions = Array.from({ length: 12 }, () => {
      launch();
      elapse(100);
      return read();
    });
    expect(actions.filter(Boolean)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it('stops an unchanged wait loop even when the forced summary is slow', () => {
  const { poll, elapse, clock } = waitSequence();
  try {
    expect(
      Array.from({ length: 9 }, () => poll(100, 'running')).filter(Boolean),
    ).toEqual(['warn', 'compact']);
    elapse(30_000);
    expect(poll(100, 'running')).toBeUndefined();
    expect(poll(100, 'running')).toBe('stop');
  } finally {
    clock.mockRestore();
  }
});
