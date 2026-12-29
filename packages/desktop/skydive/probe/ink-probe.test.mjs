import assert from 'node:assert/strict';
import test from 'node:test';
import { InkProbe } from './ink-probe.mjs';

const created = { type: 'response.created', response: { id: 'response' } };
const call = {
  type: 'response.function_call_arguments.done',
  response_id: 'response',
  item_id: 'item',
  call_id: 'call',
  name: 'propose_action',
  arguments: '{"from":[0.2,0.4],"to":[0.6,0.7],"label":"123456"}',
};
const output = {
  id: call.item_id,
  call_id: call.call_id,
  name: call.name,
  type: 'function_call',
  arguments: call.arguments,
  status: 'completed',
};
const finished = {
  type: 'response.done',
  response: { id: 'response', status: 'completed', output: [output] },
};

test('accepts one complete matching function call and ignores retries', () => {
  const probe = new InkProbe();
  assert.equal(probe.receive(created), undefined);
  assert.equal(probe.receive(call), undefined);
  assert.equal(probe.receive(call), undefined);
  assert.deepEqual(probe.receive(finished), {
    callId: 'call',
    from: [0.2, 0.4],
    to: [0.6, 0.7],
    label: '123456',
  });
  for (const event of [created, call, finished])
    assert.equal(probe.receive(event), undefined);
});

test('rejects omitted, cancelled, multiple, or inconsistent terminal calls', () => {
  for (const response of [
    { ...finished.response, status: 'cancelled' },
    { ...finished.response, output: [] },
    { ...finished.response, output: [output, output] },
    { ...finished.response, output: [{ ...output, call_id: 'substitute' }] },
  ]) {
    const probe = new InkProbe();
    probe.receive(created);
    probe.receive(call);
    assert.equal(probe.receive({ ...finished, response }), undefined);
  }
});

test('rejects crossed, conflicting and malformed proposal data', () => {
  const probe = new InkProbe();
  probe.receive(created);
  probe.receive({ ...call, response_id: 'stale' });
  assert.equal(probe.receive(finished), undefined);
  const conflicting = new InkProbe();
  conflicting.receive(created);
  conflicting.receive(call);
  conflicting.receive({ ...call, call_id: 'other' });
  assert.equal(conflicting.receive(finished), undefined);
  const invalid = '{"from":[0,0],"to":[0.6,1],"label":"123456"}';
  const malformed = new InkProbe();
  malformed.receive(created);
  malformed.receive({ ...call, arguments: invalid });
  assert.equal(
    malformed.receive({
      ...finished,
      response: {
        ...finished.response,
        output: [{ ...output, arguments: invalid }],
      },
    }),
    undefined,
  );
});
