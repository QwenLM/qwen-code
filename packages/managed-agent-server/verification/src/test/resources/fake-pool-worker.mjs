import { createServer } from 'node:http';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

const MAX_SLOTS = 16;
let forceFullOnce = false;
let alwaysFull = false;
let alwaysIdentityClosing = false;
let allowStandaloneBoot = false;
let delayReadyMs = 0;
let dropReplyMarker;
let unregisterHoldMarker;
let unregisterReleaseMarker;
let dropAllReplies = false;
let dropReplays = false;
let failUnregisterOnce = false;
let foreignReadyHost = false;
let exitOnRegisterMarker = null;
for (const arg of process.argv.slice(2)) {
  if (arg === '--drop-replays') {
    dropReplays = true;
  }
  if (arg === '--drop-all-replies') {
    dropAllReplies = true;
  }
  if (arg.startsWith('--drop-reply-marker=')) {
    dropReplyMarker = arg.slice('--drop-reply-marker='.length);
  }
  if (arg.startsWith('--unregister-hold-marker=')) {
    unregisterHoldMarker = arg.slice('--unregister-hold-marker='.length);
  }
  if (arg.startsWith('--unregister-release-marker=')) {
    unregisterReleaseMarker = arg.slice('--unregister-release-marker='.length);
  }
  if (arg === '--fail-unregister-once') {
    failUnregisterOnce = true;
  }
  if (arg === '--always-full') {
    alwaysFull = true;
  }
  if (arg === '--always-identity-closing') {
    alwaysIdentityClosing = true;
  }
  if (arg === '--allow-standalone-boot') {
    allowStandaloneBoot = true;
  }
  if (arg === '--foreign-ready-host') {
    foreignReadyHost = true;
  }
  if (arg.startsWith('--delay-ready-marker=')) {
    const markerPath = arg.slice('--delay-ready-marker='.length);
    if (existsSync(markerPath)) {
      unlinkSync(markerPath);
      delayReadyMs = 1500;
    }
  }
  if (arg.startsWith('--exit-on-register-marker=')) {
    const markerPath = arg.slice('--exit-on-register-marker='.length);
    if (existsSync(markerPath)) {
      unlinkSync(markerPath);
      exitOnRegisterMarker = markerPath;
    }
  }
  if (arg.startsWith('--force-full-marker=')) {
    const markerPath = arg.slice('--force-full-marker='.length);
    if (existsSync(markerPath)) {
      unlinkSync(markerPath);
      forceFullOnce = true;
    }
  }
}

const input = await new Promise((resolve, reject) => {
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () =>
    resolve(Buffer.concat(chunks).toString('utf8')),
  );
  process.stdin.on('error', reject);
});

let boot;
try {
  boot = JSON.parse(input);
} catch {
  process.exit(1);
}

const isStandaloneBoot =
  allowStandaloneBoot &&
  boot &&
  typeof boot === 'object' &&
  boot.type === 'boot' &&
  boot.version === 2 &&
  typeof boot.token === 'string';

if (
  !isStandaloneBoot &&
  (!boot ||
    typeof boot !== 'object' ||
    boot.type !== 'pool-boot' ||
    boot.version !== 1 ||
    typeof boot.token !== 'string' ||
    typeof boot.physicalWorkerId !== 'string' ||
    typeof boot.physicalWorkerIncarnation !== 'string')
) {
  process.exit(1);
}

const slotsByToken = new Map();
const slotsById = new Map();
if (isStandaloneBoot) {
  slotsByToken.set(boot.token, boot);
  slotsById.set(identityKey(boot), boot);
}

