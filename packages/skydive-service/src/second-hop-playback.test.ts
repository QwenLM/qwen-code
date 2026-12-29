import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dispose } from '@livekit/rtc-node';
import { RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import type { RoomDeviceConfig, RoomDeviceEvent } from './device.js';
import { createGateway } from './gateway.js';
import type {
  PlaybackCommand,
  PlaybackPublisherEvent,
} from './playback-publisher.fixture.js';
import { call, readTicket, roomName } from './protocol.js';
import { runInstalledRoomAudio } from './second-hop-native-audio.fixture.js';
import { provider, until } from './second-hop.fixture.js';
import { runRoomWorker } from './worker.js';

const liveKitUrl = process.env['SKYDIVE_TEST_LIVEKIT_URL'];
const python = process.env['SKYDIVE_TEST_MODEL_PYTHON'];
const native = process.env['SKYDIVE_TEST_NATIVE_ROOM_PLAYBACK_CLIENT'];

function startPlaybackPublisher(
  config: RoomDeviceConfig,
  stop: AbortSignal,
  receive: (event: RoomDeviceEvent) => void,
) {
  // Desktop starts a publisher per share while the server reuses its Worker process.
  const child = fork(
    fileURLToPath(new URL('./playback-publisher.fixture.js', import.meta.url)),
    [],
    { signal: AbortSignal.timeout(35_000) },
  );
  const exited = new AbortController();
  const signal = AbortSignal.any([stop, exited.signal]);
  let pending:
    | { resolve: () => void; reject: (error: Error) => void }
    | undefined;
  const disconnect = () => {
    if (child.connected) child.disconnect();
  };
  stop.addEventListener('abort', disconnect, { once: true });
  const done = once(child, 'exit')
    .then((status) => assert.deepEqual(status, [0, null]))
    .finally(() => {
      stop.removeEventListener('abort', disconnect);
      exited.abort();
      pending?.reject(new Error('Fixture publisher exited'));
    });
  child.on('message', (message: PlaybackPublisherEvent) => {
    if (message.kind !== 'consumed') {
      receive(message);
      return;
    }
    const command = pending;
    pending = undefined;
    command?.resolve();
  });
  child.send(config);
  function send(command: PlaybackCommand) {
    signal.throwIfAborted();
    assert.equal(pending, undefined);
    return new Promise<void>((resolve, reject) => {
      pending = { resolve, reject };
      child.send(command, (error) => {
        if (error) reject(error);
      });
    });
  }
  return { signal, done, send };
}

for (const stopVoice of ['mute', 'cancel'] as const) {
  test(
    `relays model Opus after observation and ${stopVoice} revokes audio while keeping video${native ? ' through the native room peer' : ''}`,
    { skip: !liveKitUrl || !python, timeout: 40_000 },
    async (t) => {
      assert.ok(liveKitUrl && python);
      if (native) {
        await runInstalledRoomAudio(t, native, liveKitUrl, python, stopVoice);
        return;
      }
      const mock = await provider(
        python,
        stopVoice === 'cancel' ? 'playback-cancel' : 'playback',
      );
      const credential = randomBytes(32).toString('hex');
      const workerCredential = randomBytes(32).toString('hex');
      const apiKey = process.env['SKYDIVE_TEST_LIVEKIT_API_KEY'] ?? 'devkey';
      const apiSecret =
        process.env['SKYDIVE_TEST_LIVEKIT_API_SECRET'] ?? 'secret';
      const rooms = new RoomServiceClient(liveKitUrl, apiKey, apiSecret);
      const gateway = createGateway({
        liveKitUrl,
        apiKey,
        apiSecret,
        deviceToken: credential,
        workerToken: workerCredential,
        modelDestination: mock.config.destination,
        allowPlayback: true,
      });
      const stop = new AbortController();
      let running: Promise<void> | undefined;
      let device: ReturnType<typeof startPlaybackPublisher> | undefined;
      try {
        gateway.server.listen(0, '127.0.0.1');
        await once(gateway.server, 'listening');
        const address = gateway.server.address();
        assert.ok(address && typeof address !== 'string');
        const origin = `http://127.0.0.1:${address.port}`;
        const events: RoomDeviceEvent[] = [];
        const client = startPlaybackPublisher(
          {
            gateway: origin,
            credential,
            liveKitUrl,
            modelDestination: mock.config.destination,
            playback: true,
          },
          stop.signal,
          (event) => events.push(event),
        );
        device = client;
        void client.done.catch(() => {});
        let claimed: Response | undefined;
        await until(async () => {
          const result = await call(
            origin,
            workerCredential,
            '/v1/worker/claim',
            'POST',
          );
          if (result.status === 204 || result.status === 503) return false;
          assert.equal(result.status, 200);
          claimed = result;
          return true;
        });
        assert.ok(claimed);
        const ticket = await readTicket(
          claimed,
          liveKitUrl,
          mock.config.destination,
        );
        const room = roomName(ticket.leaseId);
        running = runRoomWorker(origin, workerCredential, ticket, stop.signal, {
          model: mock.config,
        });
        void running.catch(() => {});

        const got = (kind: RoomDeviceEvent['kind']) =>
          events.findIndex((event) => event.kind === kind);
        let frame = 0;
        await until(() => got('ready') >= 0);
        assert.equal(got('playbackReady'), -1);
        assert.equal(mock.observed('offer'), false);
        const workerPermissions = (await rooms.getParticipant(room, 'worker'))
          .permission;
        assert.equal(workerPermissions?.canPublish, true);
        assert.deepEqual(workerPermissions?.canPublishSources, [
          TrackSource.MICROPHONE,
        ]);
        assert.equal(
          (await rooms.getParticipant(room, 'device')).permission?.canSubscribe,
          true,
        );

        await until(async () => {
          await client.send({
            kind: 'frame',
            swapped: false,
            sequence: ++frame,
          });
          return events.some(
            (event) => event.kind === 'playback' && hasTone(event.pcm),
          );
        }, 10_000);
        assert.ok(
          got('observed') < got('playbackReady') && got('observed') >= 0,
        );
        assert.ok(got('playbackReady') < got('playback'));
        assert.equal(got('microphoneReady'), -1);
        if (stopVoice === 'cancel') {
          await until(() =>
            events.some(
              (event) =>
                event.kind === 'responseTarget' &&
                event.responseId === 'resp_first',
            ),
          );
        }
        if (stopVoice === 'mute') await client.send({ kind: 'mute' });
        else {
          await client.send({ kind: 'cancel', responseId: 'resp_first' });
          await until(() =>
            events.some(
              (event) =>
                event.kind === 'responseCancelled' &&
                event.responseId === 'resp_first',
            ),
          );
          assert.ok(mock.observed('cancel'));
        }
        await until(
          async () =>
            (await rooms.getParticipant(room, 'worker')).tracks.length === 0,
        );
        const playbackEnd = got('playbackEnded');
        assert.ok(playbackEnd > got('playback'));
        await until(async () => {
          await client.send({
            kind: 'frame',
            swapped: true,
            sequence: ++frame,
          });
          return got('text') >= 0;
        });
        assert.ok(
          mock.observed(stopVoice === 'mute' ? 'decoded' : 'post-cancel-video'),
        );
        assert.ok(
          events
            .slice(playbackEnd + 1)
            .every((event) => event.kind !== 'playback'),
        );
        assert.ok(!client.signal.aborted);

        stop.abort();
        await client.done;
        assert.deepEqual(await rooms.listRooms([room]), []);
      } finally {
        stop.abort();
        await device?.done.catch(() => {});
        await running?.catch(() => {});
        await gateway.stop();
        await mock.stop();
      }
    },
  );
}

after(async () => {
  if (liveKitUrl && python) await dispose();
});

function hasTone(encoded: string) {
  const pcm = Buffer.from(encoded, 'base64');
  if (pcm.length !== 1920) return false;
  let amplitude = 0;
  let crossings = 0;
  let previous = pcm.readInt16LE(0);
  for (let index = 2; index < pcm.length; index += 2) {
    const sample = pcm.readInt16LE(index);
    amplitude = Math.max(amplitude, Math.abs(sample));
    if (previous >= 0 !== sample >= 0) crossings++;
    previous = sample;
  }
  return amplitude > 1000 && crossings >= 22 && crossings <= 26;
}
