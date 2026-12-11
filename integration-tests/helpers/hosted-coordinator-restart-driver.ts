/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, rename, writeFile } from 'node:fs/promises';
import {
  createServer,
  request as createRequest,
  type ServerResponse,
} from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { HostedHarnessProcess } from './hosted-harness-process.js';

const configPath = process.argv[2];
const config = JSON.parse(await readFile(configPath, 'utf8')) as {
  readyPath: string;
  workUrl: string;
  retractFirstAttempt?: boolean;
  recoverHarness?: boolean;
};

let primaryRequests = 0;
let followupRequests = 0;
let loadResponses = 0;
let firstChunk = false;
let released = false;
let releasePrimary!: () => void;
const primaryGate = new Promise<void>((resolve) => {
  releasePrimary = resolve;
});
let stop!: () => void;
const stopped = new Promise<void>((resolve) => {
  stop = resolve;
});

function writeEvent(response: ServerResponse, value: unknown) {
  response.write(`data: ${JSON.stringify(value)}\n\n`);
}

function chunk(content: string, finishReason: string | null = null) {
  return {
    id: 'coordinator-restart-fixture',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'hosted-fixture',
    choices: [
      {
        index: 0,
        delta: content ? { role: 'assistant', content } : {},
        finish_reason: finishReason,
      },
    ],
  };
}

const model = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    const body: Buffer[] = [];
    for await (const part of request) body.push(Buffer.from(part));
    const parsed = JSON.parse(Buffer.concat(body).toString()) as {
      messages?: unknown;
    };
    const history = JSON.stringify(parsed.messages ?? []);
    if (history.includes('P4_MATCHED_LOAD')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (let index = 0; index < 8; index++) {
        writeEvent(response, chunk(`L${index}|`));
        await delay(125);
      }
      writeEvent(response, chunk('', 'stop'));
      response.end('data: [DONE]\n\n');
      return;
    }
    const followup = history.includes('FOLLOW_UP');
    if (followup) followupRequests++;
    else primaryRequests++;
    assert.ok(
      (followup ? followupRequests : primaryRequests) <=
        (!followup && (config.retractFirstAttempt || config.recoverHarness)
          ? 2
          : 1),
      history,
    );

    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    if (followup) {
      writeEvent(response, chunk('FOLLOW_UP_OK'));
    } else if (primaryRequests === 2) {
      writeEvent(response, chunk('REPLAY_OK'));
    } else {
      writeEvent(response, chunk('RESTART_'));
      firstChunk = true;
      await primaryGate;
      if (config.retractFirstAttempt) {
        response.end('data: [DONE]\n\n');
        return;
      }
      writeEvent(response, chunk('OK'));
    }
    writeEvent(response, chunk('', 'stop'));
    response.end('data: [DONE]\n\n');
  } catch (error) {
    response.destroy(error as Error);
  }
});
await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
const modelAddress = model.address();
assert(modelAddress && typeof modelAddress !== 'string');

