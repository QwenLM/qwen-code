/* global console, fetch, process, queueMicrotask, ReadableStream, TextEncoder */
import childProcess, { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { createUpgradeServer } from '../../packages/managed-agent-server/distribution/bin/managed-web-upgrade.mjs';
import { upgrade as runnerUpgrade } from '../../packages/managed-agent-server/distribution/bin/managed-upgrade-runner.mjs';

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

async function fixture(t, settings = {}) {
  const { stale = false, beforeInspect } = settings;
  const root = mkdtempSync(join(tmpdir(), 'upgrade-'));
  let current = '1.0.0';
  let calls = 0;
  const gate = Promise.withResolvers();
  const options = {
    // An explicit undefined must reach the server: a destructuring default
    // would silently restore the configured origin.
    origin: 'origin' in settings ? settings.origin : origin,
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
    // Destroy keep-alive sockets and release a parked job before the root
    // removal hook runs, so a failed assertion cannot wedge teardown.
    t.after(() => {
      server.closeAllConnections();
      server.close();
      gate.resolve();
    });
    t.after(() => rmSync(root, { recursive: true, force: true }));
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
          ...(typeof body === 'string' ? {} : { duplex: 'half' }),
        }),
      getApply: (auth = admin) => fetch(base + '/apply', { headers: auth }),
      calls: () => calls,
      file: options.file,
      setCurrent: (value) => {
        current = value;
      },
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
  assert.equal(
    (await api.apply(undefined, { ...headers, 'content-type': 'text/plain' }))
      .status,
    403,
  );
  const noOrigin = { ...headers };
  delete noOrigin.origin;
  assert.equal((await api.apply(undefined, noOrigin)).status, 403);
  assert.equal((await api.apply('../old')).status, 409);
  assert.equal(api.calls(), 0);
});

test('an unset origin refuses apply even without an Origin header', async (t) => {
  const api = await fixture(t, { origin: undefined });
  const noOrigin = {
    ...admin,
    'x-managed-upgrade': '1',
    'content-type': 'application/json',
  };
  assert.equal((await api.apply(undefined, noOrigin)).status, 403);
  assert.equal(api.calls(), 0);
});

test('a failed inspection answers 503 and journals only the request', async (t) => {
  const journal = t.mock.method(console, 'error', () => {});
  const api = await fixture(t, {
    beforeInspect() {
      throw new Error('private probe output');
    },
  });
  assert.equal((await api.status()).status, 503);
  assert.equal((await api.apply()).status, 503);
  assert.equal(api.calls(), 0);
  assert.deepEqual(
    journal.mock.calls.map((call) => call.arguments),
    [
      [
        'Managed upgrade request failed: %s %s',
        'GET',
        '/managed-upgrade/v1/status',
      ],
      [
        'Managed upgrade request failed: %s %s',
        'POST',
        '/managed-upgrade/v1/apply',
      ],
    ],
  );
});

test('a stale installed version persists failure and prevents replay', async (t) => {
  const api = await fixture(t, { stale: true });
  assert.equal((await api.apply()).status, 202);
  api.gate.resolve();
  assert.equal((await (await api.status()).json()).phase, 'failed');
  assert.equal((await (await api.start()).apply()).status, 409);
  assert.equal(api.calls(), 1);
});

test('a null-version apply after success is refused without locking out', async (t) => {
  const api = await fixture(t);
  assert.equal((await api.apply()).status, 202);
  api.gate.resolve();
  assert.equal((await (await api.status()).json()).phase, 'succeeded');
  const before = readFileSync(api.file, 'utf8');
  // available is null now: only the !available clause can refuse this.
  assert.equal((await api.apply(null)).status, 409);
  assert.equal(api.calls(), 1);
  assert.equal(readFileSync(api.file, 'utf8'), before);
});

test('a corrupt state file refuses startup instead of resetting silently', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'upgrade-corrupt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  writeFileSync(file, '{not json');
  assert.throws(
    () =>
      createUpgradeServer({
        origin,
        file,
        inspect: async () => ({ current: '1.0.0', available: null }),
        upgrade: async () => {},
      }),
    SyntaxError,
  );
});

