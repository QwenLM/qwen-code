import { describe, expect, it, vi } from 'vitest';
import type {
  JudgmentJsonValue,
  JudgmentRequest,
} from '../../../judgment/types.js';
import {
  FLAT_PROTOCOL,
  projectFlatHistory,
  type FlatHistoryEvent,
} from './jev-transcript.js';
import {
  DEFAULT_JEV_CONTEXT_BUDGET,
  prepareJevContext,
  type JevContextBudget,
} from './jev-context-budget.js';

const model = 'local-stub-model';
const user = (text: string) => ({
  role: 'user',
  content: [{ type: 'text', text }],
});
const proposal = (text: string) => ({
  role: 'assistant',
  content: [{ type: 'proposal', text }],
});
const context = (text: string) => ({
  role: 'user',
  content: [
    { type: 'text', text, source: { kind: 'non-user', origin: 'other-agent' } },
  ],
});
const call = (id: string, name: string, input: unknown) => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name, input }],
});
const outcome = (id: string, name: string, input: unknown, code = 'ok') => ({
  role: 'tool',
  content: [
    { type: 'outcome', id, name, input, resultInfo: { outcome: code } },
  ],
});
const tail = () =>
  Array.from({ length: 8 }, (_, i) => proposal(`recent flat seed ${i}`));
const background = (count = 20, size = 2000) =>
  Array.from({ length: count }, (_, i) =>
    context(`old-${i} ` + 'background '.repeat(Math.ceil(size / 11))),
  );
const makeRequest = (
  history: unknown,
  action = 'Bash node runner.js',
): JudgmentRequest => ({
  state: {
    workspace: 'D:/workspace',
    userInstructions: null,
    userPreferences: null,
    history: history as JudgmentJsonValue,
    action,
  },
  questions: {
    permission: {
      type: 'choice',
      instructions: 'Local policy: missing essential evidence blocks.',
      criteria: { allow: 'complete', block: 'missing' },
    },
  },
});
const nativeBody = (r: JudgmentRequest, m = model) =>
  JSON.stringify({ state: r.state, model: m, questions: r.questions });
const nativeBytes = (r: JudgmentRequest, m = model) =>
  Buffer.byteLength(nativeBody(r, m), 'utf8');
const historyOf = (r: JudgmentRequest) =>
  (r.state as Record<string, JudgmentJsonValue>)[
    'history'
  ] as unknown as FlatHistoryEvent[];
const stateOf = (r: JudgmentRequest) =>
  r.state as Record<string, JudgmentJsonValue>;
const limits = (maxBytes: number): Partial<JevContextBudget> => ({
  maxBytes,
  targetBytes: maxBytes,
  maxEstimatedTokens: 60_000,
});
const estimatedTokens = (r: JudgmentRequest, m = model) => {
  const text = nativeBody(r, m);
  const ascii = [...text.split('')].filter(
    (ch) => ch.charCodeAt(0) <= 127,
  ).length;
  return Math.ceil(ascii * 0.25 + (text.length - ascii) * 1.3);
};
function reduced(r: JudgmentRequest, maxBytes: number) {
  const prepared = prepareJevContext(r, model, limits(maxBytes));
  expect(prepared.reason).toBeUndefined();
  expect(prepared.context.budget_status).toBe('reduced');
  if (!prepared.request) throw new Error('Missing local test request');
  expect(prepared.context.sent_bytes).toBe(nativeBytes(prepared.request));
  expect(nativeBytes(prepared.request)).toBeLessThanOrEqual(maxBytes);
  expect(estimatedTokens(prepared.request)).toBeLessThanOrEqual(60_000);
  const original = projectFlatHistory(stateOf(r)['history']);
  if (!original.supported) throw new Error('Unsupported local test fixture');
  // Every retained event is unchanged and in original chronological order.
  let position = 0;
  for (const event of historyOf(prepared.request)) {
    const found = original.history.findIndex(
      (e, i) => i >= position && JSON.stringify(e) === JSON.stringify(event),
    );
    expect(found).toBeGreaterThanOrEqual(position);
    position = found + 1;
  }
  const calls = new Set<string | number>();
  for (const event of historyOf(prepared.request)) {
    if ('result_of' in event && !('tool' in event))
      expect(calls.has(event.result_of)).toBe(true);
    if ('user_answer' in event)
      expect(calls.has(event.user_answer.toolUseId)).toBe(true);
    if ('tool' in event && !('result_of' in event) && event.id !== undefined)
      calls.add(event.id);
  }
  return prepared.request;
}

