/* global fetch */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createUpgradeServer } from '../../packages/managed-agent-server/distribution/bin/managed-web-upgrade.mjs';

const origin = 'https://admin.example.org';
const admin = { 'x-managed-admin': '1' };
const headers = {
  ...admin,
  origin,
  'x-managed-upgrade': '1',
  'content-type': 'application/json',
};
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'upgrade-'));
  t.after(() => rmSync(root, { recursive: true }));
  let current = '1.0.0';
  let calls = 0;
  const gate = Promise.withResolvers();
  const options = {
    origin,
    file: join(root, 'state.json'),
    inspect: async () => ({
      current,
      available: current === '1.0.0' ? '1.1.0' : null,
    }),
    upgrade: async (version, report) => {
      calls++;
      await report('install');
      await gate.promise;
      current = version;
    },
  };
  async function start() {
    const server = createUpgradeServer(options).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/managed-upgrade/v1`;
    return {
      status: (auth = admin) => fetch(base + '/status', { headers: auth }),
      apply: (version = '1.1.0', auth = headers) =>
        fetch(base + '/apply', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ version }),
        }),
      calls: () => calls,
      gate,
      start,
    };
  }
  return start();
}

test('only the proxy admin can request a same-origin staged upgrade', async (t) => {
  const api = await fixture(t);
  assert.equal((await api.status({})).status, 403);
  assert.equal(
    (
      await api.apply(undefined, {
        ...headers,
        origin: 'https://other.example.org',
      })
    ).status,
    403,
  );
  assert.equal(
    (await api.apply(undefined, { ...headers, 'x-managed-admin': '0' })).status,
    403,
  );
  assert.equal(
    (await api.apply(undefined, { ...headers, 'x-managed-upgrade': '0' }))
      .status,
    403,
  );
  assert.equal((await api.apply('../old')).status, 409);
  assert.equal(api.calls(), 0);
});

test('single flight, progress and persistent success', async (t) => {
  const api = await fixture(t);
  const replies = await Promise.all([api.apply(), api.apply()]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [202, 409]);
  assert.equal(api.calls(), 1);
  assert.deepEqual(await (await api.status()).json(), {
    phase: 'install',
    target: '1.1.0',
    current: '1.0.0',
    available: null,
  });
  api.gate.resolve();
  assert.equal((await (await api.status()).json()).phase, 'succeeded');
  const restarted = await api.start();
  assert.deepEqual(await (await restarted.status()).json(), {
    phase: 'succeeded',
    target: '1.1.0',
    current: '1.1.0',
    available: null,
  });
  assert.equal((await restarted.apply()).status, 409);
});

for (const interrupted of [false, true]) {
  test(`failed or interrupted upgrade locks out replay: interrupted=${interrupted}`, async (t) => {
    const api = await fixture(t);
    assert.equal((await api.apply()).status, 202);
    if (!interrupted) api.gate.reject(new Error('private'));
    await api.status();
    const restarted = await api.start();
    assert.deepEqual(await (await restarted.status()).json(), {
      phase: 'failed',
      current: '1.0.0',
      available: null,
      target: '1.1.0',
    });
    assert.equal((await restarted.apply()).status, 409);
    assert.equal(api.calls(), 1);
  });
}
