import assert from 'node:assert/strict';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { after, test } from 'node:test';
import { dispose } from '@livekit/rtc-node';
import { verifyRoomMedia } from './second-hop.fixture.js';
import { runInstalledRoomAudio } from './second-hop-native-audio.fixture.js';

const python = process.env['SKYDIVE_TEST_MODEL_PYTHON'];
const liveKit = process.env['SKYDIVE_TEST_LIVEKIT_URL'];
const native = process.env['SKYDIVE_TEST_NATIVE_ROOM_MICROPHONE_CLIENT'];
const nativeDuplex = process.env['SKYDIVE_TEST_NATIVE_ROOM_DUPLEX_CLIENT'];

after(async () => {
  if (python && liveKit) await dispose();
});

test(
  `LiveKit and model forward approved Opus only between track-bound microphone controls${native ? ' through the native room peer' : ''}`,
  { skip: !liveKit || !python, timeout: 45_000 },
  async (t) => {
    assert.ok(python && liveKit);
    if (native)
      await runInstalledRoomAudio(t, native, liveKit, python, 'microphone');
    else await verifyRoomMedia(python, liveKit, true);
  },
);

if (nativeDuplex) {
  test(
    'Installed room audio keeps each direction active when the other is muted',
    { skip: !liveKit || !python, timeout: 45_000 },
    async (t) => {
      assert.ok(python && liveKit);
      await runInstalledRoomAudio(t, nativeDuplex, liveKit, python, 'duplex');
    },
  );
}
