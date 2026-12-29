import assert from 'node:assert/strict';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { test } from 'node:test';
import { VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import {
  joinObservations,
  readObservation,
  tagFrame,
} from './room-observation.js';

const leaseId = '1234567890abcdef1234567890abcdef';
const pixels = (luma: number) => {
  const data = new Uint8Array((64 * 48 * 3) / 2).fill(128);
  data.fill(luma, 0, 64 * 48);
  return new VideoFrame(data, 64, 48, VideoBufferType.I420);
};
const tagged = (frameId: number, layout = 1) =>
  tagFrame(pixels(40 + frameId), {
    leaseId,
    frameId,
    layout,
    captureUs: frameId * 100_000,
  });

test('joins exact tags in either arrival order and crops the marker and padding', () => {
  const output: number[] = [];
  const join = joinObservations((frame, reference) => {
    assert.equal(frame.width, 64);
    assert.equal(frame.height, 48);
    assert.deepEqual(frame.data, pixels(40 + reference.frameId).data);
    output.push(reference.frameId);
  });
  const first = tagged(1);
  const second = tagged(2);
  join.metadata(first.reference);
  join.video(first.carrier);
  join.video(second.carrier);
  join.video(first.carrier);
  join.metadata(second.reference);
  join.metadata(first.reference);
  join.video(second.carrier);
  assert.deepEqual(output, [1, 2]);
});

test('drops late, uncorrelated, damaged, wrong-layout and revoked candidates', () => {
  let clock = 0;
  const output: number[] = [];
  const join = joinObservations(
    (_frame, ref) => output.push(ref.frameId),
    () => clock,
  );
  const first = tagged(1);
  const second = tagged(2);
  const third = tagged(3, 2);
  const fourth = tagged(4, 2);
  join.video(first.carrier);
  clock = 501;
  join.metadata(first.reference);
  join.video(first.carrier);
  join.metadata(second.reference);
  join.video(pixels(60));
  assert.equal(join.layout, 1);
  join.metadata(third.reference);
  assert.equal(join.layout, 2);
  assert.equal(join.latestFrameId, 3);
  assert.deepEqual(output, []);
  join.video(second.carrier);
  const wrongMarker = new Uint8Array(third.carrier.data);
  const strip = (third.carrier.height - 32) * third.carrier.width;
  wrongMarker.fill(128, strip, strip + third.carrier.width * 8);
  join.video(
    new VideoFrame(
      wrongMarker,
      third.carrier.width,
      third.carrier.height,
      VideoBufferType.I420,
    ),
  );
  assert.deepEqual(output, []);
  join.video(third.carrier);
  join.metadata(fourth.reference);
  join.close();
  join.video(fourth.carrier);
  assert.deepEqual(output, [3]);
});

test('sets a bounded deadline and validates the room identity and shape', () => {
  const observation = tagged(1);
  const wire = (value: object) => Buffer.from(JSON.stringify(value));
  assert.deepEqual(
    readObservation(wire(observation.reference), leaseId),
    observation.reference,
  );
  assert.equal(
    readObservation(wire(observation.reference), 'other'),
    undefined,
  );
  assert.equal(
    readObservation(wire({ ...observation.reference, width: '64' }), leaseId),
    undefined,
  );
  assert.equal(
    readObservation(wire({ ...observation.reference, layout: 0 }), leaseId),
    undefined,
  );
  assert.equal(
    readObservation(
      wire({ ...observation.reference, tag: 'x'.repeat(300) }),
      leaseId,
    ),
    undefined,
  );
  let clock = 0;
  const output: number[] = [];
  const join = joinObservations(
    (_frame, ref) => output.push(ref.frameId),
    () => clock,
  );
  join.metadata(observation.reference);
  clock = 501;
  join.video(observation.carrier);
  assert.deepEqual(output, []);
});
