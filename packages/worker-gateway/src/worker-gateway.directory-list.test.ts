/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computePhysicalKey,
  deriveWorkspaceId,
  sha256Hex,
} from './crypto-utils.js';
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
  managementToken?: string,
) {
  const issued = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
    { displayName: 'Directory Laptop' },
    actorHeaders('tenant-dir', 'actor-dir', managementToken),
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

describe('Worker Gateway workspace actions', () => {
  const owner = actorHeaders('tenant-dir', 'actor-dir', 'management');
  const other = actorHeaders('tenant-dir', 'other', 'management');
  const revision = { 'X-Qwen-Workspace-Revision': '1' };

  async function setup(
    capabilities = ['workspace/git/1'],
    initialMarker: string | null = 'marker',
  ) {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'provider',
      managementToken: 'management',
    });
    cleanups.push(() => gateway.close());
    const { nodeId, deviceToken } = await enrollWorker(gateway, 'management');
    let markerId = initialMarker;
    let git: unknown = {
      branch: 'main',
      changed: 2,
      diff: 'patch',
      extra: true,
    };
    const connect = async (advertised: string[]) => {
      const stream = await connectSimulatedWorker({
        publicUrl: gateway.publicUrl,
        deviceToken,
        connectionId: 'workspace',
        capabilities: advertised,
        onRequest: async (req) => ({
          status: 200,
          body: JSON.stringify(
            req['kind'] === 'REGISTER_STORAGE'
              ? { allowed: true, canonicalRoot: '/repo', markerId }
              : await git,
          ),
        }),
      });
      cleanups.push(() => stream.close());
      return stream;
    };
    const worker = await connect(capabilities);
    const base = `${gateway.publicUrl}/v1/personal-workers/workspaces`;
    const register = () => postJson(base, { nodeId, path: '/alias' }, owner);
    const result = await register();
    expect(result.status).toBe(200);
    const id = String(result.json['workspaceId']);
    return {
      gateway,
      worker,
      connect,
      register,
      id,
      url: `${base}/${id}`,
      setGit: (reply: unknown) => {
        git = reply;
      },
      setMarker: (value: string) => {
        markerId = value;
      },
    };
  }

  it('relays only the bound path and marker and validates worker results', async () => {
    const { gateway, worker, url, id, setGit } = await setup();
    const read = (operation: string, headers = owner) =>
      postJson(`${url}/git`, { operation }, headers);
    expect((await read('status', other)).status).toBe(404);
    expect(
      (await read('status', actorHeaders('another', 'actor-dir', 'management')))
        .status,
    ).toBe(404);
    expect((await read('commit')).status).toBe(400);
    expect(
      (
        await postJson(
          `${url}/git`,
          { operation: 'status', path: '/elsewhere' },
          owner,
        )
      ).status,
    ).toBe(400);
    expect(worker.receivedRequests).toHaveLength(1);
    expect((await read('status')).json).toEqual({ branch: 'main', changed: 2 });
    expect((await read('diff')).json).toEqual({
      branch: 'main',
      changed: 2,
      diff: 'patch',
    });
    expect(worker.receivedRequests[2]).toMatchObject({
      kind: 'WORKSPACE_GIT',
      method: 'POST',
      path: '/workspace-git',
    });
    expect(JSON.parse(String(worker.receivedRequests[2]!['body']))).toEqual({
      operation: 'diff',
      path: '/repo',
      markerId: 'marker',
    });
    setGit({ branch: null, changed: 0 });
    expect((await read('diff')).status).toBe(502);
    setGit({ branch: null, changed: -1 });
    expect((await read('status')).status).toBe(502);
    const nodeId = gateway.store.findWorkspaceById('tenant-dir', id)!.nodeId;
    await worker.close();
    await vi.waitFor(() => {
      expect(
        gateway.store.findNodeById('tenant-dir', nodeId)?.onlineState,
      ).toBe('OFFLINE');
    });
    expect((await read('status')).status).toBe(503);
  });

  it('returns 409 workspace_changed when the binding changes during the git relay', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'provider',
      managementToken: 'management',
    });
    cleanups.push(() => gateway.close());
    const { nodeId, deviceToken } = await enrollWorker(gateway, 'management');
    let changeBindingDuringRelay = false;
    const worker = await connectSimulatedWorker({
      publicUrl: gateway.publicUrl,
      deviceToken,
      connectionId: 'workspace',
      capabilities: ['workspace/git/1'],
      onRequest: (req) => {
        if (req['kind'] === 'REGISTER_STORAGE') {
          return {
            status: 200,
            body: JSON.stringify({
              allowed: true,
              canonicalRoot: '/repo',
              markerId: 'marker',
            }),
          };
        }
        if (req['kind'] === 'WORKSPACE_GIT' && changeBindingDuringRelay) {
          const current = gateway.store.listWorkspacesByOwner(
            'tenant-dir',
            'actor-dir',
          )[0]!;
          gateway.store.upsertWorkspace({
            ...current,
            markerId: 'replaced-marker',
          });
        }
        return {
          status: 200,
          body: JSON.stringify({ branch: 'main', changed: 0 }),
        };
      },
    });
    cleanups.push(() => worker.close());
    const base = `${gateway.publicUrl}/v1/personal-workers/workspaces`;
    const registered = await postJson(base, { nodeId, path: '/alias' }, owner);
    expect(registered.status).toBe(200);
    const gitUrl = `${base}/${String(registered.json['workspaceId'])}/git`;

    changeBindingDuringRelay = true;
    const response = await postJson(gitUrl, { operation: 'status' }, owner);
    expect(response.status).toBe(409);
    expect((response.json['error'] as Record<string, unknown>)['code']).toBe(
      'workspace_changed',
    );
    expect(
      worker.receivedRequests.filter((req) => req['kind'] === 'WORKSPACE_GIT'),
    ).toHaveLength(1);
  });

  it('discards a late Git result after removal and re-registration of the same root', async () => {
    const { worker, register, url, id, setGit, setMarker } = await setup();
    let release!: () => void;
    setGit(
      new Promise((resolve) => {
        release = () => resolve({ branch: 'old', changed: 1 });
      }),
    );
    const received = once(worker.ws, 'message');
    let settled = false;
    const pending = postJson(
      `${url}/git`,
      { operation: 'status' },
      owner,
    ).finally(() => {
      settled = true;
    });
    try {
      await Promise.race([received, pending]);
      expect(worker.receivedRequests[1]).toMatchObject({
        kind: 'WORKSPACE_GIT',
      });
      const removed = await postJson(
        `${url}/manage`,
        { operation: 'remove' },
        { ...owner, ...revision },
      );
      expect(removed.status).toBe(200);
      setMarker('new-marker');
      const rebound = await register();
      expect(rebound.status).toBe(200);
      const nextId = String(rebound.json['workspaceId']);
      expect(nextId).not.toBe(id);
      setGit({ branch: 'new', changed: 0 });
      const fresh = await postJson(
        `${url.replace(id, nextId)}/git`,
        { operation: 'status' },
        owner,
      );
      expect(fresh.status).toBe(200);
      expect(fresh.json).toEqual({ branch: 'new', changed: 0 });
      expect(settled).toBe(false);
    } finally {
      release();
      await pending;
    }
    expect(await pending).toMatchObject({
      status: 404,
      json: { error: { code: 'personal_worker_not_found' } },
    });
    expect(
      worker.receivedRequests
        .filter(({ kind }) => kind === 'WORKSPACE_GIT')
        .map(({ body }) => JSON.parse(String(body))),
    ).toEqual([
      { path: '/repo', markerId: 'marker', operation: 'status' },
      { path: '/repo', markerId: 'new-marker', operation: 'status' },
    ]);
  });

  it('rechecks Git support across same-ID stream replacements without rebinding', async () => {
    const { worker, connect, url, setGit } = await setup();
    const read = () => postJson(`${url}/git`, { operation: 'status' }, owner);
    expect(await read()).toMatchObject({
      status: 200,
      json: { branch: 'main', changed: 2 },
    });
    const legacy = await connect(['files/1']);
    expect((await worker.closedPromise).code).toBe(4409);
    expect(await read()).toMatchObject({
      status: 501,
      json: { error: { code: 'personal_worker_git_unsupported' } },
    });
    setGit({ branch: 'recovered', changed: 0 });
    const restored = await connect(['workspace/git/1']);
    expect((await legacy.closedPromise).code).toBe(4409);
    expect(await read()).toMatchObject({
      status: 200,
      json: { branch: 'recovered', changed: 0 },
    });
    expect(worker.receivedRequests.map(({ kind }) => kind)).toEqual([
      'REGISTER_STORAGE',
      'WORKSPACE_GIT',
    ]);
    expect(legacy.receivedRequests).toEqual([]);
    expect(restored.receivedRequests).toMatchObject([
      { kind: 'WORKSPACE_GIT' },
    ]);
    expect(restored.receivedRequests[0]!['body']).toBe(
      worker.receivedRequests[1]!['body'],
    );
  });

  it('requires explicit registration to pin a legacy directory and refuses a changed marker', async () => {
    const { register, url, setMarker } = await setup(undefined, null);
    const read = () => postJson(`${url}/git`, { operation: 'status' }, owner);
    expect((await read()).status).toBe(501);
    setMarker('pinned');
    expect((await register()).status).toBe(200);
    expect((await read()).status).toBe(200);
    setMarker('replaced');
    expect((await register()).status).toBe(409);
  });

  it('preserves a concurrent rename when backfilling a legacy markerId', async () => {
    const { gateway, register, id, setMarker } = await setup(undefined, null);
    const originalFind = gateway.store.findWorkspaceByCanonicalRoot.bind(
      gateway.store,
    );
    const spy = vi
      .spyOn(gateway.store, 'findWorkspaceByCanonicalRoot')
      .mockImplementationOnce((tenantId, actorId, nodeId, canonicalRoot) => {
        const snapshot = originalFind(
          tenantId,
          actorId,
          nodeId,
          canonicalRoot,
        )!;
        gateway.workerService.manageWorkspace(
          tenantId,
          snapshot.actorId,
          snapshot.workspaceId,
          String(snapshot.registrationRevision),
          'Concurrent Rename',
        );
        return snapshot;
      });
    setMarker('pinned');
    try {
      const response = await register();
      expect(response.status).toBe(200);
      expect(response.json).toMatchObject({
        displayName: 'Concurrent Rename',
        markerId: 'pinned',
      });
      const stored = gateway.store.findWorkspaceById('tenant-dir', id)!;
      expect(stored.displayName).toBe('Concurrent Rename');
      expect(stored.markerId).toBe('pinned');
    } finally {
      spy.mockRestore();
    }
  });

  it('does not resurrect a legacy binding removed before markerId backfill', async () => {
    const { gateway, register, id, setMarker } = await setup(undefined, null);
    const originalFind = gateway.store.findWorkspaceByCanonicalRoot.bind(
      gateway.store,
    );
    const spy = vi
      .spyOn(gateway.store, 'findWorkspaceByCanonicalRoot')
      .mockImplementationOnce((tenantId, actorId, nodeId, canonicalRoot) => {
        const snapshot = originalFind(
          tenantId,
          actorId,
          nodeId,
          canonicalRoot,
        )!;
        gateway.workerService.manageWorkspace(
          tenantId,
          snapshot.actorId,
          snapshot.workspaceId,
          String(snapshot.registrationRevision),
          null,
        );
        return snapshot;
      });
    setMarker('pinned');
    try {
      const response = await register();
      expect(response.status).toBe(409);
      expect((response.json['error'] as Record<string, unknown>)['code']).toBe(
        'workspace_changed',
      );
      expect(gateway.store.findWorkspaceById('tenant-dir', id)).toBeNull();
      expect(
        gateway.store.removedWorkspaceRevision('tenant-dir', 'actor-dir', id),
      ).toBe(1);
      expect(
        gateway.store.listWorkspacesByOwner('tenant-dir', 'actor-dir'),
      ).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects workers without Git support before relay', async () => {
    const { worker, url } = await setup(['files/1']);
    expect(
      (await postJson(`${url}/git`, { operation: 'status' }, owner)).status,
    ).toBe(501);
    expect(worker.receivedRequests).toHaveLength(1);
  });

  it('checks owner and revision, persists rename, and fences retries after removal without touching files', async () => {
    const { gateway, worker, register, id, url, setMarker } = await setup();
    const manage = (
      body: unknown,
      headers: Record<string, string> = { ...owner, ...revision },
    ) => postJson(`${url}/manage`, body, headers);
    const remove = { operation: 'remove' };
    expect((await manage(remove, { ...other, ...revision })).status).toBe(404);
    expect(
      (
        await manage(remove, {
          ...actorHeaders('tenant-dir', 'actor-dir'),
          ...revision,
        })
      ).status,
    ).toBe(401);
    expect((await manage(remove, owner)).status).toBe(400);
    expect(
      (await manage(remove, { ...owner, 'X-Qwen-Workspace-Revision': '2' }))
        .status,
    ).toBe(409);
    expect(
      (await manage({ operation: 'rename', displayName: '  ' })).status,
    ).toBe(400);
    const rename = { operation: 'rename', displayName: 'New' };
    expect((await manage(rename)).json).toEqual({ ok: true });
    expect(gateway.store.findWorkspaceById('tenant-dir', id)?.displayName).toBe(
      'New',
    );
    expect((await manage(remove)).json).toEqual({ ok: true });
    expect((await manage(remove)).json).toEqual({ ok: true });
    expect((await manage(remove, { ...other, ...revision })).status).toBe(404);
    expect((await manage(rename)).status).toBe(404);
    expect(worker.receivedRequests).toHaveLength(1);
    setMarker('new-marker');
    expect(gateway.store.findWorkspaceById('tenant-dir', id)).toBeNull();
    const rebound = await register();
    expect(rebound.status).toBe(200);
    expect(rebound.json).toMatchObject({
      registrationRevision: 2,
      markerId: 'new-marker',
    });
    expect((await manage(remove)).status).toBe(200);
    expect((await manage(rename)).status).toBe(404);
    expect(
      (await postJson(`${url}/git`, { operation: 'status' }, owner)).status,
    ).toBe(404);
    expect((await register()).json['workspaceId']).toBe(
      rebound.json['workspaceId'],
    );
  });

  it('rejects bidi overrides on every consecutive rename without lastIndex carry-over', async () => {
    const { url } = await setup();
    const manage = (displayName: string) =>
      postJson(
        `${url}/manage`,
        { operation: 'rename', displayName },
        { ...owner, ...revision },
      );
    // Back-to-back rejections: a stateful `g` regex used with `.test()` would
    // let the second attempt through because `lastIndex` survives the throw.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await manage('aaaa\u202e')).status).toBe(400);
      expect((await manage('aaaa\u202eb')).status).toBe(400);
    }
    expect((await manage('Clean Name')).json).toEqual({ ok: true });
  });

  it('advances deterministic IDs across removals without resolving stale IDs by physical key', async () => {
    const { gateway, register, id, url } = await setup();
    const first = gateway.store.findWorkspaceById('tenant-dir', id)!;
    const { physicalKey } = first;
    gateway.store.upsertLease({
      ...first,
      leaseId: 'lease',
      leaseTokenHash: sha256Hex('token'),
      leaseEpoch: 1,
      handle: 'handle',
      runtimeInstanceId: 'runtime',
      runtimeIncarnation: 'instance',
      provisionRequestId: 'request',
      identity: null,
      state: 'RUNNING',
    });
    const execute = () =>
      postJson(
        `${gateway.proxyOrigin}/internal/managed-runtime/v3/executions`,
        { executionCallId: 'check' },
        {
          Authorization: 'Bearer token',
          'X-Qwen-Managed-Lease-Id': 'lease',
          'X-Qwen-Managed-Lease-Epoch': '1',
        },
      );
    expect((await execute()).status).toBe(200);
    expect(id).toBe(
      `pw_${sha256Hex(`personal-worker-workspace/1\0${physicalKey}`).slice(0, 16)}`,
    );
    let previous = first;
    for (const next of [2, 3, 4]) {
      const headers = {
        ...owner,
        'X-Qwen-Workspace-Revision': String(next - 1),
      };
      const manage = `${url.replace(id, previous.workspaceId)}/manage`;
      expect(
        (await postJson(manage, { operation: 'remove' }, headers)).status,
      ).toBe(200);
      const expectedId = `pw_${sha256Hex(`personal-worker-workspace/2\0${physicalKey}\0${next}`).slice(0, 16)}`;
      const rebound = await register();
      expect(rebound.json).toMatchObject({
        workspaceId: expectedId,
        physicalKey,
        registrationRevision: next,
        virtualMountRoot: `/personal/${expectedId}`,
      });
      expect(rebound.json['storageRef']).not.toBe(previous.storageRef);
      const stale = await postJson(
        `${gateway.providerUrl}/provision`,
        {
          protocolVersion: 1,
          scope: { tenantId: 'tenant-dir', workspaceId: previous.workspaceId },
          storage: { physicalKey },
        },
        { Authorization: 'Bearer provider' },
      );
      expect(stale.status).toBe(404);
      expect((await execute()).status).toBe(403);
      const detail = await fetch(url.replace(id, expectedId), {
        headers: owner,
      });
      expect(detail.headers.get('X-Qwen-Workspace-Management')).toBe('1');
      expect(await detail.json()).toMatchObject({ workspaceId: expectedId });
      expect(
        (await postJson(manage, { operation: 'remove' }, headers)).status,
      ).toBe(200);
      expect(
        (
          await postJson(
            `${url.replace(id, expectedId)}/manage`,
            { operation: 'remove' },
            headers,
          )
        ).status,
      ).toBe(409);
      const active = gateway.store.listWorkspacesByOwner(
        'tenant-dir',
        'actor-dir',
      );
      expect(active.map((ws) => ws.workspaceId)).toEqual([expectedId]);
      previous = active[0]!;
    }
  });

  it('derives workspace IDs matching the shared contract fixtures', () => {
    const vectors = JSON.parse(
      readFileSync(
        new URL(
          '../../serve/src/contracts/personal-worker-workspace-id.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as {
      cases: Array<{
        tenantId: string;
        actorId: string;
        nodeId: string;
        canonicalRoot: string;
        physicalKey: string;
        registrationRevision: number;
        workspaceId: string;
      }>;
    };
    expect(vectors.cases.length).toBeGreaterThan(0);
    for (const item of vectors.cases) {
      expect(
        computePhysicalKey(
          item.tenantId,
          item.actorId,
          item.nodeId,
          item.canonicalRoot,
        ),
      ).toBe(item.physicalKey);
      expect(
        deriveWorkspaceId(item.physicalKey, item.registrationRevision),
      ).toBe(item.workspaceId);
    }
  });

  it('does not trust direct loopback calls when management auth is unconfigured', async () => {
    const gateway = await createWorkerGateway({
      dbPath: ':memory:',
      providerToken: 'provider',
    });
    cleanups.push(() => gateway.close());
    for (const path of ['git', 'manage']) {
      expect(
        (
          await postJson(
            `${gateway.publicUrl}/v1/personal-workers/workspaces/pw_test/${path}`,
            { operation: path === 'git' ? 'status' : 'remove' },
            { ...owner, ...revision },
          )
        ).status,
      ).toBe(403);
    }
  });
});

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
