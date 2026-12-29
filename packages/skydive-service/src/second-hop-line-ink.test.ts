import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { dispose } from '@livekit/rtc-node';
import { openRoomDevice } from './device.js';
import type { RoomDeviceEvent } from './device.js';
import { createGateway } from './gateway.js';
import { call, readTicket } from './protocol.js';
import { pattern, provider, until } from './second-hop.fixture.js';
import { runRoomWorker } from './worker.js';

const liveKitUrl = process.env['SKYDIVE_TEST_LIVEKIT_URL'];
const python = process.env['SKYDIVE_TEST_MODEL_PYTHON'];

test(
  'line Ink reaches the consented room device before the terminal and rejects prior-layout events',
  { skip: !liveKitUrl || !python, timeout: 40_000 },
  async () => {
    assert.ok(liveKitUrl && python);
    const mock = await provider(python, 'line-ink');
    const credential = randomBytes(32).toString('hex');
    const workerCredential = randomBytes(32).toString('hex');
    const gateway = createGateway({
      liveKitUrl,
      apiKey: process.env['SKYDIVE_TEST_LIVEKIT_API_KEY'] ?? 'devkey',
      apiSecret: process.env['SKYDIVE_TEST_LIVEKIT_API_SECRET'] ?? 'secret',
      deviceToken: credential,
      workerToken: workerCredential,
      modelDestination: mock.config.destination,
      allowLineInk: true,
    });
    const stop = new AbortController();
    let running: Promise<void> | undefined;
    let device: ReturnType<typeof openRoomDevice> | undefined;
    try {
      gateway.server.listen(0, '127.0.0.1');
      await once(gateway.server, 'listening');
      const address = gateway.server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const observed: RoomDeviceEvent[] = [];
      const client = openRoomDevice(
        {
          gateway: origin,
          credential,
          liveKitUrl,
          modelDestination: mock.config.destination,
          lineInk: true,
        },
        stop.signal,
        (event) => observed.push(event),
      );
      device = client;
      void device.done.catch(() => {});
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
      running = runRoomWorker(origin, workerCredential, ticket, stop.signal, {
        model: mock.config,
      });
      void running.catch(() => {});

      const lane = () => observed.filter((event) => event.kind === 'lineInk');
      const got = (layout: number, kind: string) =>
        lane().some(
          (entry) => entry.layout === layout && entry.event['type'] === kind,
        );
      let frame = 0;
      async function sendUntil(
        layout: number,
        swapped: boolean,
        done: () => boolean,
      ) {
        await until(async () => {
          if (done()) return true;
          client.signal.throwIfAborted();
          await client.push(
            pattern(swapped),
            performance.now(),
            layout,
            ++frame * 125_000,
          );
          await delay(60);
          return done();
        }, 9000);
      }
      await until(() => observed.some(({ kind }) => kind === 'ready'));
      await sendUntil(1, false, () => got(1, 'response.text.delta'));
      assert.equal(got(1, 'response.done'), false);
      await sendUntil(2, true, () => got(2, 'response.text.delta'));
      assert.ok(mock.observed('late-line'));
      assert.deepEqual(
        observed
          .filter((event) => event.kind === 'observed')
          .map(({ layout }) => layout),
        [1, 2],
      );
      assert.ok(
        observed.findIndex(
          (event) => event.kind === 'observed' && event.layout === 2,
        ) <
          observed.findIndex(
            (event) => event.kind === 'lineInk' && event.layout === 2,
          ),
      );
      assert.equal(got(2, 'response.done'), false);
      await sendUntil(2, false, () => got(2, 'response.done'));
      assert.deepEqual(
        lane().map(({ layout, event }) => [layout, event['type']]),
        [
          [1, 'response.created'],
          [1, 'response.text.delta'],
          [2, 'response.created'],
          [2, 'response.text.delta'],
          [2, 'response.text.delta'],
          [2, 'response.text.delta'],
          [2, 'response.text.delta'],
          [2, 'response.text.done'],
          [2, 'response.done'],
        ],
      );
      assert.equal(
        observed.some(({ kind }) => kind === 'text'),
        false,
      );
      const complete = lane().at(-1)?.event as {
        response: { id: string; status: string };
      };
      assert.equal(complete.response.id, 'ink_new');
      assert.equal(complete.response.status, 'completed');
      const text = lane().find(
        ({ event }) => event['type'] === 'response.text.done',
      );
      assert.ok(text && typeof text.event['text'] === 'string');
      assert.ok(Buffer.byteLength(JSON.stringify(text)) > 8192);
      assert.ok(Buffer.byteLength(text.event['text']) <= 8192);
      await sendUntil(2, true, () =>
        observed.some(
          (event) =>
            event.kind === 'responseTarget' &&
            event.responseId === 'ink_cancel',
        ),
      );
      await client.cancelResponse('ink_cancel');
      await until(() =>
        observed.some(
          (event) =>
            event.kind === 'responseCancelled' &&
            event.responseId === 'ink_cancel',
        ),
      );
      assert.ok(mock.observed('cancel'));
      assert.ok(
        !lane().some(({ event }) => event['event_id'] === 'late_cancel_delta'),
      );
    } finally {
      stop.abort();
      await device?.done.catch(() => {});
      await running?.catch(() => {});
      await gateway.stop();
      await mock.stop();
      await dispose();
    }
  },
);
