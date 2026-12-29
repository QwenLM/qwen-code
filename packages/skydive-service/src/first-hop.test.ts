import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  LocalVideoTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
  VideoBufferType,
  VideoCodec,
  VideoFrame,
  VideoSource,
  dispose,
} from '@livekit/rtc-node';
import {
  RoomServiceClient,
  TrackSource as ServerTrackSource,
} from 'livekit-server-sdk';
import { createGateway } from './gateway.js';
import {
  call,
  endpoint,
  FRAME_TOPIC,
  OBSERVATION_TOPIC,
  readTicket,
  READY_METHOD,
  ROOM_MARKER,
  roomName,
} from './protocol.js';
import { tagFrame } from './room-observation.js';
import { runRoomWorker } from './worker.js';

test('rejects insecure room and gateway origins away from loopback', () => {
  for (const url of [
    'ws://example.test',
    'wss://name:pass@example.test',
    'wss://example.test/path',
    'wss://example.test?token=secret',
  ]) {
    assert.throws(() => endpoint(url, 'wss:'));
  }
  assert.equal(endpoint('ws://127.0.0.1:7800', 'wss:'), 'ws://127.0.0.1:7800');
  assert.equal(
    endpoint('https://example.test', 'https:'),
    'https://example.test',
  );
});

const liveKitUrl = process.env['SKYDIVE_TEST_LIVEKIT_URL'];
test(
  'authorizes and decodes a synthetic first frame through the self-hosted SFU',
  { skip: !liveKitUrl, timeout: 70_000 },
  async () => {
    assert.ok(liveKitUrl);
    const apiKey = process.env['SKYDIVE_TEST_LIVEKIT_API_KEY'] ?? 'devkey';
    const apiSecret =
      process.env['SKYDIVE_TEST_LIVEKIT_API_SECRET'] ?? 'secret';
    const deviceToken = randomBytes(32).toString('hex');
    const workerToken = randomBytes(32).toString('hex');
    const rooms = new RoomServiceClient(liveKitUrl, apiKey, apiSecret, {
      requestTimeout: 3,
    });
    const leftover = roomName(randomBytes(16).toString('hex'));
    const unrelated = roomName(randomBytes(16).toString('hex'));
    await rooms.createRoom({
      name: leftover,
      metadata: ROOM_MARKER,
      emptyTimeout: 10,
    });
    await rooms.createRoom({
      name: unrelated,
      metadata: 'other-service-fixture',
      emptyTimeout: 10,
    });
    const { server, stop, recover } = createGateway({
      liveKitUrl,
      apiKey,
      apiSecret,
      deviceToken,
      workerToken,
    });
    await recover();
    assert.deepEqual(
      (await rooms.listRooms([leftover, unrelated])).map(({ name }) => name),
      [unrelated],
    );
    await rooms.deleteRoom(unrelated);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const device = new Room();
    const source = new VideoSource(192, 80);
    const screen = LocalVideoTrack.createVideoTrack('synthetic-screen', source);
    const cancel = new AbortController();
    let running: Promise<void> | undefined;
    try {
      const request = (
        role: 'device' | 'worker',
        path: string,
        method = 'GET',
      ) =>
        call(
          origin,
          role === 'device' ? deviceToken : workerToken,
          path,
          method,
        );
      assert.equal(
        (await call(origin, 'invalid', '/v1/leases', 'POST')).status,
        401,
      );
      assert.equal((await request('worker', '/v1/leases', 'POST')).status, 403);
      assert.equal(
        (await request('device', '/v1/worker/claim', 'POST')).status,
        403,
      );
      const deviceTicket = await readTicket(
        await request('device', '/v1/leases', 'POST'),
        liveKitUrl,
      );
      assert.equal((await request('device', '/v1/leases', 'POST')).status, 409);
      const path = `/v1/leases/${deviceTicket.leaseId}`;
      const workerTicket = await readTicket(
        await request('worker', '/v1/worker/claim', 'POST'),
        liveKitUrl,
      );
      assert.equal(workerTicket.leaseId, deviceTicket.leaseId);
      assert.notEqual(workerTicket.token, deviceTicket.token);
      assert.equal(
        (await request('worker', '/v1/worker/claim', 'POST')).status,
        204,
      );
      const challenge = randomBytes(16).toString('hex');
      assert.equal(
        (await request('device', path + '/ready/' + challenge, 'POST')).status,
        403,
      );
      assert.equal(
        (await request('device', path + '/start/' + challenge, 'POST')).status,
        409,
      );

      let frameSeen = false;
      running = runRoomWorker(
        origin,
        workerToken,
        workerTicket,
        cancel.signal,
        {
          inspectFrame: (frame) => {
            const luma = frame.convert(VideoBufferType.I420).getPlane(0);
            frameSeen = !!luma && luma[10]! + 70 < luma[54]!;
          },
        },
      );
      void running.catch(() => {});
      await device.connect(deviceTicket.url, deviceTicket.token, {
        autoSubscribe: false,
        dynacast: false,
      });
      const local = device.localParticipant;
      assert.ok(local);
      const peers = () =>
        rooms.listParticipants(roomName(deviceTicket.leaseId));
      await until(() => device.remoteParticipants.has('worker'));
      const standby = await peers();
      assert.equal(standby.length, 2);
      assert.ok(
        standby.every(
          ({ permission, tracks }) =>
            permission && !permission.canPublish && !tracks.length,
        ),
      );
      assert.equal(
        standby.find(({ identity }) => identity === 'device')?.permission
          ?.canSubscribe,
        false,
      );
      assert.equal(
        standby.find(({ identity }) => identity === 'worker')?.permission
          ?.canSubscribe,
        true,
      );

      const options = new TrackPublishOptions();
      options.source = TrackSource.SOURCE_SCREENSHARE;
      options.videoCodec = VideoCodec.H264;
      options.simulcast = false;
      await assert.rejects(local.publishTrack(screen, options));
      assert.equal(frameSeen, false);
      await delay(200);
      assert.equal(
        await local.performRpc({
          destinationIdentity: 'worker',
          method: READY_METHOD,
          payload: challenge,
          responseTimeout: 4000,
        }),
        challenge,
      );
      assert.equal(
        (await request('worker', path + '/start/' + challenge, 'POST')).status,
        403,
      );
      assert.equal(
        (await request('device', path + '/start/' + '0'.repeat(32), 'POST'))
          .status,
        409,
      );
      assert.equal(
        (await request('device', path + '/start/' + challenge, 'POST')).status,
        204,
      );
      assert.equal(
        (await request('device', path + '/renew', 'POST')).status,
        204,
      );
      const permission = (
        await rooms.getParticipant(roomName(deviceTicket.leaseId), 'device')
      ).permission;
      assert.ok(permission?.canPublish);
      assert.equal(permission.canSubscribe, false);
      assert.equal(
        (await rooms.getParticipant(roomName(deviceTicket.leaseId), 'worker'))
          .permission?.canPublish,
        false,
      );
      assert.deepEqual(permission.canPublishSources, [
        ServerTrackSource.SCREEN_SHARE,
      ]);
      const cameraOptions = new TrackPublishOptions();
      cameraOptions.source = TrackSource.SOURCE_CAMERA;
      cameraOptions.videoCodec = VideoCodec.H264;
      await assert.rejects(local.publishTrack(screen, cameraOptions));

      let acknowledgment: unknown;
      device.on(RoomEvent.DataReceived, (data, sender, _kind, topic) => {
        if (sender?.identity === 'worker' && topic === FRAME_TOPIC)
          acknowledgment = JSON.parse(Buffer.from(data).toString('utf8'));
      });
      await local.publishTrack(screen, options);
      const buffer = new Uint8Array((64 * 48 * 3) / 2).fill(128);
      for (let row = 0; row < 48; row++) {
        buffer.fill(35, row * 64, row * 64 + 32);
        buffer.fill(200, row * 64 + 32, row * 64 + 64);
      }
      const frame = new VideoFrame(buffer, 64, 48, VideoBufferType.I420);
      const unmatched = tagFrame(frame, {
        leaseId: deviceTicket.leaseId,
        frameId: 1,
        layout: 1,
        captureUs: 10,
      });
      for (let i = 0; i < 5; i++) {
        source.captureFrame(unmatched.carrier);
        await delay(100);
      }
      assert.equal(acknowledgment, undefined);
      assert.equal(frameSeen, false);
      const matched = tagFrame(frame, {
        leaseId: deviceTicket.leaseId,
        frameId: 2,
        layout: 1,
        captureUs: 20,
      });
      await until(async () => {
        await local.publishData(
          Buffer.from(JSON.stringify(matched.reference)),
          {
            reliable: true,
            topic: OBSERVATION_TOPIC,
            destination_identities: ['worker'],
          },
        );
        source.captureFrame(matched.carrier);
        return acknowledgment !== undefined;
      });
      assert.deepEqual(acknowledgment, matched.reference);
      assert.ok(frameSeen, 'The worker decoded the synthetic luma pattern');
      assert.equal((await request('device', path, 'DELETE')).status, 204);
      assert.equal((await request('worker', path)).status, 404);
      assert.equal(
        (await request('worker', '/v1/worker/claim', 'POST')).status,
        204,
      );
      assert.deepEqual(
        await rooms.listRooms([roomName(deviceTicket.leaseId)]),
        [],
      );
      const stale = new Room();
      try {
        await assert.rejects(
          stale.connect(deviceTicket.url, deviceTicket.token, {
            autoSubscribe: false,
            dynacast: false,
          }),
        );
      } finally {
        await stale.disconnect();
      }
      const survivor = new Room();
      const crashWorker = new Room();
      const draining = await readTicket(
        await request('device', '/v1/leases', 'POST'),
        liveKitUrl,
      );
      const workerLease = await readTicket(
        await request('worker', '/v1/worker/claim', 'POST'),
        liveKitUrl,
      );
      const drainingPath = '/v1/leases/' + draining.leaseId;
      try {
        await survivor.connect(draining.url, draining.token, {
          autoSubscribe: false,
          dynacast: false,
        });
        await crashWorker.connect(workerLease.url, workerLease.token, {
          autoSubscribe: false,
          dynacast: false,
        });
        assert.equal(
          (
            await request(
              'worker',
              drainingPath + '/ready/' + challenge,
              'POST',
            )
          ).status,
          200,
        );
        assert.equal(
          (
            await request(
              'device',
              drainingPath + '/start/' + challenge,
              'POST',
            )
          ).status,
          204,
        );
        assert.equal(
          (await request('device', drainingPath + '/heartbeat', 'POST')).status,
          403,
        );
        await crashWorker.disconnect();
        let renews = 0;
        assert.ok(
          await untilAsync(async () => {
            const renewal = await request(
              'device',
              drainingPath + '/renew',
              'POST',
            );
            if (renewal.status === 204) renews++;
            return renewal.status === 404;
          }, 7000),
        );
        assert.ok(
          renews > 0,
          'An online device continued sending renew requests after Worker loss',
        );
        assert.deepEqual(
          await rooms.listRooms([roomName(draining.leaseId)]),
          [],
        );
      } finally {
        await crashWorker.disconnect();
        await survivor.disconnect();
      }
      const expiring = await readTicket(
        await request('device', '/v1/leases', 'POST'),
        liveKitUrl,
      );
      const waiting = new Room();
      try {
        await waiting.connect(expiring.url, expiring.token, {
          autoSubscribe: false,
          dynacast: false,
        });
        const started = performance.now();
        assert.equal(
          await untilAsync(
            async () =>
              (await rooms.listRooms([roomName(expiring.leaseId)])).length ===
              0,
            32_000,
          ),
          true,
        );
        assert.ok(
          performance.now() - started > 20_000,
          'An occupied standby room should stay alive until lease expiry',
        );
        assert.equal(
          (await request('worker', '/v1/worker/claim', 'POST')).status,
          204,
        );
      } finally {
        await waiting.disconnect();
      }
    } finally {
      cancel.abort();
      await device.disconnect();
      await running?.catch(() => {});
      await screen.close();
      await source.close();
      await stop();
      await dispose();
    }
  },
);

async function until(predicate: () => boolean | Promise<boolean>) {
  const until = performance.now() + 6000;
  while (!(await predicate())) {
    if (performance.now() >= until)
      throw new Error('Timed out waiting for a room event');
    await delay(100);
  }
}

async function untilAsync(predicate: () => Promise<boolean>, timeout: number) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await predicate()) return true;
    await delay(300);
  }
  return false;
}
