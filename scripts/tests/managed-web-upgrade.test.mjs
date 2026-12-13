/* global fetch, process */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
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
test('a symlinked coordinator runs the same activation guard as a direct launch', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'activation-'));
  t.after(() => rmSync(root, { recursive: true }));
  const bin = fileURLToPath(
    new URL(
      '../../packages/managed-agent-server/distribution/bin/',
      import.meta.url,
    ),
  );
  const link = join(root, 'current');
  symlinkSync(bin, link, 'junction');
  for (const dir of [bin, link]) {
    const result = spawnSync(
      process.execPath,
      [join(dir, 'managed-web-upgrade.mjs')],
      { encoding: 'utf8', env: {}, timeout: 10000 },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Requires systemd socket activation/);
  }
});

async function fixture(t, { stale = false, beforeInspect } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'upgrade-'));
  t.after(() => rmSync(root, { recursive: true }));
  let current = '1.0.0';
  let calls = 0;
  const gate = Promise.withResolvers();
  const options = {
    origin,
    file: join(root, 'state.json'),
    inspect: async ({ installedOnly } = {}) => {
      const versions = {
        current,
        available: current === '1.0.0' ? '1.1.0' : null,
      };
      if (!installedOnly) await beforeInspect?.();
      return versions;
    },
    upgrade: async (version, report) => {
      calls++;
      await report('install');
      await gate.promise;
      if (!stale) current = version;
    },
  };
  async function start() {
    const server = createUpgradeServer(options).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/managed-upgrade/v1`;
    return {
      status: (auth = admin) => fetch(base + '/status', { headers: auth }),
      apply: (
        version = '1.1.0',
        auth = headers,
        body = JSON.stringify({ version }),
      ) =>
        fetch(base + '/apply', {
          method: 'POST',
          headers: auth,
          body,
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

test('a stale installed version persists failure and prevents replay', async (t) => {
  const api = await fixture(t, { stale: true });
  assert.equal((await api.apply()).status, 202);
  api.gate.resolve();
  assert.equal((await (await api.status()).json()).phase, 'failed');
  assert.equal((await (await api.start()).apply()).status, 409);
  assert.equal(api.calls(), 1);
});

test('a later broken candidate does not poison a completed job', async (t) => {
  let scans = 0;
  const api = await fixture(t, {
    beforeInspect() {
      if (++scans > 1) throw new Error('Invalid next candidate');
    },
  });
  assert.equal((await api.apply()).status, 202);
  api.gate.resolve();
  for (const restart of [false, true]) {
    const server = restart ? await api.start() : api;
    assert.deepEqual(await (await server.status()).json(), {
      current: '1.1.0',
      target: '1.1.0',
      phase: 'succeeded',
      available: null,
      discoveryFailed: true,
    });
    assert.equal((await server.apply()).status, 503);
  }
});

test('caps valid apply bodies at 256 bytes', async (t) => {
  const api = await fixture(t);
  const body = JSON.stringify({ version: '1.1.0' }).padEnd(256);
  assert.equal((await api.apply(undefined, headers, body + ' ')).status, 413);
  assert.equal(api.calls(), 0);
  assert.equal((await api.apply(undefined, headers, body)).status, 202);
  api.gate.resolve();
});

test(
  'single flight, progress and persistent success',
  { timeout: 10000 },
  async (t) => {
    const both = Promise.withResolvers();
    let inspections = 0;
    const api = await fixture(t, {
      beforeInspect: () => {
        if (++inspections === 2) both.resolve();
        return both.promise;
      },
    });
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
  },
);

test(
  'late status and apply inspections cannot overwrite a completed upgrade',
  { timeout: 10000 },
  async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let inspections = 0;
    const api = await fixture(t, {
      beforeInspect() {
        if (++inspections === 2) entered.resolve();
        if (inspections <= 2) return release.promise;
        return undefined;
      },
    });
    const status = api.status();
    const apply = api.apply();
    await entered.promise;
    assert.equal((await api.apply()).status, 202);
    api.gate.resolve();
    const complete = await (await api.status()).json();
    assert.equal(complete.phase, 'succeeded');
    release.resolve();
    assert.equal((await apply).status, 409);
    assert.deepEqual(await (await status).json(), complete);
    assert.equal(api.calls(), 1);
  },
);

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
