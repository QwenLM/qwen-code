import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManager } from './manager.mjs';

async function minimalFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'runner-manager-proxy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'state'));
  await mkdir(join(dir, 'logs'));
  const config = {
    repo: 'owner/repo',
    poolId: 'trial',
    image: `image@sha256:${'a'.repeat(64)}`,
    slots: 1,
    runnerGroupId: 1,
    labels: ['self-hosted', 'ecs-review-ephemeral'],
    cpus: 1,
    memory: '1g',
    pidsLimit: 100,
    ttlSeconds: 2,
    shutdownGraceSeconds: 0,
    minDiskBytes: 0,
    stateDir: join(dir, 'state'),
    logDir: join(dir, 'logs'),
  };
  const calls = [];
  const containers = new Map();
  const networks = new Map();
  let counter = 0;

  async function command(program, args, options = {}) {
    calls.push({ program, args, options });
    if (program === 'gh') {
      const path = args.find((v) => v.startsWith('/'));
      if (path.includes('generate-jitconfig')) {
        const body = JSON.parse(options.input);
        const runner = { id: ++counter, name: body.name };
        return JSON.stringify({ runner, encoded_jit_config: 'jit-secret' });
      }
      if (args.includes('DELETE')) return '';
      if (
        path.includes('/actions/runners?') ||
        path.endsWith('/actions/runners')
      ) {
        return '[]';
      }
      return JSON.stringify({ id: counter, name: 'runner', status: 'online' });
    }
    if (program === 'docker') {
      if (args[0] === 'info') return dir;
      if (args[0] === 'ps') return [...containers.keys()].join('\n');
      if (args[0] === 'network' && args[1] === 'ls')
        return [...networks.keys()].join('\n');
      if (args[0] === 'network' && args[1] === 'create') {
        const id = `net-${++counter}`;
        networks.set(id, { id });
        return id;
      }
      if (
        args[0] === 'network' &&
        args[1] === 'inspect' &&
        args.includes('{{(index .IPAM.Config 0).Gateway}}')
      ) {
        return '172.29.0.1\n';
      }
      if (args[0] === 'network' && args[1] === 'rm') {
        networks.delete(args[2]);
        return '';
      }
      if (args[0] === 'create') {
        const id = `container-${counter}`;
        containers.set(id, { id });
        return id;
      }
      if (args[0] === 'start' || args[0] === 'wait') return '0';
      if (args[0] === 'logs' || args[0] === 'cp') return '';
      if (args[0] === 'rm') {
        containers.delete(args[args.length - 1]);
        return '';
      }
      if (args[0] === 'inspect') return 'false 0';
    }
    return '';
  }

  return { config, calls, command };
}

test('modelProxy rejects a shared label, a missing bindHost, and a missing model allowlist', async (t) => {
  const f = await minimalFixture(t);
  const keyFile = join(f.config.stateDir, 'model.key');
  await writeFile(keyFile, 'real-key\n', { mode: 0o600 });

  assert.throws(
    () =>
      createManager({
        ...f.config,
        labels: ['self-hosted', 'ecs-qwen-ephemeral'],
        modelProxy: {
          upstreamBaseUrl: 'https://example.invalid/v1',
          upstreamApiKeyFile: keyFile,
        },
      }),
    /ecs-qwen-ephemeral/,
  );

  assert.throws(
    () =>
      createManager({
        ...f.config,
        labels: ['self-hosted', 'ecs-review-ephemeral'],
        dockerHost: 'ssh://runner-ctl@hz15',
        modelProxy: {
          upstreamBaseUrl: 'https://example.invalid/v1',
          upstreamApiKeyFile: keyFile,
        },
      }),
    /modelProxy\.bindHost is required/,
  );

  // An omitted allowlist would start the proxy with model validation off
  // entirely, so it is rejected rather than defaulted.
  assert.throws(
    () =>
      createManager({
        ...f.config,
        labels: ['self-hosted', 'ecs-review-ephemeral'],
        modelProxy: {
          upstreamBaseUrl: 'https://example.invalid/v1',
          upstreamApiKeyFile: keyFile,
        },
      }),
    /allowedModels is required/,
  );
});

