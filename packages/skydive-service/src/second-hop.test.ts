import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dispose } from '@livekit/rtc-node';
import { createGateway } from './gateway.js';
import { openModelPeer } from './model-peer.js';
import { bailianDestination, call, readTicket } from './protocol.js';
import {
  pattern,
  provider,
  tone,
  until,
  verifyRoomMedia,
} from './second-hop.fixture.js';
import { runRoomWorker } from './worker.js';

const python = process.env['SKYDIVE_TEST_MODEL_PYTHON'];
const liveKit = process.env['SKYDIVE_TEST_LIVEKIT_URL'];

after(async () => {
  if (liveKit && python) await dispose();
});

test('only a registered Bailian origin can configure production model signaling', () => {
  assert.throws(() => bailianDestination('http://127.0.0.1'));
  assert.throws(() =>
    bailianDestination('https://workspace.cn-beijing.maas.aliyuncs.com/other'),
  );
  assert.throws(() =>
    bailianDestination(
      'https://workspace.cn-beijing.maas.aliyuncs.com.example.com',
    ),
  );
  assert.equal(
    bailianDestination('https://workspace.cn-beijing.maas.aliyuncs.com'),
    'https://workspace.cn-beijing.maas.aliyuncs.com/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime',
  );
});

test(
  'wrong model confirmation and local stop both close the media gate',
  { skip: !python, timeout: 30_000 },
  async () => {
    assert.ok(python);
    for (const mode of [
      'mismatch',
      'hold',
      'low-level',
      'voice-refused',
      'playback-refused',
    ] as const) {
      const mock = await provider(python, mode);
      const scope = new AbortController();
      let failed = false;
      const peer = openModelPeer(
        mock.config,
        scope.signal,
        () => {},
        () => {
          failed = true;
        },
      );
      try {
        await until(() => {
          peer.push(pattern(false));
          return (
            mock.observed('configured') || mock.observed('failed') || failed
          );
        }).catch((error: unknown) => {
          throw new Error(JSON.stringify(mock.events), { cause: error });
        });
        if (mode.endsWith('-refused') || mode === 'low-level') {
          await until(() => failed);
          assert.ok(
            failed && !mock.observed('configured'),
            JSON.stringify(mock.events),
          );
        } else {
          assert.ok(mock.observed('configured'), JSON.stringify(mock.events));
          if (mode === 'mismatch') await until(() => failed);
        }
        scope.abort();
        peer.push(pattern(true));
        assert.equal(
          mock.observed('early') ||
            mock.observed('decoded') ||
            mock.observed('failed'),
          false,
        );
      } finally {
        scope.abort();
        await peer.close();
        await mock.stop();
      }
    }
  },
);

test(
  'LiveKit worker forwards changing H.264 frames to the independent model peer',
  { skip: !liveKit || !python, timeout: 45_000 },
  async () => {
    assert.ok(python && liveKit);
    await verifyRoomMedia(python, liveKit, false);
  },
);

