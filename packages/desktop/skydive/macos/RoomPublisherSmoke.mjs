import assert from 'node:assert/strict';

const emit = (kind, fields) =>
  process.stderr.write(JSON.stringify({ kind, ...fields }) + '\n');
const lineInk = process.env.SKYDIVE_DEVICE_LINE_INK === '1';
const playback = process.env.SKYDIVE_DEVICE_PLAYBACK === '1';
if (!lineInk && !playback)
  assert.equal(process.env.SKYDIVE_DEVICE_MICROPHONE, '1');
if (playback) assert.equal(process.env.SKYDIVE_DEVICE_MICROPHONE, undefined);
emit('ready');

let pending = Buffer.alloc(0);
let epoch = 0;
let active = false;
let gotAudio = false;
let observed = false;
let latestLayout = 0;
let muted = false;
let revokedMicrophone = false;
let sequence = 0;
const sendPlayback = (seq = ++sequence, sentAt = Date.now(), sample = 0x22) =>
  emit('playback', {
    seq,
    sentAt,
    pcm: Buffer.alloc(1920, sample).toString('base64'),
  });
const sendInk = (layout, event) => emit('lineInk', { layout, event });
const startInk = (layout, id) => {
  emit('responseTarget', { responseId: id });
  sendInk(layout, { type: 'response.created', response: { id } });
  sendInk(layout, {
    type: 'response.text.delta',
    response_id: id,
    item_id: 'ink-item',
    output_index: 0,
    content_index: 0,
    event_id: `start_${id}`,
    delta:
      'skydive-lines/1\nPEN p\nPOINT p 1000 1000 500 0\nPOINT p 2000 2000 500 16\n',
  });
};
for await (const chunk of process.stdin) {
  pending = Buffer.concat([pending, chunk]);
  if (pending.length < 17) continue;
  const format = pending[0];
  const width = pending.readUInt16BE(1);
  const height = pending.readUInt16BE(3);
  const generation = pending.readUInt32BE(5);
  const timestamp = pending.readBigUInt64BE(9);
  const video = format === 0x12 || ((lineInk || playback) && format === 0x11);
  const body = video
    ? width * height * (format === 0x12 ? 4 : 1.5)
    : format === 0x23
      ? 1920
      : format === 0x31
        ? width
        : 0;
  if (pending.length < 17 + body) continue;
  assert.equal(pending.length, 17 + body);
  const packet = pending;
  pending = Buffer.alloc(0);
  if (video) {
    assert.equal(width, format === 0x12 ? 1600 : 960);
    assert.equal(height, format === 0x12 ? 900 : 540);
    if (!observed) {
      emit('observed', { width, height, layout: generation });
      if (playback) emit('playbackReady');
      else if (!lineInk) emit('microphoneReady');
      observed = true;
    }
    if (revokedMicrophone) {
      emit('text', {
        text: 'Video continued after revocation.',
        layout: generation,
      });
      revokedMicrophone = false;
    }
    if (playback && !muted) {
      sendPlayback(++sequence, Date.now() - 1000, 0x11);
      sendPlayback();
      sendPlayback(sequence);
    }
    if (lineInk && generation > latestLayout) {
      latestLayout = generation;
      if (generation === 2) {
        emit('observed', { width, height, layout: 1 });
        startInk(2, 'premature');
        emit('observed', { width, height, layout: 2 });
        emit('text', { text: 'Stale layout text.', layout: 1 });
        startInk(1, 'stale');
      }
      startInk(generation, `ink_${generation}`);
    }
  } else if (format === 0x32 && playback) {
    assert.equal(width + height, 0);
    assert.equal(generation, 1);
    assert.equal(timestamp, 0n);
    assert.equal(muted, false);
    muted = true;
    emit('playbackEnded');
    sendPlayback();
    emit('text', { text: 'Playback muted.', layout: 1 });
  } else if (format === 0x31) {
    assert.equal(height, 0);
    assert.equal(timestamp, 0n);
    assert.equal(generation, 1);
    assert.equal(active, false);
    if (lineInk) {
      assert.equal(packet.subarray(17).toString('utf8'), 'ink_2');
      startInk(2, 'late');
      emit('responseCancelled', { responseId: 'ink_2' });
    } else {
      assert.equal(epoch, 2);
      assert.equal(packet.subarray(17).toString('utf8'), 'resp_fixture');
      emit('text', { text: 'Suppress while cancelling.', layout: 1 });
      emit('responseCancelled', { responseId: 'resp_fixture' });
      emit('text', { text: 'Cancellation verified.', layout: 1 });
    }
  } else {
    assert.equal(width + height, 0);
    if (format === 0x21) {
      assert.equal(timestamp, 0n);
      assert.equal(active, false);
      assert.ok(epoch < 3);
      assert.equal(generation, ++epoch);
      active = true;
      gotAudio = false;
      emit('microphoneActive', { epoch });
      if (epoch === 2) emit('responseTarget', { responseId: 'resp_fixture' });
    } else if (format === 0x22) {
      assert.equal(timestamp, 0n);
      assert.equal(generation, epoch);
      assert.ok(active && gotAudio);
      active = false;
      if (epoch === 3) revokedMicrophone = true;
      emit('microphoneStopped', { epoch });
    } else {
      assert.equal(format, 0x23);
      assert.equal(generation, epoch);
      assert.ok(active && timestamp > 0n);
      assert.ok(packet.subarray(17).every((value) => value === epoch));
      gotAudio = true;
    }
  }
  emit('consumed');
}
