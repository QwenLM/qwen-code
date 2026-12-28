/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SHELL_CONTROL_PATH,
  WORKER_HOLD_FILENAME,
  WORKER_LOG_FILENAME,
} from './hosted-worker-status-proxy.mjs';

const PROXY_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'hosted-worker-status-proxy.mjs',
);

const FAKE_WORKER_SOURCE = `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const boot = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const received = [];

const server = createServer(async (req, res) => {
  const bodyChunks = [];
  for await (const chunk of req) bodyChunks.push(chunk);
  const raw = Buffer.concat(bodyChunks).toString('utf8');
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch {}
  received.push({ method: req.method, url: req.url, parsed });

  if (req.url === '/echo-received') {
    res.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      'X-Qwen-Managed-Runtime-Incarnation': boot.runtimeIncarnation,
    });
    res.end(JSON.stringify({ received, bootVersion: boot.version }));
    return;
  }

  res.writeHead(200, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json',
    'X-Qwen-Managed-Runtime-Incarnation': boot.runtimeIncarnation,
  });
  res.end(JSON.stringify({
    protocolVersion: 1,
    operationId: parsed?.operation?.operationId ?? 'op',
    state: parsed?.operation?.kind === 'shell-terminate' ? 'exited' : 'running',
  }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const ready = {
  type: 'ready',
  version: boot.version,
  ...(boot.managedContext ? { managedContext: boot.managedContext } : {}),
  runtimeInstanceId: boot.runtimeInstanceId,
  runtimeIncarnation: boot.runtimeIncarnation,
  leaseId: boot.leaseId,
  epoch: boot.epoch,
  url: \`http://127.0.0.1:\${port}\`,
};
process.stdout.write(\`\${JSON.stringify(ready)}\\n\`);
writeFileSync(process.argv[2], String(port), 'utf8');

const shutdown = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`;

const children: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // already exited
          }
          resolve();
        }, 3_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function spawnWrappedWorker(bootRecord: Record<string, unknown>, dir: string) {
  const fakeWorkerPath = path.join(dir, 'fake-worker.mjs');
  const upstreamPortFile = path.join(dir, 'upstream-port.txt');
  writeFileSync(fakeWorkerPath, FAKE_WORKER_SOURCE, 'utf8');

  const child = spawn(
    process.execPath,
    [PROXY_SCRIPT, process.execPath, fakeWorkerPath, upstreamPortFile],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  children.push(child);

  const readyPromise = new Promise<Record<string, unknown>>(
    (resolve, reject) => {
      let buffer = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const newline = buffer.indexOf('\n');
        if (newline !== -1) {
          try {
            resolve(
              JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>,
            );
          } catch (error) {
            reject(error);
          }
        }
      });
      child.once('exit', (code, signal) =>
        reject(new Error(`proxy exited early code=${code} signal=${signal}`)),
      );
    },
  );

  child.stdin?.end(JSON.stringify(bootRecord));
  return { child, readyPromise, upstreamPortFile };
}