function identityKey(slot) {
  return `${slot.runtimeInstanceId}:${slot.runtimeIncarnation}:${slot.leaseId}:${slot.epoch}`;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const url = req.url || '';

  if (url.startsWith('/internal/managed-runtime-pool/v1/')) {
    if (bearer !== boot.token) {
      send(res, 401, { code: 'managed_runtime_unauthorized' });
      return;
    }
    const body = await readJson(req);
    if (url === '/internal/managed-runtime-pool/v1/attest') {
      if (
        body.protocolVersion !== 1 ||
        body.physicalWorkerId !== boot.physicalWorkerId ||
        body.physicalWorkerIncarnation !== boot.physicalWorkerIncarnation
      ) {
        send(res, 409, { code: 'managed_runtime_identity_conflict' });
        return;
      }
      send(res, 200, {
        protocolVersion: 1,
        physicalWorkerId: boot.physicalWorkerId,
        physicalWorkerIncarnation: boot.physicalWorkerIncarnation,
        contextCount: slotsById.size,
      });
      return;
    }
    if (url === '/internal/managed-runtime-pool/v1/contexts/register') {
      if (exitOnRegisterMarker !== null) {
        process.exit(1);
      }
      if (alwaysIdentityClosing) {
        send(res, 503, { code: 'managed_runtime_pool_identity_closing' });
        return;
      }
      const slot = body.boot;
      const key = identityKey(slot);
      const isExisting = slotsById.has(key);
      if (
        !isExisting &&
        (alwaysFull || forceFullOnce || slotsById.size >= MAX_SLOTS)
      ) {
        forceFullOnce = false;
        send(res, 503, { code: 'managed_runtime_pool_full' });
        return;
      }
      slotsById.set(key, slot);
      slotsByToken.set(slot.token, slot);
      if (dropReplays && isExisting) {
        res.destroy();
        return;
      }
      if (dropReplyMarker && (dropAllReplies || !existsSync(dropReplyMarker))) {
        writeFileSync(dropReplyMarker, String(server.address().port));
        res.destroy();
        return;
      }
      send(res, 200, {
        protocolVersion: 1,
        physicalWorkerId: boot.physicalWorkerId,
        physicalWorkerIncarnation: boot.physicalWorkerIncarnation,
        runtimeInstanceId: slot.runtimeInstanceId,
        runtimeIncarnation: slot.runtimeIncarnation,
        leaseId: slot.leaseId,
        epoch: slot.epoch,
        workspaceId: slot.workspaceId,
        mountRoot: slot.mountRoot,
        contextCount: slotsById.size,
      });
      return;
    }
    if (url === '/internal/managed-runtime-pool/v1/contexts/unregister') {
      if (failUnregisterOnce) {
        failUnregisterOnce = false;
        send(res, 503, { code: 'managed_runtime_pool_unregister_failed' });
        return;
      }
      const key = identityKey(body);
      const slot = slotsById.get(key);
      if (slot) {
        slotsByToken.delete(slot.token);
        slotsById.delete(key);
        if (dropAllReplies && dropReplyMarker) {
          writeFileSync(dropReplyMarker, 'unregistered');
        }
      }
      const remainingContexts = slotsById.size;
      if (unregisterHoldMarker && unregisterReleaseMarker) {
        writeFileSync(unregisterHoldMarker, String(server.address().port));
        while (!existsSync(unregisterReleaseMarker)) {
          await delay(10);
        }
      }
      send(res, 200, {
        ...body,
        stopped: true,
        remainingContexts,
      });
      return;
    }
    send(res, 404, { code: 'not_found' });
    return;
  }

  const slot = slotsByToken.get(bearer);
  if (!slot) {
    send(res, 401, { code: 'managed_runtime_unauthorized' });
    return;
  }
  if (url === '/internal/managed-runtime/v3/attest') {
    const body = await readJson(req);
    if (
      body.protocolVersion !== 3 ||
      body.workspaceId !== slot.workspaceId ||
      body.mountRoot !== slot.mountRoot ||
      body.provisionRequestId !== slot.provisionRequestId ||
      body.tenantId !== slot.tenantId ||
      body.storageId !== slot.storageId
    ) {
      send(res, 409, { code: 'managed_runtime_identity_conflict' });
      return;
    }
    send(res, 200, {
      protocolVersion: 3,
      managedContext: 'managed-context/1',
      runtimeInstanceId: slot.runtimeInstanceId,
      runtimeIncarnation: slot.runtimeIncarnation,
      leaseId: slot.leaseId,
      epoch: slot.epoch,
      provisionRequestId: slot.provisionRequestId,
      tenantId: slot.tenantId,
      workspaceId: slot.workspaceId,
      workspaceGeneration: slot.workspaceGeneration,
      storageId: slot.storageId,
      mountRoot: slot.mountRoot,
      capabilityDigest: slot.capabilityDigest,
      isolationClass: slot.isolationClass,
    });
    return;
  }
  send(res, 404, { code: 'not_found' });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
if (delayReadyMs > 0) {
  await delay(delayReadyMs);
}
const { port } = server.address();
const ready = isStandaloneBoot
  ? {
      type: 'ready',
      version: 2,
      managedContext: 'managed-context/1',
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
      leaseId: boot.leaseId,
      epoch: boot.epoch,
      url: `http://127.0.0.1:${port}`,
    }
  : {
      type: 'pool-ready',
      version: 1,
      physicalWorkerId: boot.physicalWorkerId,
      physicalWorkerIncarnation: boot.physicalWorkerIncarnation,
      url: foreignReadyHost
        ? `http://192.0.2.1:${port}`
        : `http://127.0.0.1:${port}`,
    };

let closing = false;
const close = () => {
  if (closing) return;
  closing = true;
  server.close(() => process.exit(0));
};
process.once('SIGINT', close);
process.once('SIGTERM', close);
process.stdout.once('error', () => {
  process.exitCode = 1;
  close();
});
process.stdout.write(`${JSON.stringify(ready)}\n`);
