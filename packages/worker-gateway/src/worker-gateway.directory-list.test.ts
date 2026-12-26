/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createWorkerGateway } from './index.js';
import {
  actorHeaders,
  connectSimulatedWorker,
  postJson,
} from './test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function enrollWorker(
  gateway: Awaited<ReturnType<typeof createWorkerGateway>>,
) {
  const issued = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
    { displayName: 'Directory Laptop' },
    actorHeaders('tenant-dir', 'actor-dir'),
  );
  const enrolled = await postJson(`${gateway.publicUrl}/v1/worker/v1/enroll`, {
    enrollmentToken: issued.json['enrollmentToken'],
    platform: 'linux',
    clientVersion: '0.31.0',
    protocolVersion: 1,
  });
  return {
    nodeId: String(enrolled.json['nodeId']),
    deviceToken: String(enrolled.json['deviceToken']),
  };
}

describe('Worker Gateway directory listing', () => {
  it('relays global and node-scoped list-directory requests with ownership and online checks', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'directory-provider',
    });
    cleanups.push(() => gateway.close());
    const workerInfo = await enrollWorker(gateway);
    const requests: Array<Record<string, unknown>> = [];
    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken: workerInfo.deviceToken,
      connectionId: 'directory-connection',
      capabilities: ['files/1', 'files/list-dir/1'],
      onRequest: (request) => {
        requests.push(request);
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            exists: true,
            isDirectory: true,
            allowed: true,
            canonicalPath: '/Users/alice/Work',
            directories: [
              {
                name: 'repo',
                canonicalPath: '/Users/alice/Work/repo',
              },
            ],
            truncated: false,
          }),
        };
      },
    });
    cleanups.push(() => worker.close());

    const body = { nodeId: workerInfo.nodeId, path: '/Users/alice/Work' };
    const global = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/list-directory`,
      body,
      actorHeaders('tenant-dir', 'actor-dir'),
    );
    const scoped = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${workerInfo.nodeId}/list-directory`,
      { path: body.path },
      actorHeaders('tenant-dir', 'actor-dir'),
    );

    expect(global.status).toBe(200);
    expect(global.json['directories']).toEqual([
      { name: 'repo', canonicalPath: '/Users/alice/Work/repo' },
    ]);
    expect(scoped.status).toBe(200);
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request['kind'])).toEqual([
      'LIST_DIR',
      'LIST_DIR',
    ]);
    expect(requests.map((request) => request['path'])).toEqual([
      '/list-directory',
      '/list-directory',
    ]);
    expect(JSON.parse(String(requests[0]!['body']))).toEqual({
      path: body.path,
    });

    const wrongActor = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/nodes/${workerInfo.nodeId}/list-directory`,
      { path: body.path },
      actorHeaders('tenant-dir', 'other-actor'),
    );
    expect(wrongActor.status).toBe(404);

    await worker.close();
    const offlineDeadline = Date.now() + 2_000;
    while (
      Date.now() < offlineDeadline &&
      gateway.store.findNodeById('tenant-dir', workerInfo.nodeId)
        ?.onlineState !== 'OFFLINE'
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(
      gateway.store.findNodeById('tenant-dir', workerInfo.nodeId)?.onlineState,
    ).toBe('OFFLINE');
    const offline = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/list-directory`,
      body,
      actorHeaders('tenant-dir', 'actor-dir'),
    );
    expect(offline.status).toBe(503);
    expect((offline.json['error'] as Record<string, unknown>)['code']).toBe(
      'personal_worker_offline',
    );
  });

  it('rejects malformed replies and identifies unsupported workers deterministically', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'directory-provider',
    });
    cleanups.push(() => gateway.close());
    const workerInfo = await enrollWorker(gateway);
    let mode:
      | 'malformed'
      | 'over-cap'
      | 'denied-with-entries'
      | 'denied-bad-canonical'
      | 'allowed-not-exists'
      | 'dotdot-name'
      | 'ctrl-name'
      | 'denied-clean'
      | 'unsupported' = 'malformed';
    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken: workerInfo.deviceToken,
      connectionId: 'directory-validation-connection',
      capabilities: ['files/1', 'files/list-dir/1'],
      onRequest: () => {
        if (mode === 'unsupported') {
          return {
            status: 404,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code: 'unsupported_request' }),
          };
        }
        if (mode === 'over-cap') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              exists: true,
              isDirectory: true,
              allowed: true,
              canonicalPath: '/Users/alice/Work',
              directories: Array.from({ length: 257 }, (_, index) => ({
                name: `dir-${index}`,
                canonicalPath: `/Users/alice/Work/dir-${index}`,
              })),
              truncated: true,
            }),
          };
        }
        if (mode === 'denied-with-entries') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              exists: false,
              isDirectory: false,
              allowed: false,
              reason: 'outside_allowed_roots',
              directories: [
                { name: 'leak', canonicalPath: '/Users/alice/Work/leak' },
              ],
              truncated: false,
            }),
          };
        }
        if (mode === 'denied-bad-canonical') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              exists: true,
              isDirectory: false,
              allowed: false,
              canonicalPath: '/Users/alice/../outside',
              reason: 'not_a_directory',
              directories: [],
              truncated: false,
            }),
          };
        }
        if (mode === 'allowed-not-exists') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              exists: false,
              isDirectory: false,
              allowed: true,
              canonicalPath: '/Users/alice/Work',
              directories: [],
              truncated: false,
            }),
          };
        }
        if (mode === 'dotdot-name' || mode === 'ctrl-name') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              exists: true,
              isDirectory: true,
              allowed: true,
              canonicalPath: '/Users/alice/Work',
              directories: [
                {
                  name: mode === 'dotdot-name' ? '..' : 'bad\nname',
                  canonicalPath: '/Users/alice/Work/repo',
                },
              ],
              truncated: false,
            }),
          };
        }
        if (mode === 'denied-clean') {
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              exists: false,
              isDirectory: false,
              allowed: false,
              reason: 'outside_allowed_roots',
              directories: [],
              truncated: false,
            }),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            exists: true,
            isDirectory: true,
            allowed: true,
            canonicalPath: '/Users/alice/Work',
            directories: [
              {
                name: 'repo',
                canonicalPath: '/Users/alice/../outside',
              },
            ],
            truncated: false,
          }),
        };
      },
    });
    cleanups.push(() => worker.close());

    const url = `${gateway.publicUrl}/v1/personal-workers/nodes/${workerInfo.nodeId}/list-directory`;
    for (const invalidMode of [
      'malformed',
      'over-cap',
      'denied-with-entries',
      'denied-bad-canonical',
      'allowed-not-exists',
      'dotdot-name',
      'ctrl-name',
    ] as const) {
      mode = invalidMode;
      const malformed = await postJson(
        url,
        { path: '/Users/alice/Work' },
        actorHeaders('tenant-dir', 'actor-dir'),
      );
      expect({
        mode: invalidMode,
        status: malformed.status,
        code: (malformed.json['error'] as Record<string, unknown>)['code'],
      }).toEqual({
        mode: invalidMode,
        status: 502,
        code: 'personal_worker_invalid_response',
      });
    }

    mode = 'denied-clean';
    const deniedClean = await postJson(
      url,
      { path: '/Users/alice/Work' },
      actorHeaders('tenant-dir', 'actor-dir'),
    );
    expect(deniedClean.status).toBe(200);
    expect(deniedClean.json['allowed']).toBe(false);

    mode = 'unsupported';
    const unsupported = await postJson(
      url,
      { path: '/Users/alice/Work' },
      actorHeaders('tenant-dir', 'actor-dir'),
    );
    expect(unsupported.status).toBe(404);
    expect((unsupported.json['error'] as Record<string, unknown>)['code']).toBe(
      'personal_worker_list_directory_unsupported',
    );
  });

  it('returns 501 immediately when a connected worker does not advertise files/list-dir/1', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'directory-provider',
    });
    cleanups.push(() => gateway.close());
    const workerInfo = await enrollWorker(gateway);
    let relayed = 0;
    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken: workerInfo.deviceToken,
      connectionId: 'legacy-worker-connection',
      capabilities: ['files/1'],
      onRequest: () => {
        relayed += 1;
        return { status: 404, headers: {}, body: '{}' };
      },
    });
    cleanups.push(() => worker.close());

    const response = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/list-directory`,
      { nodeId: workerInfo.nodeId, path: '/Users/alice/Work' },
      actorHeaders('tenant-dir', 'actor-dir'),
    );
    expect(response.status).toBe(501);
    expect((response.json['error'] as Record<string, unknown>)['code']).toBe(
      'personal_worker_list_directory_unsupported',
    );
    expect(relayed).toBe(0);
  });
});