function readShellLog(dir: string) {
  const file = path.join(dir, WORKER_LOG_FILENAME);
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('hosted-worker-status-proxy', () => {
  it('rewrites the ready URL, streams headers verbatim, and parks/aborts held shell-status calls', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fg8d-worker-proxy-'));
    tempDirs.push(dir);

    const boot = {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      runtimeInstanceId: 'rt-1',
      runtimeIncarnation: 'inc-1',
      leaseId: 'lease-1',
      epoch: 1,
      mountRoot: dir,
    };
    const { child, readyPromise, upstreamPortFile } = spawnWrappedWorker(
      boot,
      dir,
    );
    const ready = await readyPromise;
    const upstreamPort = Number(readFileSync(upstreamPortFile, 'utf8'));

    expect(ready['type']).toBe('ready');
    expect(ready['version']).toBe(2);
    expect(ready['managedContext']).toBe('managed-context/1');
    expect(ready['runtimeIncarnation']).toBe('inc-1');
    const proxyUrl = new URL(String(ready['url']));
    expect(proxyUrl.hostname).toBe('127.0.0.1');
    expect(Number(proxyUrl.port)).not.toBe(upstreamPort);

    // Non-shell route streams headers unchanged.
    const echoBefore = await fetch(new URL('/echo-received', proxyUrl));
    expect(echoBefore.status).toBe(200);
    expect(echoBefore.headers.get('cache-control')).toBe('no-store');
    expect(echoBefore.headers.get('x-qwen-managed-runtime-incarnation')).toBe(
      'inc-1',
    );
    expect(echoBefore.headers.get('content-encoding')).toBeNull();

    // Arm the hold file and send a shell-status call that times out on the client.
    const holdFile = path.join(dir, WORKER_HOLD_FILENAME);
    writeFileSync(holdFile, 'hold\n', 'utf8');

    const controller = new AbortController();
    const parkedFetch = fetch(new URL(SHELL_CONTROL_PATH, proxyUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: 1,
        runtimeSessionId: 'rs-1',
        operation: {
          kind: 'shell-status',
          operationId: 'op-parked',
          targetOperationId: 'target-1',
        },
      }),
      signal: controller.signal,
    });

    await waitFor(() => {
      try {
        return readShellLog(dir).some(
          (entry) =>
            entry['kind'] === 'shell-status' && entry['action'] === 'parked',
        );
      } catch {
        return false;
      }
    });

    controller.abort();
    await expect(parkedFetch).rejects.toThrow();

    await waitFor(() =>
      readShellLog(dir).some(
        (entry) =>
          entry['kind'] === 'shell-status' && entry['action'] === 'aborted',
      ),
    );

    // Confirm the aborted shell-status NEVER reached the upstream worker.
    const echoAfterAbort = (await (
      await fetch(new URL('/echo-received', proxyUrl))
    ).json()) as { received: Array<{ url: string }> };
    expect(
      echoAfterAbort.received.filter((r) => r.url === SHELL_CONTROL_PATH),
    ).toHaveLength(0);

    // Remove the hold file: subsequent shell-status and shell-terminate flow through and are logged.
    rmSync(holdFile, { force: true });
    const statusRes = await fetch(new URL(SHELL_CONTROL_PATH, proxyUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: 1,
        runtimeSessionId: 'rs-1',
        operation: {
          kind: 'shell-status',
          operationId: 'op-live',
          targetOperationId: 'target-1',
        },
      }),
    });
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json())['state']).toBe('running');

    const termRes = await fetch(new URL(SHELL_CONTROL_PATH, proxyUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: 1,
        runtimeSessionId: 'rs-1',
        operation: {
          kind: 'shell-terminate',
          operationId: 'op-term',
          targetOperationId: 'target-1',
        },
      }),
    });
    expect(termRes.status).toBe(200);
    expect((await termRes.json())['state']).toBe('exited');

    const log = readShellLog(dir);
    expect(log.map((entry) => `${entry['kind']}:${entry['action']}`)).toEqual([
      'shell-status:parked',
      'shell-status:aborted',
      'shell-status:forwarded',
      'shell-terminate:forwarded',
    ]);

    // SIGTERM cleanly terminates both the proxy and the child worker.
    const exitPromise = new Promise<number | null>((resolve) =>
      child.once('exit', (code) => resolve(code)),
    );
    child.kill('SIGTERM');
    expect(await exitPromise).toBe(0);
  });

  it('supports v1 workspaceCwd boot records and releases a parked call when the hold clears', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fg8d-worker-proxy-v1-'));
    tempDirs.push(dir);
    const holdFile = path.join(dir, WORKER_HOLD_FILENAME);
    writeFileSync(holdFile, 'hold\n', 'utf8');

    const { readyPromise } = spawnWrappedWorker(
      {
        type: 'boot',
        version: 1,
        runtimeInstanceId: 'rt-v1',
        runtimeIncarnation: 'inc-v1',
        leaseId: 'lease-v1',
        epoch: 1,
        workspaceCwd: dir,
      },
      dir,
    );
    const ready = await readyPromise;
    const proxyUrl = new URL(String(ready['url']));

    const heldFetch = fetch(new URL(SHELL_CONTROL_PATH, proxyUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: 1,
        runtimeSessionId: 'rs-v1',
        operation: {
          kind: 'shell-status',
          operationId: 'op-release',
          targetOperationId: 'target-v1',
        },
      }),
    });

    await waitFor(() => {
      try {
        return readShellLog(dir).some(
          (entry) =>
            entry['kind'] === 'shell-status' && entry['action'] === 'parked',
        );
      } catch {
        return false;
      }
    });

    rmSync(holdFile, { force: true });
    const response = await heldFetch;
    expect(response.status).toBe(200);
    expect((await response.json())['state']).toBe('running');

    const log = readShellLog(dir);
    expect(log.map((entry) => `${entry['kind']}:${entry['action']}`)).toEqual([
      'shell-status:parked',
      'shell-status:released',
    ]);
  });
});
