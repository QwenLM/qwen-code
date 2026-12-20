/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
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
  for (let i = 1; i < 12; i++) expect(grep(i, match, true)).toBeUndefined();
  for (let i = 1; i < 12; i++) expect(grep(i, match + i)).toBeUndefined();
  const actions = Array.from({ length: 11 }, (_, i) => grep(20 + i));
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
  expect(grep(31, match + ' changed')).toBeUndefined();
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
