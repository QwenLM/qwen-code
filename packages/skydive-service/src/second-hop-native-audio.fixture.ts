import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import { createGateway } from './gateway.js';
import { bailianDestination, call, readTicket, roomName } from './protocol.js';
import { provider, until } from './second-hop.fixture.js';
import { runRoomWorker } from './worker.js';

const fixtureHost =
  'https://skydive-audio-fixture.cn-beijing.maas.aliyuncs.com';

export async function runInstalledRoomAudio(
  t: TestContext,
  native: string,
  liveKitUrl: string,
  python: string,
  scenario: 'mute' | 'cancel' | 'microphone' | 'duplex',
) {
  const publisher = process.env['SKYDIVE_TEST_ROOM_PUBLISHER'];
  assert.ok(
    publisher,
    'Set SKYDIVE_TEST_ROOM_PUBLISHER to the installed publisher',
  );
  assert.equal(new URL(liveKitUrl).hostname, '127.0.0.1');
  const duplex = scenario === 'duplex';
  const microphone = scenario === 'microphone' || duplex;
  const modes = {
    mute: 'playback',
    cancel: 'playback-cancel',
    microphone: 'voice',
    duplex: 'duplex',
  } as const;
  const mock = await provider(python, modes[scenario]);
  const deviceToken = randomBytes(32).toString('hex');
  const workerToken = randomBytes(32).toString('hex');
  const apiKey = process.env['SKYDIVE_TEST_LIVEKIT_API_KEY'] ?? 'devkey';
  const apiSecret = process.env['SKYDIVE_TEST_LIVEKIT_API_SECRET'] ?? 'secret';
  const rooms = new RoomServiceClient(liveKitUrl, apiKey, apiSecret);
  const destination = bailianDestination(fixtureHost);
  // The installed device still checks the enrolled model destination.
  const fetch = globalThis.fetch;
  t.mock.method(
    globalThis,
    'fetch',
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href === destination) return fetch(mock.config.destination, init);
      assert.equal(
        url.hostname,
        '127.0.0.1',
        'Native audio fixtures use loopback',
      );
      return fetch(input, init);
    },
  );
  const gateway = createGateway({
    liveKitUrl,
    apiKey,
    apiSecret,
    deviceToken,
    workerToken,
    modelDestination: destination,
    allowPlayback: !microphone || duplex,
    allowMicrophone: microphone,
  });
  const stop = new AbortController();
  let running: Promise<void> | undefined;
  let device: ChildProcessWithoutNullStreams | undefined;
  let exit: Promise<unknown[]> | undefined;
  try {
    gateway.server.listen(0, '127.0.0.1');
    await once(gateway.server, 'listening');
    const address = gateway.server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    device = spawn(native, [], {
      signal: AbortSignal.timeout(35_000),
      env: {
        SKYDIVE_GATEWAY_URL: origin,
        SKYDIVE_LIVEKIT_URL: liveKitUrl,
        SKYDIVE_DEVICE_TOKEN: deviceToken,
        SKYDIVE_MODEL_API_HOST: fixtureHost,
        SKYDIVE_TEST_NODE: process.execPath,
        SKYDIVE_TEST_ROOM_ENTRY: publisher,
        ...(microphone
          ? { SKYDIVE_TEST_NATIVE_MICROPHONE: '1' }
          : { SKYDIVE_TEST_NATIVE_PLAYBACK_STOP: scenario }),
        ...(duplex ? { SKYDIVE_TEST_NATIVE_DUPLEX: '1' } : {}),
      },
    });
    exit = once(device, 'exit');
    void exit.catch(() => {});
    device.stdin.on('error', () => {});
    device.stderr.pipe(process.stderr, { end: false });
    const output = createInterface(device.stdout);
    const events = output[Symbol.asyncIterator]();
    try {
      let claimed: Response | undefined;
      await until(async () => {
        const result = await call(
          origin,
          workerToken,
          '/v1/worker/claim',
          'POST',
        );
        if (result.status === 204 || result.status === 503) return false;
        assert.equal(result.status, 200);
        claimed = result;
        return true;
      });
      assert.ok(claimed);
      const ticket = await readTicket(claimed, liveKitUrl, destination);
      const room = roomName(ticket.leaseId);
      running = runRoomWorker(origin, workerToken, ticket, stop.signal, {
        model: { ...mock.config, destination },
      });
      void running.catch(() => {});

      if (microphone) {
        const tone = (expected: string) =>
          mock.events.some(
            (event) => event.kind === 'audio-tone' && event.tone === expected,
          );
        const assertNoStaleAudio = () =>
          assert.equal(
            tone('muted'),
            false,
            'A revoked epoch leaked PCM to the model',
          );
        const deviceTracks = async () =>
          (await rooms.getParticipant(room, 'device')).tracks;
        const microphoneSid = async () =>
          (await deviceTracks()).find(
            (track) => track.source === TrackSource.MICROPHONE,
          )?.sid;
        async function waitForMicrophoneSid(previous?: string) {
          let sid: string | undefined;
          await until(async () => {
            sid = await microphoneSid();
            return sid !== undefined && sid !== previous;
          }, 3000);
          assert.ok(sid);
          return sid;
        }
        const screenOnly = async () => {
          const tracks = await deviceTracks();
          return (
            tracks.length === 1 &&
            tracks[0]?.source === TrackSource.SCREEN_SHARE
          );
        };

        if (duplex) {
          assert.equal((await events.next()).value, 'swift-room-duplex-active');
        }
        await until(() => tone('low'));
        const first = await waitForMicrophoneSid();
        device.stdin.write('1');
        assert.equal((await events.next()).value, 'swift-room-first-mic-off');
        await until(screenOnly, 3000);
        if (duplex) {
          assert.equal(
            (await events.next()).value,
            'swift-room-playback-after-mic-off',
          );
          assert.ok(mock.observed('duplex-picture-after-mic-off'));
          assert.deepEqual(
            (await rooms.getParticipant(room, 'worker')).tracks.map(
              (track) => track.source,
            ),
            [TrackSource.MICROPHONE],
          );
        }
        assert.equal(
          tone('high'),
          false,
          'The second tone must follow microphone restart',
        );
        device.stdin.write('2');

        const second = await waitForMicrophoneSid(first);
        await until(() => {
          assertNoStaleAudio();
          return tone('high');
        });
        if (duplex) {
          assert.equal(tone('after-mute'), false);
          device.stdin.write('4');
          await until(() => tone('after-mute'));
          await until(
            async () =>
              (await rooms.getParticipant(room, 'worker')).tracks.length === 0,
            3000,
          );
          assert.equal(await microphoneSid(), second);
        }
        device.stdin.write('3');
        assert.equal((await events.next()).value, 'swift-room-mic-revoked');
        await until(screenOnly, 3000);
        assert.ok(
          mock.observed(duplex ? 'duplex-decoded-after-mute' : 'decoded'),
        );
        if (duplex)
          assert.equal(
            mock.events.filter((event) => event.kind === 'offer').length,
            1,
          );
        assertNoStaleAudio();
        assert.equal(mock.observed('early-audio'), false);
      } else {
        assert.equal(
          (await events.next()).value,
          'swift-room-audio-rendered-and-stopped',
        );
        await until(
          async () =>
            (await rooms.getParticipant(room, 'worker')).tracks.length === 0,
        );
        assert.ok(
          mock.observed(scenario === 'mute' ? 'decoded' : 'post-cancel-video'),
        );
      }
      device.stdin.end('\n');
      assert.deepEqual(await exit, [0, null]);
      assert.deepEqual(await rooms.listRooms([room]), []);
    } finally {
      output.close();
    }
  } finally {
    stop.abort();
    if (device && device.exitCode === null) device.stdin.end();
    await exit?.catch(() => {});
    await running?.catch(() => {});
    await gateway.stop();
    await mock.stop();
  }
}
