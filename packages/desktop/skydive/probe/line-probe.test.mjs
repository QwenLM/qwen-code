import assert from 'node:assert/strict';
import test from 'node:test';
import { LineProbe } from './line-probe.mjs';

const label = 'skydive-lines/1\nLABEL 1000 1000 "123456"\n';
const ids = {
  response_id: 'r1',
  item_id: 'i1',
  output_index: 0,
  content_index: 0,
};

function begin() {
  const probe = new LineProbe();
  probe.receive({ type: 'response.created', response: { id: 'r1' } });
  return probe;
}

function delta(text, id = 'd1') {
  return {
    ...ids,
    type: 'response.text.delta',
    event_id: id,
    delta: text,
  };
}

function textDone(text = label) {
  return { ...ids, type: 'response.text.done', text };
}

function terminal(text = label, status = 'completed') {
  return {
    type: 'response.done',
    response: {
      id: 'r1',
      status,
      output: [
        {
          id: 'i1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text }],
        },
      ],
    },
  };
}

test('reports a complete sampled line before matching text and terminal', () => {
  const probe = begin();
  assert.equal(probe.receive(delta(label.slice(0, -1))), undefined);
  assert.equal(probe.receive(delta(label.slice(0, -1))), undefined);
  assert.deepEqual(probe.receive(delta('\n', 'd2')), {
    phase: 'line',
    number: 123456,
  });
  assert.equal(probe.receive(delta('\n', 'd2')), undefined);
  assert.equal(probe.receive(textDone()), undefined);
  assert.deepEqual(probe.receive(terminal()), { phase: 'completed' });
  assert.equal(probe.receive(terminal()), undefined);
});

test('only a separate, complete header supplies a card-switch boundary', () => {
  const probe = begin();
  assert.equal(probe.receive(delta('skydive-')), undefined);
  const header = probe.receive(delta('lines/1\n', 'd2'));
  assert.equal(header.phase, 'header');
  assert.ok(header.expiresAt > performance.now());
  assert.equal(probe.receive(delta('lines/1\n', 'd2')), undefined);
  assert.deepEqual(probe.receive(delta('LABEL 1000 1000 "123456"\n', 'd3')), {
    phase: 'line',
    number: 123456,
  });
  probe.receive(textDone());
  assert.deepEqual(probe.receive(terminal()), { phase: 'completed' });

  const coalesced = begin();
  assert.equal(coalesced.receive(delta('skydive-lines/1\nLABEL ')), undefined);
  assert.deepEqual(coalesced.receive(delta('1000 1000 "123456"\n', 'd2')), {
    phase: 'line',
    number: 123456,
  });
  coalesced.receive(textDone());
  assert.deepEqual(coalesced.receive(terminal()), { phase: 'completed' });
});

test('reports overlap and invalidates the original challenge response', () => {
  const probe = begin();
  assert.equal(probe.receive(delta('skydive-lines/1\n')).phase, 'header');
  assert.deepEqual(
    probe.receive({ type: 'response.created', response: { id: 'r2' } }),
    {
      phase: 'overlapped',
    },
  );
  assert.equal(
    probe.receive(delta('LABEL 1000 1000 "123456"\n', 'd2')),
    undefined,
  );
  assert.equal(probe.receive(textDone()), undefined);
  assert.equal(probe.receive(terminal()), undefined);
});

test('rejects cancelled, truncated or rewritten terminal output', () => {
  const cases = [
    { initial: label, done: textDone(), final: terminal(label, 'cancelled') },
    { initial: label.slice(0, -1), done: textDone(), final: terminal() },
    { initial: label, done: textDone(), final: terminal(label + '\n') },
    { initial: label, done: textDone(label + '\n'), final: terminal() },
    { initial: label, done: undefined, final: terminal() },
    {
      initial: label,
      done: textDone(),
      final: { type: 'response.done', response: { id: 'r1', output: {} } },
    },
  ];
  for (const { initial, done, final } of cases) {
    const probe = begin();
    probe.receive(delta(initial));
    if (done) probe.receive(done);
    assert.deepEqual(probe.receive(final), { phase: 'rejected' });
  }
});

test('requires the same response, item, and delta identity', () => {
  const probe = begin();
  assert.equal(
    probe.receive({ ...delta(label), response_id: 'another' }),
    undefined,
  );
  probe.receive(delta(label.slice(0, -1)));
  assert.equal(
    probe.receive({ ...delta('\n', 'd2'), item_id: 'wrong' }),
    undefined,
  );
  assert.equal(probe.receive(delta('\n', 'd2')), undefined);

  const conflict = begin();
  conflict.receive(delta(label.slice(0, -1)));
  assert.equal(conflict.receive(delta('\n')), undefined);
  assert.equal(conflict.receive(delta('\n', 'd2')), undefined);
});

test('ignores invalid input and starts a new response after expiry', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const probe = begin();
  assert.equal(probe.receive(null), undefined);
  now = 15_000;
  probe.receive({ type: 'response.created', response: { id: 'r2' } });
  assert.deepEqual(probe.receive({ ...delta(label), response_id: 'r2' }), {
    phase: 'line',
    number: 123456,
  });
  assert.equal(probe.receive(terminal()), undefined);
});