test('a rolled-back installation refuses the discovery-recovery fallback', async (t) => {
  let scans = 0;
  const api = await fixture(t, {
    beforeInspect() {
      if (++scans > 1) throw new Error('discovery broken');
    },
  });
  assert.equal((await api.apply()).status, 202);
  api.gate.resolve();
  assert.deepEqual(await (await api.status()).json(), {
    current: '1.1.0',
    target: '1.1.0',
    phase: 'succeeded',
    available: null,
    discoveryFailed: true,
  });
  api.setCurrent('1.0.0');
  assert.equal((await api.status()).status, 503);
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

test('rejects a malformed apply body and non-POST apply routes', async (t) => {
  const api = await fixture(t);
  assert.equal((await api.apply(undefined, headers, '{')).status, 400);
  assert.equal(api.calls(), 0);
  assert.equal((await api.getApply()).status, 404);
});

test('the apply body cap accumulates across streamed chunks', async (t) => {
  const api = await fixture(t);
  const streamed = (parts) =>
    new ReadableStream({
      async start(controller) {
        for (const part of parts) {
          controller.enqueue(new TextEncoder().encode(part));
          // Let the server consume each chunk before the next one lands.
          await setTimeout(20);
        }
        controller.close();
      },
    });
  assert.equal(
    (
      await api.apply(
        undefined,
        headers,
        streamed(['x'.repeat(150), 'x'.repeat(150)]),
      )
    ).status,
    413,
  );
  assert.equal(api.calls(), 0);
  const body = JSON.stringify({ version: '1.1.0' }).padEnd(256);
  assert.equal(
    (
      await api.apply(
        undefined,
        headers,
        streamed([body.slice(0, 128), body.slice(128)]),
      )
    ).status,
    202,
  );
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
    const journal = t.mock.method(console, 'error', () => {});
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
    assert.deepEqual(
      journal.mock.calls.map((call) => call.arguments),
      interrupted
        ? [['Managed upgrade interrupted at %s; marking failed', 'install']]
        : [['Managed upgrade failed at %s', 'install']],
    );
  });
}

test(
  'the running phase vocabulary ties runner, client and server',
  { timeout: 10000 },
  async (t) => {
    const version = '1.10.0';
    const installed = '/opt/qwen-managed-agent';
    const candidates = '/opt/qwen-managed-agent-candidates';
    const hooks = '/etc/qwen-managed-agent/upgrade-hooks';
    const root = `${candidates}/${version}`;
    const directories = [
      candidates,
      root,
      `${root}/bin`,
      '/etc/qwen-managed-agent',
      hooks,
    ];
    const report = `Managed Agent upgrade check: 1.9.0 -> ${version}
PASS   deployment     qwen-managed-agent-server runs ${installed}
PASS   harness-env    current
PASS   unit-files     unchanged
`;
    let active = '1.9.0';
    t.mock.method(fsPromises, 'lstat', async (file) => ({
      uid: 0,
      mode: 0o755,
      isFile: () => !directories.includes(file),
      isDirectory: () => directories.includes(file),
    }));
    t.mock.method(fsPromises, 'access', async () => {});
    t.mock.method(fsPromises, 'readdir', async () => [version]);
    t.mock.method(fsPromises, 'readFile', async (file) =>
      JSON.stringify({
        name: 'qwen-managed-agent-reference',
        version: file === `${installed}/manifest.json` ? active : version,
      }),
    );
    // The fake child pid is hard-coded; mock process.kill here so any kill
    // path reached by this suite signals the mock, never a real host group.
    const kill = t.mock.method(process, 'kill', () => true);
    t.mock.method(childProcess, 'spawn', (file, args, config) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 12345,
        stdout: config.stdio[1] === 'pipe' ? new PassThrough() : null,
        stderr: new PassThrough(),
      });
      queueMicrotask(() => {
        if (args[0] === 'install') active = version;
        child.stdout?.end(report);
        child.emit('close', 0, null);
      });
      return child;
    });
    t.mock.method(console, 'error', () => {});

    const phases = [];
    await runnerUpgrade(version, async (phase) => {
      phases.push(phase);
    });
    assert.equal(kill.mock.callCount(), 0);

    const source = readFileSync(
      new URL(
        '../../packages/web-shell/client/components/managed/ManagedUpgrade.tsx',
        import.meta.url,
      ),
      'utf8',
    );
    // Tolerate a type annotation or `as const` on the declaration, and
    // ignore comments inside the array so they cannot join the vocabulary.
    const pattern =
      /^const running(?:\s*:\s*[^=]+)? = \[([^\]]*)\](?: as const)?;/m;
    const block = pattern.exec(source);
    assert.ok(
      block,
      `client declares the running array at line start: ${pattern}`,
    );
    const body = block[1]
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    const client = [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);

    // Observe what the server actually persists: the state file at the first
    // report still holds the acceptance save, and each report is followed by
    // a synchronous save.
    active = '1.9.0';
    const stateRoot = mkdtempSync(join(tmpdir(), 'upgrade-phases-'));
    const file = join(stateRoot, 'state.json');
    const saved = [];
    const persisted = () => JSON.parse(readFileSync(file, 'utf8')).phase;
    const server = createUpgradeServer({
      origin,
      file,
      inspect: async ({ installedOnly } = {}) => ({
        current: active,
        available: installedOnly ? null : version,
      }),
      upgrade: (target, reportPhase) =>
        runnerUpgrade(target, async (phase) => {
          if (saved.length === 0) saved.push(persisted());
          await reportPhase(phase);
          saved.push(persisted());
        }),
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
      rmSync(stateRoot, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}/managed-upgrade/v1`;
    assert.equal(
      (
        await fetch(base + '/apply', {
          method: 'POST',
          headers,
          body: JSON.stringify({ version }),
        })
      ).status,
      202,
    );
    let terminal;
    for (;;) {
      terminal = await (
        await fetch(base + '/status', { headers: admin })
      ).json();
      if (['succeeded', 'failed'].includes(terminal.phase)) break;
      await setTimeout(5);
    }
    saved.push(terminal.phase);

    assert.deepEqual(client, ['preflight', ...phases]);
    assert.deepEqual(saved, [...client, 'succeeded']);
  },
);