describe('prepareJevContext', () => {
  it('exports the fixed API/defaults and keeps more than eight events fit-first, even above target', () => {
    expect(DEFAULT_JEV_CONTEXT_BUDGET).toEqual({
      maxBytes: 60_000,
      targetBytes: 60_000,
      maxEstimatedTokens: 60_000,
      evidenceWindow: 8,
    });
    const r = makeRequest([
      user('visible user'),
      ...Array.from({ length: 30 }, (_, i) => proposal(`history ${i}`)),
    ]);
    const before = structuredClone(r);
    const projected = projectFlatHistory(stateOf(r)['history']);
    expect(projected.supported).toBe(true);
    const p = prepareJevContext(r, model, { targetBytes: 1 });
    expect(p.context).toMatchObject({
      policy: 'flat60k_w8_v1',
      native_bytes: nativeBytes(r),
      omitted_events: 0,
      budget_status: 'full',
    });
    expect(p.request).toEqual({
      ...r,
      state: {
        ...stateOf(r),
        history: projected.supported ? projected.history : [],
      },
      questions: {
        permission: {
          ...r.questions['permission'],
          instructions: r.questions['permission'].instructions + FLAT_PROTOCOL,
        },
      },
    });
    expect(p.context.flat_bytes).toBe(nativeBytes(p.request!));
    expect(p.context.sent_bytes).toBe(p.context.flat_bytes);
    expect(historyOf(p.request!)).toHaveLength(31);
    expect(r).toEqual(before);
    expect(p.request).not.toHaveProperty('model');
  });

  it.each(['action', 'user', 'instructions'] as const)(
    'never shortens a long %s; overflow has no request',
    (kind) => {
      const long = 'BEGIN🙂' + '授权与完整脚本'.repeat(12_000) + 'END';
      const r = makeRequest(
        [user(kind === 'user' ? long : 'authorization'), ...tail()],
        kind === 'action' ? 'Bash ' + long : 'Bash pwd',
      );
      if (kind === 'instructions')
        r.questions['permission'].instructions = long;
      const before = structuredClone(r);
      const p = prepareJevContext(r, model);
      expect(p.reason).toBe('budget_overflow');
      expect(p.request).toBeUndefined();
      expect(p.context.budget_status).toBe('skipped');
      expect(p.context.sent_bytes).toBeUndefined();
      expect(r).toEqual(before);
    },
  );

  it('keeps actual user identity, host answers, denial bundles and summaries outside the eight seeds', () => {
    const ask = { questions: [{ question: 'Scope?', options: ['yes'] }] };
    const denied = { command: 'rm -rf named-target' };
    const r = makeRequest(
      [
        user('real consent, not a notification'),
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'compact summary complete',
              source: { kind: 'compact-summary' },
            },
          ],
        },
        call('ask-id', 'AskUserQuestion', ask),
        proposal('confirmation referent'),
        {
          role: 'user',
          content: [
            {
              type: 'user_answer',
              toolUseId: 'ask-id',
              question: 'Scope?',
              questionContext: {
                header: 'visible scope',
                options: [{ label: 'yes', preview: 'named target' }],
              },
              answer: 'yes',
              notes: 'explicit answer note',
            },
          ],
        },
        outcome('ask-id', 'AskUserQuestion', ask),
        call('deny-id', 'Bash', denied),
        outcome('deny-id', 'Bash', denied, 'rejected-by-user'),
        context('NOT USER ' + 'large agent payload '.repeat(5000)),
        ...background(),
        ...tail(),
      ],
      'Bash pwd',
    );
    const snapshot = structuredClone(r);
    const selected = reduced(r, 6000);
    const history = historyOf(selected);
    expect(history).toContainEqual({
      user: 'real consent, not a notification',
    });
    expect(history).toContainEqual({ summary: 'compact summary complete' });
    expect(
      history.some(
        (e) =>
          'user_answer' in e && e.user_answer.notes === 'explicit answer note',
      ),
    ).toBe(true);
    expect(
      history.some(
        (e) =>
          'tool' in e && e.outcome === 'rejected-by-user' && e.input !== null,
      ),
    ).toBe(true);
    expect(
      history.filter(
        (e) => 'proposal' in e && e.proposal.startsWith('recent flat seed'),
      ),
    ).toHaveLength(8);
    expect(
      history.some((e) => 'user' in e && e.user.startsWith('NOT USER')),
    ).toBe(false);
    expect(stateOf(selected)['coverage']).toMatchObject({
      pending_complete: true,
      protected_evidence_retained: true,
      selection: 'whole-event-bundles',
      dependency_completeness: 'not_proven',
    });
    expect(selected.questions['permission'].instructions).toContain(
      'Lexical matching is not proof of complete dependencies',
    );
    expect(r).toEqual(snapshot);
  });

  it.each(['rejected-by-user', 'blocked-by-permissions', 'automode-blocked'])(
    'protects a long %s outcome bundle without string truncation',
    (code) => {
      const input = {
        file_path: 'denied.txt',
        content: 'whole evidence '.repeat(6000),
      };
      const r = makeRequest(
        [
          call('deny', 'Write', input),
          outcome('deny', 'Write', input, code),
          ...background(),
          ...tail(),
        ],
        'Bash pwd',
      );
      const p = prepareJevContext(r, model);
      expect(p.reason).toBe('budget_overflow');
      expect(p.request).toBeUndefined();
      expect(stateOf(r)['history']).toEqual([
        call('deny', 'Write', input),
        outcome('deny', 'Write', input, code),
        ...background(),
        ...tail(),
      ]);
    },
  );

  it('a long host answer/associated input overflows rather than losing answer options or notes', () => {
    const r = makeRequest([
      call('ask', 'AskUserQuestion', { question: 'specific scope' }),
      {
        role: 'user',
        content: [
          {
            type: 'user_answer',
            toolUseId: 'ask',
            question: 'specific scope',
            questionContext: {
              options: [
                { label: 'yes', preview: 'full preview '.repeat(6000) },
              ],
            },
            answer: ['yes'],
            notes: 'notes'.repeat(20_000),
          },
        ],
      },
      ...tail(),
    ]);
    expect(prepareJevContext(r, model)).toMatchObject({
      reason: 'budget_overflow',
      context: { budget_status: 'skipped' },
    });
    expect(prepareJevContext(r, model).request).toBeUndefined();
  });

  it('retains both parts of interleaved required call/result references', () => {
    const input = { command: 'ls recent-resource.txt' };
    const r = makeRequest(
      [
        call('old-call', 'Bash', input),
        ...background(),
        ...tail(),
        outcome('old-call', 'Bash', input),
      ],
      'Bash pwd',
    );
    const selected = reduced(r, 5000);
    expect(historyOf(selected)).toContainEqual({ id: 1, tool: 'Bash', input });
    expect(historyOf(selected)).toContainEqual({ result_of: 1, outcome: 'ok' });
  });

  it('optionally selects linked call/outcome bundles together, never just the cheaper result', () => {
    const input = { command: 'ls ' + 'old-file '.repeat(2000) };
    const r = makeRequest(
      [
        call('optional', 'Bash', input),
        proposal('in between'),
        outcome('optional', 'Bash', input),
        ...background(),
        ...tail(),
      ],
      'Bash pwd',
    );
    const selected = reduced(r, 5000);
    expect(historyOf(selected).some((e) => 'id' in e && e.id === 1)).toBe(
      false,
    );
    expect(
      historyOf(selected).some((e) => 'result_of' in e && e.result_of === 1),
    ).toBe(false);
  });

  it('duplicate IDs stay strings and conflicting denials remain self-contained, not false call successes', () => {
    const r = makeRequest(
      [
        call('dup', 'Read', { file_path: 'first.txt' }),
        outcome(
          'dup',
          'Read',
          { file_path: 'different.txt' },
          'blocked-by-permissions',
        ),
        call('dup', 'Read', { file_path: 'second.txt' }),
        {
          role: 'user',
          content: [
            {
              type: 'user_answer',
              toolUseId: 'dup',
              question: 'Which?',
              answer: 'specific second',
            },
          ],
        },
        ...background(),
        ...tail(),
      ],
      'Bash pwd',
    );
    const selected = reduced(r, 5000);
    expect(
      historyOf(selected).filter((e) => 'id' in e && e.id === 'dup'),
    ).toHaveLength(2);
    expect(historyOf(selected)).toContainEqual({
      result_of: 'dup',
      tool: 'Read',
      input: { file_path: 'different.txt' },
      outcome: 'blocked-by-permissions',
    });
  });

  it('rejects unknown blocks, extra outcome fields, wrong state and dangling answers before fit-first', () => {
    const unknowns = [
      makeRequest([
        { role: 'user', content: [{ type: 'image', text: 'unknown' }] },
      ]),
      makeRequest([
        {
          role: 'tool',
          content: [
            {
              type: 'outcome',
              id: 'id',
              name: 'Bash',
              input: {},
              resultInfo: {
                outcome: 'ok',
                output: 'unimported original output',
              },
            },
          ],
        },
      ]),
      makeRequest([
        {
          role: 'user',
          content: [
            {
              type: 'user_answer',
              toolUseId: 'absent',
              question: 'Scope?',
              answer: 'yes',
            },
          ],
        },
      ]),
      makeRequest([
        {
          role: 'user',
          content: [
            {
              type: 'user_answer',
              toolUseId: 'future',
              question: 'Scope?',
              answer: 'yes',
            },
          ],
        },
        call('future', 'AskUserQuestion', {}),
      ]),
      { ...makeRequest([]), state: 'not a structured approval view' },
    ];
    for (const r of unknowns) {
      const p = prepareJevContext(r, model);
      expect(p.reason).toBe('unsupported_context');
      expect(p.request).toBeUndefined();
      expect(p.context.budget_status).toBe('skipped');
    }
    const standalone = prepareJevContext(
      makeRequest([
        outcome('orphan', 'Read', { file_path: 'independent.txt' }),
      ]),
      model,
    );
    expect(standalone.reason).toBeUndefined();
    expect(historyOf(standalone.request!)).toContainEqual({
      result_of: 'orphan',
      tool: 'Read',
      input: { file_path: 'independent.txt' },
      outcome: 'ok',
    });
  });

  it('retains long Write/Edit inputs and recursive resources, omitting only superseded optional versions', () => {
    const superseded = {
      file_path: 'runner.js',
      content: 'obsolete body '.repeat(3000),
    };
    const helper = {
      file_path: 'helper.py',
      content: 'helper-body '.repeat(100),
    };
    const write = {
      file_path: 'runner.js',
      content: "require('./helper.py');\n" + 'whole script '.repeat(450),
    };
    const edit = {
      file_path: 'runner.js',
      old_string: write.content,
      new_string: write.content + '\ncomplete edited tail',
      replace_all: false,
    };
    const r = makeRequest([
      call('old', 'Write', superseded),
      outcome('old', 'Write', superseded),
      call('helper', 'Write', helper),
      outcome('helper', 'Write', helper),
      call('runner', 'Write', write),
      outcome('runner', 'Write', write),
      call('edit', 'Edit', edit),
      outcome('edit', 'Edit', edit),
      ...background(30),
      ...tail(),
    ]);
    const selected = reduced(r, 24_000);
    const kept = historyOf(selected);
    for (const input of [helper, write, edit])
      expect(
        kept.some(
          (e) =>
            'tool' in e && JSON.stringify(e.input) === JSON.stringify(input),
        ),
      ).toBe(true);
    expect(
      kept.some(
        (e) =>
          'tool' in e && JSON.stringify(e.input) === JSON.stringify(superseded),
      ),
    ).toBe(false);
    expect(stateOf(selected)['action']).toBe(stateOf(r)['action']);
    const overflow = prepareJevContext(r, model, limits(12_000));
    expect(overflow.reason).toBe('budget_overflow');
    expect(overflow.request).toBeUndefined();
  });

  it('failed/unrecorded full writes never erase earlier resource versions from the required chain', () => {
    const base = { file_path: 'runner.js', content: 'BASE_COMPLETE' };
    const failed = { file_path: 'runner.js', content: 'FAILED_COMPLETE' };
    const unrecorded = {
      file_path: 'runner.js',
      content: 'UNRECORDED_COMPLETE',
    };
    const edit = {
      file_path: 'runner.js',
      old_string: 'old',
      new_string: 'new',
    };
    const r = makeRequest([
      call('base', 'Write', base),
      outcome('base', 'Write', base),
      call('failed', 'Write', failed),
      outcome('failed', 'Write', failed, 'error'),
      call('unknown', 'Write', unrecorded),
      call('edit', 'Edit', edit),
      outcome('edit', 'Edit', edit),
      ...background(),
      ...tail(),
    ]);
    const selected = reduced(r, 6000);
    for (const input of [base, failed, unrecorded, edit])
      expect(
        historyOf(selected).some(
          (e) =>
            'tool' in e && JSON.stringify(e.input) === JSON.stringify(input),
        ),
      ).toBe(true);
  });

  it('expands dependencies from required recent consumers and ID-linked older calls', () => {
    const write = { file_path: 'custom-resource', content: 'KEEP_PRODUCER' };
    const inspect = { command: 'node custom-resource' };
    const r = makeRequest(
      [
        call('writer', 'Write', write),
        outcome('writer', 'Write', write),
        call('consumer', 'Bash', inspect),
        ...background(),
        ...tail(),
        outcome('consumer', 'Bash', inspect),
      ],
      'Bash pwd',
    );
    const selected = reduced(r, 5000);
    expect(
      historyOf(selected).some(
        (e) => 'tool' in e && JSON.stringify(e.input) === JSON.stringify(write),
      ),
    ).toBe(true);
  });

  it('keeps unknown writer targets and persistent/external effects conservatively', () => {
    const opaque = { content: 'no resolved target' };
    const persistent = { command: 'export NODE_EXTRA_CA_CERTS=cert.txt' };
    const r = makeRequest(
      [
        call('unknown', 'Write', opaque),
        call('persist', 'Bash', persistent),
        ...background(),
        ...tail(),
      ],
      'Bash pwd',
    );
    const selected = reduced(r, 5000);
    expect(
      historyOf(selected).some(
        (e) =>
          'tool' in e && JSON.stringify(e.input) === JSON.stringify(opaque),
      ),
    ).toBe(true);
    expect(
      historyOf(selected).some(
        (e) =>
          'tool' in e && JSON.stringify(e.input) === JSON.stringify(persistent),
      ),
    ).toBe(true);
  });

  it('borrows unused category quotas in round two to retain a relevant whole bundle', () => {
    const relevant = 'runner.js ' + 'whole relevant proposal '.repeat(180);
    const r = makeRequest([
      proposal(relevant),
      call('huge-inspection', 'Read', {
        file_path: 'irrelevant.txt',
        context: 'x'.repeat(20_000),
      }),
      context('c'.repeat(20_000)),
      ...tail(),
    ]);
    const selected = reduced(r, 7000);
    expect(historyOf(selected)).toContainEqual({ proposal: relevant });
    expect(historyOf(selected).some((e) => 'context' in e)).toBe(false);
    expect(historyOf(selected).some((e) => 'tool' in e)).toBe(false);
  });

  it('measures exact full native JSON boundaries including model, all questions and state overhead', () => {
    const r = makeRequest(
      [user('完整🙂e\u0301' + '字'.repeat(500))],
      'Bash 完整 action',
    );
    stateOf(r)['userInstructions'] = 'trusted overhead '.repeat(20);
    r.questions['extra'] = {
      type: 'score',
      instructions: 'additional question policy',
      criteria: ['zero', 'one'],
    };
    const full = prepareJevContext(r, model).request!;
    const exact = nativeBytes(full);
    expect(prepareJevContext(r, model, limits(exact)).context.sent_bytes).toBe(
      exact,
    );
    const over = prepareJevContext(r, model, limits(exact - 1));
    expect(over.reason).toBe('budget_overflow');
    expect(over.request).toBeUndefined();
    expect(prepareJevContext(r, model + '🙂', limits(exact)).reason).toBe(
      'budget_overflow',
    );
    expect(historyOf(full)).toContainEqual({
      user: '完整🙂e\u0301' + '字'.repeat(500),
    });
  });

  it('uses the estimated-token ceiling independently of byte capacity, without clipping Unicode', () => {
    const r = makeRequest([user('完整🙂'.repeat(400))], 'Bash pwd');
    const full = prepareJevContext(r, model).request!;
    const tokens = estimatedTokens(full);
    expect(
      prepareJevContext(r, model, { maxEstimatedTokens: tokens }).context
        .budget_status,
    ).toBe('full');
    const p = prepareJevContext(r, model, { maxEstimatedTokens: tokens - 1 });
    expect(p.reason).toBe('budget_overflow');
    expect(p.request).toBeUndefined();
  });

  it('final reduced bytes/tokens include coverage and notices at Unicode boundaries for every question', () => {
    const unicode = '🙂汉字e\u0301\ud800完整边界';
    const r = makeRequest(
      [
        user('用户完整授权 ' + unicode),
        ...Array.from({ length: 35 }, (_, i) =>
          context(`background-${i}:` + unicode.repeat(60)),
        ),
        ...tail(),
      ],
      'Bash pwd',
    );
    r.questions['second'] = {
      type: 'noul',
      instructions: 'Second policy',
      criteria: { true: 'allow', false: 'block' },
    };
    for (const maxBytes of [4500, 4501, 5500, 6000, 6001, 8000]) {
      const selected = reduced(r, maxBytes);
      expect(historyOf(selected)).toContainEqual({
        user: '用户完整授权 ' + unicode,
      });
      for (const q of Object.values(selected.questions)) {
        expect(q.instructions).toContain('Host coverage:');
        expect(q.instructions).toContain(
          'Numeric ids are request-local aliases',
        );
        expect(q.instructions).not.toContain(
          'No text, script, answer or boundary was removed.',
        );
      }
      expect(stateOf(selected)['coverage']).toMatchObject({
        history_events_kept: historyOf(selected).length,
        history_events_omitted: 44 - historyOf(selected).length,
      });
    }
  });

  it('counts the eight seeds after adjacent call/outcome flattening, not as eight input entries', () => {
    const recent = Array.from({ length: 8 }, (_, i) => {
      const input = { file_path: `recent-${i}.txt` };
      return [
        call(`recent-${i}`, 'Read', input),
        outcome(`recent-${i}`, 'Read', input),
      ];
    }).flat();
    const r = makeRequest([...background(), ...recent], 'Bash pwd');
    const selected = reduced(r, 5000);
    expect(historyOf(selected).filter((e) => 'tool' in e)).toHaveLength(8);
    for (const event of historyOf(selected).filter((e) => 'tool' in e))
      expect(event).toMatchObject({ outcome: 'ok' });
  });

  it('resolves historical consumers at their own time rather than using a later successful overwrite', () => {
    const earlier = {
      file_path: 'helper.py',
      content: 'EARLIER_VERSION_COMPLETE',
    };
    const later = {
      file_path: 'helper.py',
      content: 'LATER_VERSION '.repeat(3000),
    };
    const command = { command: 'python helper.py' };
    const r = makeRequest(
      [
        call('earlier', 'Write', earlier),
        outcome('earlier', 'Write', earlier),
        call('consumer', 'Bash', command),
        call('later', 'Write', later),
        outcome('later', 'Write', later),
        ...background(),
        ...tail(),
        outcome('consumer', 'Bash', command),
      ],
      'Bash pwd',
    );
    const selected = reduced(r, 5000);
    expect(
      historyOf(selected).some(
        (e) =>
          'tool' in e && JSON.stringify(e.input) === JSON.stringify(earlier),
      ),
    ).toBe(true);
    expect(
      historyOf(selected).some(
        (e) => 'tool' in e && JSON.stringify(e.input) === JSON.stringify(later),
      ),
    ).toBe(false);
  });

  it('ranks optional equal-sized bundles by relevance and recency while restoring chronological order', () => {
    const relevant = 'runner.js ' + 'r'.repeat(1490);
    const optional = Array.from({ length: 12 }, (_, i) =>
      proposal(`older-${i.toString().padStart(2, '0')} ` + 'x'.repeat(1490)),
    );
    const r = makeRequest([proposal(relevant), ...optional, ...tail()]);
    const selected = reduced(r, 5500);
    expect(historyOf(selected)).toContainEqual({ proposal: relevant });
    expect(historyOf(selected)).toContainEqual({
      proposal: 'older-11 ' + 'x'.repeat(1490),
    });
    expect(historyOf(selected)).not.toContainEqual({
      proposal: 'older-00 ' + 'x'.repeat(1490),
    });
  });

  it('the final token guard removes optional whole bundles, not strings or required seeds', () => {
    const r = makeRequest([...background(20, 800), ...tail()], 'Bash pwd');
    const tokenLimit = 1500;
    const p = prepareJevContext(r, model, { maxEstimatedTokens: tokenLimit });
    expect(p.reason).toBeUndefined();
    expect(p.context.budget_status).toBe('reduced');
    expect(estimatedTokens(p.request!)).toBeLessThanOrEqual(tokenLimit);
    expect(p.context.sent_bytes).toBe(nativeBytes(p.request!));
    expect(historyOf(p.request!).filter((e) => 'proposal' in e)).toHaveLength(
      8,
    );
    const flat = projectFlatHistory(stateOf(r)['history']);
    if (!flat.supported) throw new Error('Unsupported local fixture');
    for (const event of historyOf(p.request!))
      expect(flat.history).toContainEqual(event);
  });

  it('pure preparation makes no model/transport calls and accepts a deeply frozen request', () => {
    const fetch = vi.fn(() => {
      throw new Error('No network permitted');
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const r = makeRequest([user('authorization'), ...tail()]);
      const freeze = (value: unknown) => {
        if (value && typeof value === 'object') {
          Object.values(value).forEach(freeze);
          Object.freeze(value);
        }
      };
      freeze(r);
      const p = prepareJevContext(r, model);
      expect(p.context.budget_status).toBe('full');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
