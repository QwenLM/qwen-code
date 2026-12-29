import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
// eslint-disable-next-line vitest/no-import-node-test -- This standalone service runs node --test.
import { test } from 'node:test';
import { createGateway } from './gateway.js';
import { call, readTicket } from './protocol.js';

test(
  'stop during an in-flight media grant cannot leave a streaming lease',
  { timeout: 10_000 },
  async () => {
    const gate = new EventEmitter();
    let deletes = 0;
    const sfu = createServer((req, res) => {
      req.resume();
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.endsWith('/UpdateParticipant')) {
        gate.once('continue', () => res.end('{}'));
        gate.emit('grant');
      } else if (req.url?.endsWith('/GetParticipant')) {
        res.end(
          JSON.stringify({
            sid: 'PA_fixture',
            permission: { canPublish: false },
          }),
        );
      } else {
        if (req.url?.endsWith('/DeleteRoom')) deletes++;
        res.end('{}');
      }
    });
    sfu.listen(0, '127.0.0.1');
    await once(sfu, 'listening');
    const sfuAddress = sfu.address();
    assert.ok(sfuAddress && typeof sfuAddress !== 'string');
    const liveKitUrl = `ws://127.0.0.1:${sfuAddress.port}`;
    const device = randomBytes(32).toString('hex');
    const worker = randomBytes(32).toString('hex');
    const gateway = createGateway({
      liveKitUrl,
      apiKey: 'fixture',
      apiSecret: 'synthetic-sfu-signing-secret',
      deviceToken: device,
      workerToken: worker,
    });
    await gateway.recover();
    gateway.server.listen(0, '127.0.0.1');
    await once(gateway.server, 'listening');
    const gatewayAddress = gateway.server.address();
    assert.ok(gatewayAddress && typeof gatewayAddress !== 'string');
    const origin = `http://127.0.0.1:${gatewayAddress.port}`;
    try {
      const ticket = await readTicket(
        await call(origin, device, '/v1/leases', 'POST'),
        liveKitUrl,
      );
      await readTicket(
        await call(origin, worker, '/v1/worker/claim', 'POST'),
        liveKitUrl,
      );
      const challenge = randomBytes(16).toString('hex');
      const path = '/v1/leases/' + ticket.leaseId;
      assert.equal(
        (await call(origin, worker, path + '/ready/' + challenge, 'POST'))
          .status,
        200,
      );
      const granting = once(gate, 'grant');
      const started = call(
        origin,
        device,
        path + '/start/' + challenge,
        'POST',
      );
      void started.catch(() => {});
      await granting;
      assert.equal((await call(origin, device, path, 'DELETE')).status, 202);
      gate.emit('continue');
      assert.equal((await started).status, 409);
      assert.equal(
        (await call(origin, worker, path + '/heartbeat', 'POST')).status,
        404,
      );
      assert.equal(deletes, 1);
    } finally {
      gate.emit('continue');
      await gateway.stop();
      await new Promise<void>((resolve) => sfu.close(() => resolve()));
    }
  },
);
