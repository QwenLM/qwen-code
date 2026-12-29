import assert from 'node:assert/strict';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { test } from 'node:test';
import {
  createActionFeedbackBatch,
  loopbackActionFixture,
  parseActionFeedback,
  parseActionFeedbackAck,
  readActionPacket,
} from './action-feedback.js';

const first = '7984f3e5-5682-48a9-ac61-1807d5c4c733';
const second = '4b842813-b5da-4503-b7f5-d2a3e1fc71d8';
const scope = {
  batchId: '23e73648-0918-4390-a54b-38ded11979c0',
  sessionEpoch: 1,
  taskRevision: 1,
};
const nack = parseActionFeedback({
  ...scope,
  type: 'input.nack',
  oldControlEpoch: 7,
  newControlEpoch: 8,
  cutoffSeq: 2,
  reason: 'user_input',
});
const entries = [
  { seq: 1, commandId: first, disposition: 'observed' },
  { seq: 2, commandId: second, disposition: 'skipped' },
];
const snapshot = {
  ...scope,
  type: 'action.receipts',
  controlEpoch: 7,
  receiptVersion: 1,
};
const receipts = parseActionFeedback({ ...snapshot, receipts: entries });
const ack = parseActionFeedbackAck({
  ...scope,
  type: 'action.receipts.ack',
  controlEpoch: 7,
  receiptVersion: 1,
});
const resume = parseActionFeedback({
  ...scope,
  type: 'input.resume',
  controlEpoch: 8,
  receiptVersion: 1,
  frameId: 4,
});
const batch = () =>
  createActionFeedbackBatch({
    ...scope,
    controlEpoch: 7,
    commandIds: [first, second],
  });

test('action feedback validates exact scope and metadata-only dispositions', () => {
  assert.throws(() =>
    parseActionFeedback({
      ...snapshot,
      receipts: [{ ...entries[0], text: 'private' }],
    }),
  );
  assert.throws(() =>
    parseActionFeedback({ ...snapshot, receipts: [entries[1]] }),
  );
  assert.throws(() =>
    readActionPacket(
      Buffer.from(JSON.stringify({ leaseId: 'old', event: nack })),
      'new',
    ),
  );
  assert.equal(
    loopbackActionFixture(
      'http://127.0.0.1:1',
      'ws://127.0.0.1:2',
      'http://127.0.0.1:3/model',
    ),
    true,
  );
  assert.equal(
    loopbackActionFixture(
      'http://127.0.0.1:1',
      'wss://room.example',
      'http://127.0.0.1:3/model',
    ),
    false,
  );
  assert.equal(
    loopbackActionFixture(
      'http://127.0.0.1:1',
      'ws://127.0.0.1:2',
      'https://model.example',
    ),
    false,
  );

  const control = batch();
  assert.throws(() => control.receive(receipts, 1));
  assert.throws(() => control.receive({ ...nack, taskRevision: 2 }, 1));
  assert.deepEqual(control.receive(nack, 1), { forward: nack });
  assert.deepEqual(control.receive(nack, 1), {});
  const wrong = parseActionFeedback({
    ...snapshot,
    receipts: [entries[0], { ...entries[1], commandId: first }],
  });
  assert.throws(() => control.receive(wrong, 1));
});

test('receipt replay re-acknowledges and correction requires a fresh frame', () => {
  const control = batch();
  control.receive(nack, 1);
  assert.deepEqual(control.receive(receipts, 1), { forward: receipts });
  assert.deepEqual(control.receive(receipts, 1), {});
  assert.throws(() => control.receive(resume, 4));
  assert.deepEqual(control.acknowledge(ack), ack);
  assert.deepEqual(control.receive(receipts, 1), { ack });
  const changed = parseActionFeedback({
    ...snapshot,
    receipts: [entries[0], { ...entries[1], disposition: 'observed' }],
  });
  assert.throws(() => control.receive(changed, 1));
  assert.throws(() => control.receive(resume, 1));
  assert.throws(() => control.receive(resume, 0));
  assert.deepEqual(control.receive(resume, 4), { forward: resume });
  assert.deepEqual(control.receive(resume, 4), {});
  const corrected = parseActionFeedbackAck({
    ...scope,
    type: 'action.resume.ack',
    controlEpoch: 8,
    receiptVersion: 1,
    frameId: 4,
    remaining: [second],
  });
  assert.equal(corrected.type, 'action.resume.ack');
  assert.throws(() =>
    control.acknowledge({ ...corrected, remaining: [first] }),
  );
  assert.deepEqual(control.acknowledge(corrected), corrected);
  assert.deepEqual(control.receive(resume, 4), { ack: corrected });
  assert.equal(resume.type, 'input.resume');
  assert.throws(() => control.receive({ ...resume, frameId: 5 }, 5));
});

test('unconfirmed effects hold resumption and can advance in an acknowledged new receipt', () => {
  const control = batch();
  control.receive(nack, 1);
  const uncertain = parseActionFeedback({
    ...snapshot,
    receipts: [{ ...entries[0], disposition: 'uncertain' }, entries[1]],
  });
  control.receive(uncertain, 1);
  control.acknowledge(ack);
  assert.throws(() => control.receive(resume, 4));
  const confirmed = { ...receipts, receiptVersion: 2 };
  assert.deepEqual(control.receive(confirmed, 4), { forward: confirmed });
  control.acknowledge({ ...ack, receiptVersion: 2 });
  const next = { ...resume, receiptVersion: 2 };
  assert.deepEqual(control.receive(next, 4), { forward: next });
});

test('a late decode proof cannot make a frame already accepted at takeover fresh', () => {
  const control = batch();
  // Frame 4 has already reached the Worker at takeover, but the model has
  // confirmed only an earlier frame so far. A late confirmation for 4 must fail.
  control.receive(nack, 4);
  control.receive(receipts, 0);
  control.acknowledge(ack);
  assert.throws(() => control.receive(resume, 4));
  assert.equal(resume.type, 'input.resume');
  const fresh = { ...resume, frameId: 5 };
  assert.deepEqual(control.receive(fresh, 5), { forward: fresh });
});
