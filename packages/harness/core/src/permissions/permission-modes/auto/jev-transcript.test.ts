import { describe, expect, it } from 'vitest';
import {
  projectFlatHistory,
  restoreFlatHistory,
  type JevHistoryEntry,
} from './jev-transcript.js';

// Existing approval-view inputs only, not original tool output or external fixtures.
const call = (
  id: string,
  input: unknown = { command: 'pwd' },
  name = 'Bash',
) => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name, input }],
});
const result = (
  id: string,
  input: unknown = { command: 'pwd' },
  name = 'Bash',
  outcome = 'ok',
) => ({
  role: 'tool',
  content: [{ type: 'outcome', id, name, input, resultInfo: { outcome } }],
});

function project(history: unknown) {
  const p = projectFlatHistory(history);
  expect(p.supported).toBe(true);
  if (!p.supported) throw new Error('Unsupported test fixture');
  expect(restoreFlatHistory(p.history, p.trace)).toEqual(history);
  return p;
}

describe('projectFlatHistory / restoreFlatHistory', () => {
  it('preserves every source, proposal and host answer field, roles, boundaries and order', () => {
    const original = [
      { role: 'user', content: [] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'real user consent' },
          {
            type: 'text',
            text: 'summary evidence',
            source: { kind: 'compact-summary' },
          },
          {
            type: 'text',
            text: 'agent notification',
            source: { kind: 'non-user', origin: 'delegated-agent' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'proposal', text: 'specific target proposal' }],
      },
      call(
        'host-ask',
        { questions: [{ question: 'Proceed?', options: ['yes', 'no'] }] },
        'AskUserQuestion',
      ),
      {
        role: 'user',
        content: [
          {
            type: 'user_answer',
            toolUseId: 'host-ask',
            question: 'Proceed?',
            questionContext: {
              header: 'confirm',
              multiSelect: true,
              options: [
                {
                  label: 'yes',
                  description: 'specific scope',
                  preview: 'target preview',
                },
              ],
            },
            answer: ['yes'],
            notes: 'user notes',
          },
        ],
      },
      result(
        'host-ask',
        { questions: [{ question: 'Proceed?', options: ['yes', 'no'] }] },
        'AskUserQuestion',
      ),
    ];
    const p = project(original);
    expect(p.history).toEqual([
      { user: 'real user consent' },
      { summary: 'summary evidence' },
      { context: 'agent notification', source: 'delegated-agent' },
      { proposal: 'specific target proposal' },
      {
        id: 1,
        tool: 'AskUserQuestion',
        input: {
          questions: [{ question: 'Proceed?', options: ['yes', 'no'] }],
        },
      },
      {
        user_answer: {
          toolUseId: 1,
          question: 'Proceed?',
          questionContext: {
            header: 'confirm',
            multiSelect: true,
            options: [
              {
                label: 'yes',
                description: 'specific scope',
                preview: 'target preview',
              },
            ],
          },
          answer: ['yes'],
          notes: 'user notes',
        },
      },
      { result_of: 1, outcome: 'ok' },
    ]);
    const traceText = JSON.stringify({
      ...p.trace,
      originalIds: [...p.trace.originalIds],
    });
    for (const payload of [
      'real user consent',
      'summary evidence',
      'agent notification',
      'target preview',
      'user notes',
      'Proceed?',
      'specific target proposal',
      'delegated-agent',
    ])
      expect(traceText).not.toContain(payload);
    expect(Object.keys(p.trace).sort()).toEqual([
      'blocks',
      'entries',
      'originalIds',
    ]);
  });

  it('merges only adjacent matching calls/outcomes, retaining interleaved results in place', () => {
    const original = [
      call('external-long-a'),
      result('external-long-a'),
      call('external-long-b', 'ls'),
      {
        role: 'assistant',
        content: [{ type: 'proposal', text: 'between call and result' }],
      },
      result('external-long-b', 'ls', 'Bash', 'error'),
    ];
    const p = project(original);
    expect(p.history).toEqual([
      { id: 1, tool: 'Bash', input: { command: 'pwd' }, outcome: 'ok' },
      { id: 2, tool: 'Bash', input: 'ls' },
      { proposal: 'between call and result' },
      { result_of: 2, outcome: 'error' },
    ]);
    expect(p).toMatchObject({ merged: 1, referenced: 1, shortenedIds: 2 });
  });

  it('the inverse actually reads changed payloads from flat events rather than a hidden backup', () => {
    const p = project([
      { role: 'user', content: [{ type: 'text', text: 'before' }] },
      call('id'),
      result('id'),
    ]);
    p.history[0] = { user: 'changed' };
    p.history[1] = {
      id: 1,
      tool: 'Bash',
      input: { command: 'changed command' },
      outcome: 'interrupted',
    };
    expect(restoreFlatHistory(p.history, p.trace)).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'changed' }] },
      call('id', { command: 'changed command' }),
      result('id', { command: 'changed command' }, 'Bash', 'interrupted'),
    ]);
  });

  it('keeps duplicate IDs and conflicting results self-contained without conflating success', () => {
    const original = [
      call('dup', 'first'),
      result('dup', 'first'),
      call('dup', 'second'),
      result('dup', 'second', 'Bash', 'error'),
    ];
    const p = project(original);
    expect(p.shortenedIds).toBe(0);
    expect(p.merged).toBe(0);
    expect(p.referenced).toBe(0);
    expect(p.history).toEqual([
      { id: 'dup', tool: 'Bash', input: 'first' },
      { result_of: 'dup', tool: 'Bash', input: 'first', outcome: 'ok' },
      { id: 'dup', tool: 'Bash', input: 'second' },
      { result_of: 'dup', tool: 'Bash', input: 'second', outcome: 'error' },
    ]);
  });

  it.each([
    [call('conflict', 'first'), result('conflict', 'different')],
    [call('conflict', 'first'), result('conflict', 'first', 'OtherTool')],
    [result('conflict'), call('conflict')],
    [result('orphan')],
  ])(
    'retains mismatched, forward and orphan outcome fields without making references',
    (...original) => {
      const p = project(original);
      expect(p.shortenedIds).toBe(0);
      expect(
        p.history.some((e) => 'result_of' in e && 'tool' in e && 'input' in e),
      ).toBe(true);
    },
  );

  it('separates numeric aliases from string IDs and allows missing call IDs', () => {
    const p = project([
      call('1'),
      result('1'),
      call('dup'),
      call('dup'),
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'Write',
            input: { content: 'whole script', path: 'script' },
          },
        ],
      },
    ]);
    expect(p.history[0]).toMatchObject({ id: 1 });
    expect(p.history[1]).toMatchObject({ id: 'dup' });
    expect(p.history[3]).not.toHaveProperty('id');
  });

  it('does not mutate frozen inputs, including long Unicode Write/Edit strings', () => {
    const long = '开头🙂\u0301' + '完整脚本'.repeat(20_000) + '结束';
    const original: JevHistoryEntry[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'Edit',
            input: {
              file_path: 'file.ts',
              old_string: long,
              new_string: long + 'new',
              replace_all: false,
            },
          },
        ],
      },
    ];
    Object.freeze(original[0].content[0]);
    Object.freeze(original[0].content);
    Object.freeze(original[0]);
    Object.freeze(original);
    const p = project(original);
    expect(p.history[0]).toMatchObject({
      input: { old_string: long, new_string: long + 'new' },
    });
  });

  it.each([
    [{ role: 'user', content: [{ type: 'image', data: 'not supported' }] }],
    [{ role: 'assistant', content: [{ type: 'text', text: 'wrong role' }] }],
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'unknown source', source: { kind: 'other' } },
        ],
      },
    ],
    [
      {
        role: 'user',
        content: [{ type: 'text', text: 'extra block field', extra: true }],
      },
    ],
    [{ role: 'user', content: [], extra: 'unknown boundary' }],
    [{ role: 'system', content: [] }],
    [
      call('id'),
      {
        role: 'tool',
        content: [
          {
            type: 'outcome',
            id: 'id',
            name: 'Bash',
            input: { command: 'pwd' },
            resultInfo: { outcome: 'ok', stdout: 'must not import raw output' },
          },
        ],
      },
    ],
    [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Bash', input: undefined }],
      },
    ],
  ])(
    'rejects unknown structures rather than silently losing fields: %#',
    (...original) => {
      expect(projectFlatHistory(original)).toEqual({ supported: false });
    },
  );

  it('round-trips empty entries and detects non-JSON cyclic inputs', () => {
    project([
      { role: 'user', content: [] },
      { role: 'assistant', content: [] },
    ]);
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    expect(projectFlatHistory([call('cycle', cycle)])).toEqual({
      supported: false,
    });
  });
});