test(
  'the device publisher gates microphone epochs and cancels a pinned response through the room',
  {
    skip: !liveKit || !python,
    timeout: 45_000,
  },
  async () => {
    assert.ok(python && liveKit);
    const mock = await provider(python, 'voice-cancel');
    const destination = bailianDestination(
      'https://fixture.cn-beijing.maas.aliyuncs.com',
    );
    const network = globalThis.fetch;
    // Keep the production destination checks in the device and gateway. Route
    // only the fixture's registered model request to a loopback responder.
    globalThis.fetch = (input, init) =>
      network(input === destination ? mock.config.destination : input, init);
    const deviceToken = randomBytes(32).toString('hex');
    const workerToken = randomBytes(32).toString('hex');
    const gateway = createGateway({
      liveKitUrl: liveKit,
      apiKey: process.env['SKYDIVE_TEST_LIVEKIT_API_KEY'] ?? 'devkey',
      apiSecret: process.env['SKYDIVE_TEST_LIVEKIT_API_SECRET'] ?? 'secret',
      deviceToken,
      workerToken,
      modelDestination: destination,
      allowMicrophone: true,
    });
    const abort = new AbortController();
    let running: Promise<void> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let exit: Promise<unknown[]> | undefined;
    try {
      gateway.server.listen(0, '127.0.0.1');
      await once(gateway.server, 'listening');
      const address = gateway.server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const publisher = spawn(
        process.execPath,
        [fileURLToPath(new URL('./device-main.js', import.meta.url))],
        {
          stdio: ['pipe', 'ignore', 'pipe'],
          env: {
            SKYDIVE_GATEWAY_URL: origin,
            SKYDIVE_LIVEKIT_URL: liveKit,
            SKYDIVE_DEVICE_TOKEN: deviceToken,
            SKYDIVE_MODEL_API_HOST:
              'https://fixture.cn-beijing.maas.aliyuncs.com',
            SKYDIVE_DEVICE_MICROPHONE: '1',
          },
        },
      );
      child = publisher;
      exit = once(publisher, 'exit');
      void exit.catch(() => {});
      publisher.stdin.on('error', () => {});
      const events: Array<{
        kind: string;
        epoch?: number;
        responseId?: string;
        text?: string;
      }> = [];
      const replies = new EventEmitter();
      createInterface(publisher.stderr).on('line', (line) => {
        const event = JSON.parse(line);
        events.push(event);
        if (event.kind === 'consumed') replies.emit('consumed');
      });
      const has = (kind: string, epoch?: number) =>
        events.some(
          (evt) =>
            evt.kind === kind && (epoch === undefined || evt.epoch === epoch),
        );
      let claimed: Response | undefined;
      await until(async () => {
        const response = await call(
          origin,
          workerToken,
          '/v1/worker/claim',
          'POST',
        );
        if (response.status === 204 || response.status === 503) return false;
        assert.equal(response.status, 200);
        claimed = response;
        return true;
      }, 5000);
      assert.ok(claimed);
      const ticket = await readTicket(claimed, liveKit, destination);
      running = runRoomWorker(origin, workerToken, ticket, abort.signal, {
        model: { ...mock.config, destination },
      });
      void running.catch(() => {});
      async function write(
        format: number,
        epoch: number,
        clock: number,
        data?: Uint8Array,
      ) {
        const header = Buffer.alloc(17);
        header[0] = format;
        if (format === 0x11) {
          header.writeUInt16BE(64, 1);
          header.writeUInt16BE(48, 3);
        } else if (format === 0x31) {
          assert.ok(data);
          header.writeUInt16BE(data.byteLength, 1);
        }
        header.writeUInt32BE(epoch, 5);
        header.writeBigUInt64BE(BigInt(clock), 9);
        const ack = once(replies, 'consumed', {
          signal: AbortSignal.timeout(3500),
        });
        publisher.stdin.write(data ? Buffer.concat([header, data]) : header);
        await ack;
      }
      await until(() => has('ready'));
      let frame = 0;
      async function pulse(swapped = false) {
        await write(0x11, 1, ++frame * 125_000, pattern(swapped).data);
      }
      await until(async () => {
        await pulse();
        return has('microphoneReady');
      }, 12_000);
      assert.ok(has('observed'));
      await write(0x21, 1, 0);
      await until(() => has('microphoneActive', 1));
      let samples = 0;
      async function play(hz: number, epoch: number) {
        const data = Buffer.alloc(1920);
        tone(hz).data.forEach((value, index) =>
          data.writeInt16LE(value, index * 2),
        );
        for (let index = 0; index < 25; index++) {
          if (index % 5 === 0) await pulse();
          await write(0x23, epoch, 1 + samples++ * 20_000, data);
          await delay(20);
        }
      }
      await play(400, 1);
      await until(() =>
        mock.events.some(
          (evt) => evt.kind === 'audio-tone' && evt.tone === 'low',
        ),
      );
      await write(0x22, 1, 0);
      assert.ok(has('microphoneStopped', 1));
      await write(0x21, 2, 0);
      await until(() => has('microphoneActive', 2));
      await play(2200, 1);
      await play(1000, 2);
      await until(() =>
        mock.events.some(
          (evt) => evt.kind === 'audio-tone' && evt.tone === 'high',
        ),
      );
      assert.equal(
        mock.events.some(
          (evt) => evt.kind === 'audio-tone' && evt.tone === 'muted',
        ),
        false,
      );
      await write(0x22, 2, 0);
      assert.ok(has('microphoneStopped', 2));
      await until(async () => {
        await pulse();
        return events.some(
          (event) =>
            event.kind === 'responseTarget' &&
            event.responseId === 'resp_first',
        );
      });
      await write(0x31, 1, 0, Buffer.from('resp_first'));
      await until(async () => {
        await pulse(true);
        return events.some(
          (event) =>
            event.kind === 'text' &&
            event.text === 'Next response after cancellation.',
        );
      });
      assert.deepEqual(
        events.filter((event) => event.kind === 'responseCancelled'),
        [{ kind: 'responseCancelled', responseId: 'resp_first' }],
      );
      assert.equal(
        events.some((event) => event.text === 'Never display this.'),
        false,
      );
      assert.ok(mock.observed('post-cancel-video'));
      assert.equal(
        mock.events.filter((event) => event.kind === 'cancel').length,
        1,
      );
      publisher.stdin.end();
      await exit;
      await until(
        async () =>
          (await call(origin, workerToken, '/v1/leases/' + ticket.leaseId))
            .status === 404,
      );
    } finally {
      if (child?.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await exit?.catch(() => {});
      abort.abort();
      await running?.catch(() => {});
      await gateway.stop();
      await mock.stop();
      globalThis.fetch = network;
    }
  },
);

test(
  'the model transport closes on natural completion, a competing response or an invalid cancellation terminal',
  { skip: !python, timeout: 40_000 },
  async () => {
    assert.ok(python);
    for (const mode of [
      'cancel-completed',
      'cancel-overlap',
      'cancel-wrong-id',
      'cancel-timeout',
    ] as const) {
      const mock = await provider(python, mode);
      const scope = new AbortController();
      let failed = false;
      let target: string | null = null;
      const confirmed: string[] = [];
      const text: string[] = [];
      const peer = openModelPeer(
        mock.config,
        scope.signal,
        (value) => text.push(value),
        () => {
          failed = true;
        },
        undefined,
        {
          target: (id) => {
            target = id;
          },
          cancelled: (id) => confirmed.push(id),
        },
      );
      try {
        await until(() => {
          peer.push(pattern(false));
          return target === 'resp_first';
        });
        assert.equal(peer.cancelResponse('resp_replacement'), false);
        assert.equal(peer.cancelResponse('resp_first'), true);
        assert.equal(peer.cancelResponse('resp_first'), false);
        await until(() => failed, 3500);
        assert.equal(
          mock.events.filter((event) => event.kind === 'cancel').length,
          1,
        );
        assert.deepEqual(confirmed, []);
        assert.deepEqual(text, []);
      } finally {
        scope.abort();
        await peer.close();
        await mock.stop();
      }
    }
  },
);
