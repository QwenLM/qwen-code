import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dispose, VideoBufferType } from '@livekit/rtc-node';
import { RoomServiceClient } from 'livekit-server-sdk';
import { createGateway } from './gateway.js';
import { call, readTicket, roomName } from './protocol.js';
import { runRoomWorker } from './worker.js';

const liveKitUrl = process.env['SKYDIVE_TEST_LIVEKIT_URL'];
const native = process.env['SKYDIVE_TEST_NATIVE_ROOM_CLIENT'];
const stops = native
  ? ['native']
  : [
      'EOF',
      'partial header',
      'partial frame',
      'EOF during renewal',
      ...(process.platform === 'win32' ? [] : ['SIGTERM']),
    ];

after(async () => {
  if (liveKitUrl) await dispose();
});

for (const shutdown of stops) {
  test(
    native
      ? 'the native room peer publishes synthetic pixels over its private pipe and revokes on Stop'
      : 'the native device pipe publishes its consented NV12 frame and revokes on ' +
          shutdown,
    { skip: !liveKitUrl, timeout: 45_000 },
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
      const gateway = createGateway({
        liveKitUrl,
        apiKey,
        apiSecret,
        deviceToken,
        workerToken,
      });
      let pendingRenewal: ServerResponse | undefined;
      if (shutdown === 'EOF during renewal') {
        gateway.server.prependListener('request', (request, response) => {
          if (request.method !== 'POST' || !request.url?.endsWith('/renew'))
            return;
          pendingRenewal = response;
          // Hold the response so EOF arrives while renewal is in flight.
          response.end = () => response;
        });
      }
      gateway.server.listen(0, '127.0.0.1');
      await once(gateway.server, 'listening');
      const address = gateway.server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const entry =
        process.env['SKYDIVE_TEST_ROOM_PUBLISHER'] ??
        fileURLToPath(new URL('./device-main.js', import.meta.url));
      const args = native
        ? process.platform === 'win32'
          ? ['--test-room-client']
          : []
        : [entry];
      const child = spawn(native ?? process.execPath, args, {
        signal: AbortSignal.timeout(36_000),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          SKYDIVE_GATEWAY_URL: origin,
          SKYDIVE_LIVEKIT_URL: liveKitUrl,
          SKYDIVE_DEVICE_TOKEN: deviceToken,
          SKYDIVE_MODEL_API_HOST: '',
          SKYDIVE_TEST_NODE: process.execPath,
          SKYDIVE_TEST_ROOM_ENTRY: entry,
        },
      });
      const exit = once(child, 'exit');
      void exit.catch(() => {});
      child.stdin.on('error', () => {});
      child.stdout.resume();
      const lines = createInterface(child.stderr);
      const events = lines[Symbol.asyncIterator]();
      const stop = new AbortController();
      let running: Promise<void> | undefined;
      const verified = new Map<number, boolean>();
      try {
        const deadline = AbortSignal.timeout(4000);
        let claimed: Response;
        for (;;) {
          deadline.throwIfAborted();
          claimed = await call(origin, workerToken, '/v1/worker/claim', 'POST');
          if (claimed.status !== 204 && claimed.status !== 503) break;
          await delay(50, undefined, { signal: deadline });
        }
        assert.equal(claimed.status, 200, 'worker lease claim failed');
        const ticket = await readTicket(claimed, liveKitUrl);
        const name = roomName(ticket.leaseId);
        const standby = await rooms.listParticipants(name);
        assert.ok(
          standby.every(
            ({ permission, tracks }) =>
              !permission?.canPublish && !tracks.length,
          ),
        );

        running = runRoomWorker(origin, workerToken, ticket, stop.signal, {
          inspectFrame(frame, observation) {
            const luma = frame.convert(VideoBufferType.I420).getPlane(0);
            const left = luma?.[Math.floor(frame.width / 4)] ?? 0;
            const right = luma?.[Math.floor((frame.width * 3) / 4)] ?? 0;
            verified.set(
              observation.layout,
              observation.layout === 1 ? left + 75 < right : right + 75 < left,
            );
          },
        });
        void running.catch(() => {});
        if (native) {
          assert.deepEqual(await exit, [0, null]);
          assert.deepEqual(
            [...verified],
            [
              [1, true],
              [2, true],
            ],
          );
          assert.deepEqual(await rooms.listRooms([name]), []);
          return;
        }
        async function event(): Promise<{
          kind: unknown;
          width?: number;
          height?: number;
          layout?: number;
        }> {
          const line = await events.next();
          assert.equal(
            line.done,
            false,
            'device exited before completing the IPC exchange',
          );
          return JSON.parse(line.value);
        }
        assert.deepEqual(await event(), { kind: 'ready' });
        const width = 960;
        const height = 540;
        const header = 17;
        const frame = Buffer.alloc(header + (width * height * 3) / 2, 128);
        frame[0] = 0x11;
        frame.writeUInt16BE(width, 1);
        frame.writeUInt16BE(height, 3);
        let captureUs = 1n;
        for (const layout of [1, 2]) {
          frame.writeUInt32BE(layout, 5);
          for (let row = 0; row < height; row++) {
            const start = header + row * width;
            const middle = start + width / 2;
            frame.fill(layout === 1 ? 40 : 200, start, middle);
            frame.fill(layout === 1 ? 200 : 40, middle, start + width);
          }
          let observed = false;
          for (let attempt = 0; attempt < 20 && !observed; attempt++) {
            // Pipe writes may divide both the header and the pixels.
            frame.writeBigUInt64BE(captureUs, 9);
            captureUs += 130_000n;
            child.stdin.write(frame.subarray(0, 2));
            child.stdin.write(frame.subarray(2));
            for (;;) {
              const message = await event();
              if (message.kind === 'consumed') break;
              assert.deepEqual(message, {
                kind: 'observed',
                width,
                height,
                layout,
              });
              assert.equal(observed, false);
              observed = true;
            }
            if (!observed) await delay(130);
          }
          assert.ok(observed, `Worker did not acknowledge layout ${layout}`);
          await delay(130);
        }
        assert.deepEqual(
          [...verified],
          [
            [1, true],
            [2, true],
          ],
        );
        switch (shutdown) {
          case 'EOF during renewal':
            for (let attempt = 0; attempt < 45 && !pendingRenewal; attempt++) {
              frame.writeBigUInt64BE((captureUs += 130_000n), 9);
              child.stdin.write(frame);
              assert.deepEqual(await event(), { kind: 'consumed' });
              await delay(130);
            }
            assert.ok(
              pendingRenewal,
              'device must be waiting for lease renewal',
            );
            child.stdin.end();
            break;
          case 'SIGTERM':
            assert.ok(child.kill('SIGTERM'));
            break;
          case 'partial header':
            child.stdin.end(frame.subarray(0, 2));
            break;
          case 'partial frame':
            child.stdin.end(frame.subarray(0, header + 2));
            break;
          default:
            child.stdin.end();
        }
        const status = await exit;
        assert.deepEqual(await rooms.listRooms([name]), []);
        const expected = shutdown.startsWith('partial') ? 1 : 0;
        assert.deepEqual(
          status,
          [expected, null],
          'unexpected device exit status',
        );
      } finally {
        pendingRenewal?.destroy();
        lines.close();
        child.stdin.destroy();
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL');
        await exit.catch(() => {});
        stop.abort();
        await running?.catch(() => {});
        await gateway.stop();
      }
    },
  );
}