let harness = new HostedHarnessProcess();
const modelUrl = `http://127.0.0.1:${modelAddress.port}/v1`;
let harnessProxy: ReturnType<typeof createServer> | undefined;
let control: ReturnType<typeof createServer> | undefined;
const pendingRequests = new Map<string, { method: string; path: string }>();
try {
  harnessProxy = createServer(async (request, response) => {
    try {
      const target = new URL(request.url ?? '/', config.workUrl);
      const chunks: Buffer[] = [];
      for await (const part of request) chunks.push(Buffer.from(part));
      const body = Buffer.concat(chunks);
      if (
        request.method === 'POST' &&
        target.pathname.startsWith(
          '/internal/managed-harness-work/v1/requests/',
        ) &&
        target.pathname.endsWith(':reply')
      ) {
        const requestId = decodeURIComponent(
          target.pathname.slice(
            '/internal/managed-harness-work/v1/requests/'.length,
            -':reply'.length,
          ),
        );
        const meta = pendingRequests.get(requestId);
        pendingRequests.delete(requestId);
        if (meta && body.length > 0) {
          const reply = JSON.parse(body.toString()) as { status?: number };
          if (
            meta.method === 'POST' &&
            meta.path.endsWith('/load') &&
            reply.status === 200
          ) {
            loadResponses++;
          }
        }
      }
      const outgoingHeaders = { ...request.headers };
      delete outgoingHeaders['transfer-encoding'];
      const upstream = createRequest(
        target,
        {
          method: request.method,
          headers: {
            ...outgoingHeaders,
            host: target.host,
            'content-length': String(body.length),
          },
        },
        (upstreamResponse) => {
          const responseChunks: Buffer[] = [];
          upstreamResponse.on('data', (chunk) =>
            responseChunks.push(Buffer.from(chunk)),
          );
          upstreamResponse.on('end', () => {
            const responseBody = Buffer.concat(responseChunks);
            if (
              request.method === 'POST' &&
              target.pathname === '/internal/managed-harness-work/v1/poll' &&
              upstreamResponse.statusCode === 200 &&
              responseBody.length > 0
            ) {
              const payload = JSON.parse(responseBody.toString()) as {
                requests?: Array<{
                  requestId?: string;
                  method?: string;
                  path?: string;
                }>;
              };
              for (const item of payload.requests ?? []) {
                if (item.requestId && item.method && item.path) {
                  pendingRequests.set(item.requestId, {
                    method: item.method,
                    path: item.path,
                  });
                }
              }
            }
            const responseHeaders = { ...upstreamResponse.headers };
            delete responseHeaders['transfer-encoding'];
            responseHeaders['content-length'] = String(responseBody.length);
            response.writeHead(
              upstreamResponse.statusCode ?? 502,
              responseHeaders,
            );
            response.end(responseBody);
          });
        },
      );
      upstream.on('error', (error) => response.destroy(error));
      upstream.end(body);
    } catch (error) {
      response.destroy(error as Error);
    }
  });
  await new Promise<void>((resolve) =>
    harnessProxy!.listen(0, '127.0.0.1', resolve),
  );
  const harnessProxyAddress = harnessProxy.address();
  assert(harnessProxyAddress && typeof harnessProxyAddress !== 'string');
  const pullEnv = {
    QWEN_HOSTED_HARNESS_INSTANCE_ID: 'harness-1',
    QWEN_MANAGED_HARNESS_WORK_URL: `http://127.0.0.1:${harnessProxyAddress.port}`,
  };
  await harness.start(modelUrl, { env: pullEnv });
  control = createServer(async (request, response) => {
    const state = {
      primaryRequests,
      followupRequests,
      loadResponses,
      firstChunk,
      released,
      harnessBoot: harness.bootId,
      harnessPid: harness.child?.pid,
      harnessAlive:
        harness.child?.exitCode === null && harness.child.signalCode === null,
    };
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'GET' && request.url === '/state') {
      response.end(JSON.stringify(state));
      return;
    }
    if (request.method === 'POST' && request.url === '/release') {
      if (!released) {
        released = true;
        releasePrimary();
      }
      response.end(JSON.stringify({ ...state, released: true }));
      return;
    }
    if (
      config.recoverHarness &&
      request.method === 'POST' &&
      request.url === '/replace-harness'
    ) {
      try {
        const child = harness.child!;
        const exited = once(child, 'exit');
        assert.ok(child.kill('SIGKILL'));
        assert.deepEqual(await exited, [null, 'SIGKILL']);
        await harness.close();
        releasePrimary();
        harness = new HostedHarnessProcess();
        await harness.start(modelUrl, { env: pullEnv });
        response.end(
          JSON.stringify({
            harnessBoot: harness.bootId,
            harnessPid: harness.child?.pid,
          }),
        );
      } catch (error) {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/stop') {
      if (!released) releasePrimary();
      response.end(JSON.stringify(state));
      stop();
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise<void>((resolve) =>
    control!.listen(0, '127.0.0.1', resolve),
  );
  const controlAddress = control.address();
  assert(controlAddress && typeof controlAddress !== 'string');
  const temporary = `${config.readyPath}.tmp`;
  await writeFile(
    temporary,
    JSON.stringify({
      controlUrl: `http://127.0.0.1:${controlAddress.port}`,
    }),
  );
  await rename(temporary, config.readyPath);
  await stopped;
} finally {
  if (harnessProxy?.listening) {
    harnessProxy.closeAllConnections();
    await new Promise<void>((resolve) => harnessProxy!.close(() => resolve()));
  }
  await harness.close();
  model.closeAllConnections();
  await new Promise<void>((resolve) => model.close(() => resolve()));
  if (control?.listening) {
    control.closeAllConnections();
    await new Promise<void>((resolve) => control!.close(() => resolve()));
  }
}
