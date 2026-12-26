import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';

const providerToken = process.env.EXAMPLE_PROVIDER_TOKEN;
const providerId = process.env.EXAMPLE_PROVIDER_ID ?? 'example-provider';
const physicalKey =
  process.env.EXAMPLE_STORAGE_PHYSICAL_ID ?? 'example-external-worker';
const mountRoot = '/var/lib/qwen-managed-agent/workspace';
const bootstrapRoot = '/var/lib/qwen-managed-agent/bootstrap';
fs.chmodSync(mountRoot, 0o700);
fs.mkdirSync(bootstrapRoot, { recursive: true, mode: 0o700 });
fs.chmodSync(bootstrapRoot, 0o700);
const providerHost = process.env.EXAMPLE_PROVIDER_HOST ?? 'external-worker';
assert.ok(providerToken?.length >= 16);
const workers = new Map();
let listening;

function json(request, response, status, value) {
  console.log(
    `example external provider ${request.method} ${request.url} status=${status} error=${value.error ?? ''}`,
  );
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function storageRef() {
  return createHash('sha256')
    .update(
      JSON.stringify({
        physicalKey,
        providerId,
        registrationRevision: 1,
      }),
    )
    .digest('hex');
}

async function ready(record) {
  if (record.state === 'RUNNING') return;
  if (record.state === 'gone') {
    const error = new Error('Worker failed before attestation.');
    error.statusCode = 409;
    throw error;
  }
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (record.process.exitCode !== null) {
      record.state = 'gone';
      throw new Error('Worker failed before attestation.');
    }
    try {
      const response = await fetch(
        `${record.localEndpoint}${record.boot.version === 2 ? '/internal/managed-runtime/v3/attest' : '/internal/managed-runtime/v2/attest'}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${record.boot.token}` },
          body: '{}',
          signal: AbortSignal.timeout(1_000),
        },
      );
      if (response.status !== 404) {
        record.state = 'RUNNING';
        console.log(`example worker ready ${record.provisionRequestId}`);
        return;
      }
    } catch {
      // The native worker may not have opened its listener yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  record.process.kill('SIGTERM');
  record.state = 'gone';
  throw new Error('Worker did not become ready within 8 seconds.');
}

function start(boot, provisionRequestId) {
  const directory = path.join(bootstrapRoot, provisionRequestId);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const bootPath = path.join(directory, 'boot.json');
  const registrationPath = path.join(directory, 'registration.json');
  fs.writeFileSync(bootPath, JSON.stringify(boot), { mode: 0o600 });
  fs.chmodSync(bootPath, 0o600);
  fs.writeFileSync(
    registrationPath,
    JSON.stringify({
      providerId,
      physicalKey,
      aliasPath: `/aliases/${boot.workspaceId}`,
      mountRoot,
      registrationRevision: 1,
    }),
    { mode: 0o600 },
  );
  fs.chmodSync(registrationPath, 0o600);
  const args = [
    '/app/dist/cli.js',
    'managed-runtime-worker',
    '--container-boot',
    bootPath,
    '--port',
    '43190',
  ];
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const record = {
    process: child,
    boot,
    provisionRequestId,
    state: 'STARTING',
    endpoint: `http://${providerHost}:43190`,
    localEndpoint: 'http://127.0.0.1:43190',
    storage: {
      storageRef: storageRef(),
      mountRoot,
      continuity: 'confirms',
    },
  };
  child.once('exit', (code, signal) => {
    record.state = 'gone';
    record.exit = { code, signal };
    console.log(
      `example worker exited ${provisionRequestId} code=${code} signal=${signal}`,
    );
  });
  workers.set(provisionRequestId, record);
  console.log(`example worker starting ${provisionRequestId}`);
  return record;
}

async function controller(request, response) {
  if (request.method === 'GET' && request.url === '/health') {
    json(request, response, 200, { status: 'ok' });
    return;
  }
  if (request.method === 'GET' && request.url === '/example/v1/workers') {
    json(request, response, 200, {
      workers: [...workers.values()].map((worker) => ({
        provisionRequestId: worker.provisionRequestId,
        state: worker.state,
        endpoint: worker.endpoint,
        storage: worker.storage,
        exit: worker.exit,
      })),
    });
    return;
  }
  if (
    request.method !== 'POST' ||
    !['/provision', '/observe', '/reattach'].includes(request.url)
  ) {
    json(request, response, 404, { error: 'not_found' });
    return;
  }
  if (request.headers.authorization !== `Bearer ${providerToken}`) {
    json(request, response, 401, { error: 'unauthorized' });
    return;
  }
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 64 * 1024) {
        const error = new Error('Request is too large.');
        error.statusCode = 413;
        throw error;
      }
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(body.protocolVersion, 1);
    assert.match(body.provisionRequestId, /^[A-Za-z0-9._:-]{1,128}$/);
    if (request.url === '/provision') {
      assert.equal(body.boot?.provisionRequestId, body.provisionRequestId);
      const existing = workers.get(body.provisionRequestId);
      if (!existing) {
        if (
          body.boot?.mountRoot !== mountRoot ||
          body.scope?.workspaceCwd !== mountRoot
        ) {
          json(request, response, 409, {
            error: 'external_workspace_registration_mismatch',
          });
          return;
        }
        start(body.boot, body.provisionRequestId);
      }
      await ready(workers.get(body.provisionRequestId));
    }
    const worker = workers.get(body.provisionRequestId);
    if (!worker) {
      json(request, response, 200, { protocolVersion: 1, state: 'GONE' });
      return;
    }
    if (request.url === '/reattach' && worker.endpoint !== body.endpoint) {
      json(request, response, 409, {
        error: 'external_workspace_identity_mismatch',
      });
      return;
    }
    await ready(worker);
    json(request, response, 200, {
      protocolVersion: 1,
      state: 'RUNNING',
      handle: body.handle ?? { requestId: body.provisionRequestId },
      endpoint: worker.endpoint,
      storage: worker.storage,
    });
  } catch (error) {
    json(request, response, error.statusCode ?? 400, {
      error: String(error.message ?? error),
    });
  }
}

listening = createServer(controller);
listening.headersTimeout = 5_000;
listening.requestTimeout = 10_000;
listening.keepAliveTimeout = 1_000;
const providerPort = Number(process.env.EXAMPLE_PROVIDER_PORT ?? 43191);
listening.listen(providerPort, '0.0.0.0');

async function shutdown() {
  await Promise.all(
    [...workers.values()].map(async (worker) => {
      if (worker.process.exitCode === null) {
        worker.process.kill('SIGTERM');
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            if (worker.process.exitCode === null)
              worker.process.kill('SIGKILL');
            resolve();
          }, 3_000);
          timer.unref();
          worker.process.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }),
  );
  listening.close();
}
process.once('SIGTERM', () => void shutdown().finally(() => process.exit(0)));
process.once('SIGINT', () => void shutdown().finally(() => process.exit(0)));
console.log(`example external provider listening on ${providerPort}`);
