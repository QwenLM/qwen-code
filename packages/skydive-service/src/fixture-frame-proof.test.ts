import assert from 'node:assert/strict';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { test } from 'node:test';
import { fixtureFrameProof } from './fixture-frame-proof.js';

const first = 'a'.repeat(24);
const second = 'b'.repeat(24);
const third = 'c'.repeat(24);
const observation = (frameId: number, layout = 1) => ({
  leaseId: '2'.repeat(32),
  frameId,
  layout,
  captureUs: frameId * 1000,
  width: 64,
  height: 48,
  tag: '1'.repeat(24),
});

test('only decoded second-hop markers release the original frame', () => {
  const proof = fixtureFrameProof();
  const frame = observation(4);
  proof.sent(first, frame);
  assert.equal(proof.read(4, 1), undefined);
  assert.equal(proof.decoded(frame.tag, 1), undefined);
  assert.deepEqual(proof.decoded(first, 1), frame);
  assert.equal(proof.read(4, 1)?.marker, first);
  assert.equal(proof.decoded(first, 1), undefined);
  assert.equal(proof.read(4, 2), undefined);
});

test('new layouts and newer proofs fence delayed markers', () => {
  const proof = fixtureFrameProof();
  proof.sent(first, observation(1));
  assert.equal(proof.decoded(first, 2), undefined);
  assert.equal(proof.read(1, 2), undefined);
  proof.sent(second, observation(2, 2));
  const frame = observation(3, 2);
  proof.sent(third, frame);
  assert.deepEqual(proof.decoded(third, 2), frame);
  assert.equal(proof.decoded(second, 2), undefined);
  assert.deepEqual(proof.read(3, 2)?.reference, frame);
});

test('throttled or expired frames cannot release continuation', () => {
  let clock = 0;
  const proof = fixtureFrameProof(() => clock);
  proof.sent(first, observation(1));
  assert.equal(proof.decoded(second, 1), undefined);
  clock = 1001;
  assert.equal(proof.decoded(first, 1), undefined);
  proof.sent(second, observation(2));
  assert.ok(proof.decoded(second, 1));
  clock += 1001;
  assert.equal(proof.read(2, 1), undefined);
  for (let i = 1; i <= 13; i++)
    proof.sent(i.toString(16).padStart(24, '0'), observation(i + 2));
  assert.equal(proof.decoded('1'.padStart(24, '0'), 1), undefined);
  assert.equal(proof.decoded('d'.padStart(24, '0'), 1)?.frameId, 15);
});

test('a pinned decoded frame stays eligible while newer frames arrive', () => {
  const proof = fixtureFrameProof();
  proof.sent(first, observation(1));
  proof.sent(second, observation(2));
  assert.ok(proof.decoded(first, 1));
  assert.ok(proof.decoded(second, 1));
  assert.equal(proof.read(1, 1)?.marker, first);
  assert.equal(proof.read(2, 1)?.marker, second);
});