test('modelProxy injects distinct per-slot short tokens and revokes on cleanup', async (t) => {
  const f = await minimalFixture(t);
  const keyFile = join(f.config.stateDir, 'model.key');
  await writeFile(keyFile, 'real-upstream-key\n', { mode: 0o600 });

  const started = [];
  let proxySeq = 0;
  const startModelProxy = async (opts) => {
    proxySeq += 1;
    const handle = {
      port: 41000 + proxySeq,
      bindHost: opts.bindHost,
      clientHost: opts.clientHost,
      baseUrl: `http://${opts.clientHost}:${41000 + proxySeq}`,
      token: `slot-token-${proxySeq}`,
      revoked: false,
      closed: false,
      revoke() {
        this.revoked = true;
      },
      async close() {
        this.revoked = true;
        this.closed = true;
      },
    };
    started.push({ opts, handle });
    return handle;
  };

  const manager = createManager(
    {
      ...f.config,
      modelProxy: {
        upstreamBaseUrl: 'https://example.invalid/v1',
        upstreamApiKeyFile: keyFile,
        allowedModels: ['test-model'],
        maxRequests: 250,
        maxConcurrent: 4,
      },
    },
    { command: f.command, startModelProxy },
  );

  await manager.cycle(1);
  await manager.cycle(1);

  assert.equal(started.length, 2);
  assert.equal(started[0].opts.bindHost, '172.29.0.1');
  assert.equal(started[0].opts.apiKey, 'real-upstream-key');
  assert.equal(started[0].handle.revoked, true);
  assert.equal(started[0].handle.closed, true);
  assert.equal(started[1].handle.revoked, true);
  assert.equal(started[1].handle.closed, true);

  const createCalls = f.calls.filter(
    (c) => c.program === 'docker' && c.args[0] === 'create',
  );
  assert.equal(createCalls.length, 2);
  assert.equal(
    createCalls[0].options.env.QWEN_EPHEMERAL_MODEL_PROXY_TOKEN,
    'slot-token-1',
  );
  assert.equal(
    createCalls[1].options.env.QWEN_EPHEMERAL_MODEL_PROXY_TOKEN,
    'slot-token-2',
  );
  assert.equal(
    createCalls[0].options.env.QWEN_EPHEMERAL_MODEL_PROXY_URL,
    'http://172.29.0.1:41001',
  );
  assert.ok(createCalls[0].args.includes('--security-opt'));
  assert.ok(createCalls[0].args.includes('no-new-privileges:true'));
  assert.notEqual(
    createCalls[0].options.env.OPENAI_API_KEY,
    'real-upstream-key',
  );
});

test('modelProxy fails closed when proxy close fails during cleanup', async (t) => {
  const f = await minimalFixture(t);
  const keyFile = join(f.config.stateDir, 'model.key');
  await writeFile(keyFile, 'real-upstream-key\n', { mode: 0o600 });

  let failClose = true;
  const startModelProxy = async (opts) => ({
    port: 42001,
    bindHost: opts.bindHost,
    clientHost: opts.clientHost,
    baseUrl: `http://${opts.clientHost}:42001`,
    token: 'ephemeral-token',
    revoke() {},
    async close() {
      if (failClose) throw new Error('proxy close failure');
    },
  });

  const manager = createManager(
    {
      ...f.config,
      modelProxy: {
        upstreamBaseUrl: 'https://example.invalid/v1',
        upstreamApiKeyFile: keyFile,
        allowedModels: ['test-model'],
      },
    },
    { command: f.command, startModelProxy },
  );

  await assert.rejects(manager.cycle(1), /proxy close failure/);
  await assert.rejects(manager.cycle(1), /proxy close failure/);
  failClose = false;
  await manager.cycle(1);
});

test('modelProxy revokes the slot token when container cleanup fails', async (t) => {
  const f = await minimalFixture(t);
  const keyFile = join(f.config.stateDir, 'model.key');
  await writeFile(keyFile, 'real-upstream-key\n', { mode: 0o600 });

  let failRemove = true;
  const command = (program, args, options) => {
    if (failRemove && program === 'docker' && args[0] === 'rm')
      return Promise.reject(new Error('container removal failed'));
    return f.command(program, args, options);
  };

  const started = [];
  const startModelProxy = async (opts) => {
    const handle = {
      port: 43001,
      bindHost: opts.bindHost,
      clientHost: opts.clientHost,
      baseUrl: `http://${opts.clientHost}:43001`,
      token: 'ephemeral-token',
      revoked: false,
      closed: false,
      revoke() {
        this.revoked = true;
      },
      async close() {
        this.revoked = true;
        this.closed = true;
      },
    };
    started.push(handle);
    return handle;
  };

  const manager = createManager(
    {
      ...f.config,
      modelProxy: {
        upstreamBaseUrl: 'https://example.invalid/v1',
        upstreamApiKeyFile: keyFile,
        allowedModels: ['test-model'],
      },
    },
    { command, startModelProxy },
  );

  await assert.rejects(manager.cycle(1), /container removal failed/);
  // Access is gone even though teardown is not: a failed container removal
  // must not leave the job's model bearer usable, and must not report the
  // proxy as closed either, so the slot is not replenished.
  assert.equal(started[0].revoked, true);
  assert.equal(started[0].closed, false);

  failRemove = false;
  await manager.cycle(1);
  assert.equal(started[0].closed, true);
});
