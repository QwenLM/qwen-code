import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { dispose } from '@livekit/rtc-node';
import { fixtureOrigin, parseActionFeedback } from './action-feedback.js';
import { openRoomDevice } from './device.js';
import type { RoomDeviceEvent } from './device.js';
import { createGateway } from './gateway.js';
import { call, readTicket } from './protocol.js';
import { pattern, provider, until } from './second-hop.fixture.js';
import { runRoomWorker } from './worker.js';

const liveKitUrl = process.env['SKYDIVE_TEST_LIVEKIT_URL'];
const python = process.env['SKYDIVE_TEST_MODEL_PYTHON'];
const nativeSnapshot = process.env['SKYDIVE_TEST_NATIVE_ACTION_RECEIPTS'];

test(
  'room takeover forwards the persisted receipt and reconciles against a new decoded pattern',
  {
    skip:
      (!fixtureOrigin(liveKitUrl, 'ws:') || !python) &&
      'Requires a loopback LiveKit and the mock model',
    timeout: 40_000,
  },
  async (context) => {
    assert.ok(liveKitUrl && python);
    const scope = {
      sessionEpoch: 1,
      taskRevision: 1,
      batchId: '23e73648-0918-4390-a54b-38ded11979c0',
    };
    const receipt = parseActionFeedback({
      ...scope,
      type: 'action.receipts',
      controlEpoch: 7,
      receiptVersion: 1,
      receipts: nativeSnapshot
        ? (JSON.parse(await readFile(nativeSnapshot, 'utf8')) as unknown)
        : [
            {
              seq: 1,
              commandId: '7984f3e5-5682-48a9-ac61-1807d5c4c733',
              disposition: 'observed',
            },
            {
              seq: 2,
              commandId: '4b842813-b5da-4503-b7f5-d2a3e1fc71d8',
              disposition: 'skipped',
            },
          ],
    });
    assert.equal(receipt.type, 'action.receipts');
    assert.deepEqual(
      receipt.receipts.map(({ disposition }) => disposition),
      ['observed', 'skipped'],
    );
    context.diagnostic(
      nativeSnapshot
        ? 'Using reopened AppKit SQLite receipts'
        : 'Using synthetic receipt metadata',
    );
    const commandIds = receipt.receipts.map(({ commandId }) => commandId);
    const mock = await provider(python, 'action-feedback');
    const credential = randomBytes(32).toString('hex');
    const workerCredential = randomBytes(32).toString('hex');
    const gateway = createGateway({
      liveKitUrl,
      apiKey: process.env['SKYDIVE_TEST_LIVEKIT_API_KEY'] ?? 'devkey',
      apiSecret: process.env['SKYDIVE_TEST_LIVEKIT_API_SECRET'] ?? 'secret',
      deviceToken: credential,
      workerToken: workerCredential,
      modelDestination: mock.config.destination,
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
      const events: RoomDeviceEvent[] = [];
      const client = openRoomDevice(
        {
          gateway: origin,
          credential,
          liveKitUrl,
          modelDestination: mock.config.destination,
          actionFixture: true,
        },
        stop.signal,
        (event) => events.push(event),
      );
      device = client;
      void device.done.catch(() => {});
      let claimed: Response | undefined;
      await until(async () => {
        const response = await call(
          origin,
          workerCredential,
          '/v1/worker/claim',
          'POST',
        );
        if (response.status === 204 || response.status === 503) return false;
        assert.equal(response.status, 200);
        claimed = response;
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
        actionFixture: { ...scope, controlEpoch: 7, commandIds },
      });
      void running.catch(() => {});

      const frames = () =>
        events.filter((event) => event.kind === 'fixtureObservation');
      const firstHop = () =>
        events.filter((event) => event.kind === 'fixtureFirstHop');
      const acks = () =>
        events.filter((event) => event.kind === 'fixtureActionAck');
      let captureUs = 0;
      async function sendUntil(
        layout: number,
        swapped: boolean,
        when: () => boolean,
        confirm = false,
      ) {
        await until(async () => {
          if (when()) return true;
          client.signal.throwIfAborted();
          const frame = pattern(swapped);
          if (confirm) {
            for (let y = 0; y < frame.height; y++) {
              frame.data.fill(
                75,
                y * frame.width + frame.width / 2,
                (y + 1) * frame.width,
              );
            }
          }
          await client.push(
            frame,
            performance.now(),
            layout,
            (captureUs += 125_000),
          );
          await delay(100);
          return when();
        });
      }
      await until(() => events.some(({ kind }) => kind === 'ready'));
      const nack = {
        ...scope,
        type: 'input.nack',
        oldControlEpoch: 7,
        newControlEpoch: 8,
        cutoffSeq: 2,
        reason: 'user_input',
      } as const;
      await assert.rejects(
        () => client.sendActionFeedback(nack),
        /No negotiated room action fixture/,
      );
      await sendUntil(
        1,
        false,
        () =>
          frames().length > 0 &&
          events.some(({ kind }) => kind === 'fixtureActionReady'),
      );
      const firstFrame = frames().at(-1)!.frameId;
      assert.ok(mock.observed('action-first-picture'));
      await client.sendActionFeedback(nack);
      await until(() => mock.observed('action-nack'));
      assert.equal(
        acks().length,
        0,
        'Takeover is independent of receipt acknowledgement',
      );
      await client.sendActionFeedback(receipt);
      await until(() => acks().length === 1);
      assert.deepEqual(acks()[0]!.event, {
        ...scope,
        type: 'action.receipts.ack',
        controlEpoch: 7,
        receiptVersion: 1,
      });
      await client.sendActionFeedback(receipt);
      await until(() => acks().length === 2);
      assert.deepEqual(acks()[1], acks()[0]);
      assert.equal(
        mock.events.filter(({ kind }) => kind === 'action-receipts').length,
        1,
      );
      assert.equal(mock.observed('action-corrected'), false);

      await client.push(
        pattern(true),
        performance.now() - 500,
        2,
        (captureUs += 125_000),
      );
      await assert.rejects(
        () =>
          client.sendActionFeedback({
            ...scope,
            type: 'input.resume',
            controlEpoch: 8,
            receiptVersion: 1,
            frameId: firstFrame,
          }),
        /Resume requires the current layout observation/,
      );
      await sendUntil(
        2,
        true,
        () =>
          (firstHop().at(-1)?.frameId ?? 0) > firstFrame &&
          mock.observed('action-withheld-frame'),
      );
      const unconfirmed = firstHop().at(-1)!.frameId;
      assert.equal(frames().at(-1)!.frameId, firstFrame);
      await assert.rejects(
        () =>
          client.sendActionFeedback({
            ...scope,
            type: 'input.resume',
            controlEpoch: 8,
            receiptVersion: 1,
            frameId: unconfirmed,
          }),
        /Resume requires the current layout observation/,
      );
      await sendUntil(
        2,
        true,
        () =>
          (frames().at(-1)?.frameId ?? 0) > unconfirmed &&
          mock.observed('action-next-picture'),
        true,
      );
      const frameId = frames().at(-1)!.frameId;
      await sendUntil(
        2,
        true,
        () => (frames().at(-1)?.frameId ?? 0) > frameId,
        true,
      );
      const continuation = {
        ...scope,
        type: 'input.resume',
        controlEpoch: 8,
        receiptVersion: 1,
        frameId,
      } as const;
      await client.sendActionFeedback(continuation);
      await until(
        () => acks().length === 3 && mock.observed('action-corrected'),
      );
      assert.deepEqual(acks()[2]!.event, {
        ...scope,
        type: 'action.resume.ack',
        controlEpoch: 8,
        receiptVersion: 1,
        frameId,
        remaining: [commandIds[1]],
      });
      await client.sendActionFeedback(continuation);
      await until(() => acks().length === 4);
      assert.deepEqual(acks()[3], acks()[2]);
      assert.deepEqual(
        mock.events
          .filter(({ kind }) => kind.startsWith('action-'))
          .map(({ kind }) => kind),
        [
          'action-first-picture',
          'action-nack',
          'action-receipt-arrival',
          'action-receipts',
          'action-withheld-frame',
          'action-next-picture',
          'action-corrected',
        ],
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
