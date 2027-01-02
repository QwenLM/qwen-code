/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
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

const TENANT = 'tenant-wt';
const ACTOR = 'actor-wt';
const MGMT_TOKEN = 'mgmt-wt-secret';
const BASE_COMMIT = '1111111111111111111111111111111111111111';

function ownerHeaders() {
  return {
    ...actorHeaders(TENANT, ACTOR),
    'x-qwen-management-token': MGMT_TOKEN,
  };
}

interface MockJavaHandler {
  (
    pathname: string,
    body: Record<string, unknown>,
    headers: http.IncomingHttpHeaders,
  ): { status: number; body: Record<string, unknown> } | null;
}

async function startMockJavaServer(handler: MockJavaHandler) {
  const requests: Array<{
    pathname: string;
    body: Record<string, unknown>;
    headers: http.IncomingHttpHeaders;
  }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;
      const pathname = req.url ?? '/';
      requests.push({ pathname, body: parsed, headers: req.headers });
      const reply = handler(pathname, parsed, req.headers);
      if (!reply) {
        res.destroy();
        return;
      }
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

interface SetupOptions {
  capabilities?: readonly string[];
  javaHandler?: MockJavaHandler;
  onWorktree?: (
    payload: Record<string, unknown>,
    request: Record<string, unknown>,
  ) => {
    status: number;
    body?: string;
    errorCode?: string;
  };
  onRegisterStorage?: (payload: Record<string, unknown>) => {
    status: number;
    body?: string;
    errorCode?: string;
  };
}

async function setupWorktreeGateway(options?: SetupOptions) {
  const javaServer = options?.javaHandler
    ? await startMockJavaServer(options.javaHandler)
    : undefined;

  const gateway = await createWorkerGateway({
    dbPath: ':memory:',
    providerToken: 'provider-wt-token',
    managementToken: MGMT_TOKEN,
    ...(javaServer
      ? {
          javaWorkspaceApi: {
            baseUrl: javaServer.baseUrl,
            operatorAuth: { token: 'java-op-secret' },
          },
        }
      : {}),
  });
  cleanups.push(() => gateway.close());

  const issued = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/enrollment-tokens`,
    { displayName: 'Worktree Box' },
    ownerHeaders(),
  );
  const enrolled = await postJson(`${gateway.publicUrl}/v1/worker/v1/enroll`, {
    enrollmentToken: issued.json['enrollmentToken'],
    platform: 'darwin',
    clientVersion: '0.36.0',
    protocolVersion: 1,
  });
  const nodeId = String(enrolled.json['nodeId']);
  const deviceToken = String(enrolled.json['deviceToken']);

  const worktreeCalls: Array<Record<string, unknown>> = [];
  const worker = await connectSimulatedWorker({
    publicUrl: gateway.publicUrl,
    deviceToken,
    connectionId: 'wt-conn-1',
    capabilities: options?.capabilities ?? [
      'files/1',
      'files/list-dir/1',
      'workspace/git/1',
      'workspace/worktree/1',
    ],
    onRequest: (request) => {
      if (request['kind'] === 'REGISTER_STORAGE') {
        const body = JSON.parse(String(request['body'] ?? '{}')) as Record<
          string,
          unknown
        >;
        if (options?.onRegisterStorage) {
          return options.onRegisterStorage(body);
        }
        const rawPath = String(body['path'] ?? '/Users/dev/repo');
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: rawPath,
            displayName: String(body['displayName'] ?? 'repo'),
            markerId: `marker:${rawPath}`,
          }),
        };
      }
      if (request['kind'] === 'WORKSPACE_GIT') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            branch: 'feat/wt',
            changed: 0,
            isWorktree: true,
          }),
        };
      }
      if (request['kind'] === 'WORKSPACE_WORKTREE') {
        const body = JSON.parse(String(request['body'] ?? '{}')) as Record<
          string,
          unknown
        >;
        worktreeCalls.push(body);
        if (options?.onWorktree) {
          return options.onWorktree(body, request);
        }
        if (body['operation'] === 'inspect') {
          return {
            status: 200,
            body: JSON.stringify({
              isGitRepo: true,
              isLinkedWorktree: false,
              mainRepoRoot: '/Users/dev/repo',
              currentBranch: 'main',
              branches: ['main'],
              defaultTargetParent: '/Users/dev',
              canCreate: true,
              suggestedParents: ['/Users/dev'],
            }),
          };
        }
        if (body['operation'] === 'create') {
          const wtPath = '/Users/dev/.qwen-worker-worktrees/repo/feat-new-wt';
          return {
            status: 200,
            body: JSON.stringify({
              canonicalPath: wtPath,
              markerId: `marker:${wtPath}`,
              branch: String(body['branchName']),
              baseCommit: BASE_COMMIT,
              mainRepoRoot: '/Users/dev/repo',
            }),
          };
        }
        if (body['operation'] === 'preflightRemove') {
          return {
            status: 200,
            body: JSON.stringify({
              isLinkedWorktree: true,
              canonicalRoot: String(body['path']),
              branch: 'feat/new-wt',
              supportsExpectedBranch: true,
              canRemove: true,
              forceOverridable: false,
              blockers: [],
              dirtyCount: 0,
              untrackedCount: 0,
              unpushedCount: 0,
              ignoredCount: 0,
            }),
          };
        }
        if (
          body['operation'] === 'remove' ||
          body['operation'] === 'removeWithBranch'
        ) {
          return {
            status: 200,
            body: JSON.stringify({
              ok: true,
              worktreeRemoved: true,
              branchDeleted: body['deleteBranch'] === true,
            }),
          };
        }
      }
      return { status: 404, body: JSON.stringify({ code: 'not_found' }) };
    },
  });
  cleanups.push(() => worker.close());

  const bound = await postJson(
    `${gateway.publicUrl}/v1/personal-workers/workspaces`,
    { nodeId, path: '/Users/dev/repo', displayName: 'Repo' },
    ownerHeaders(),
  );
  expect(bound.status).toBe(200);
  const sourceWorkspaceId = String(bound.json['workspaceId']);
  return {
    gateway,
    nodeId,
    worker,
    sourceWorkspaceId,
    worktreeCalls,
    javaRequests: javaServer?.requests ?? [],
  };
}

describe('Worker Gateway POST /v1/personal-workers/workspaces/:id/worktree', () => {
  it('returns 501 worktree_unsupported when worker lacks workspace/worktree/1 capability', async () => {
    const { gateway, sourceWorkspaceId, worktreeCalls } =
      await setupWorktreeGateway({
        capabilities: ['files/1', 'workspace/git/1'],
      });
    const url = `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`;
    for (const payload of [
      { operation: 'inspect' },
      { operation: 'create', branchName: 'feat/old' },
      { operation: 'preflightRemove' },
      { operation: 'remove' },
    ]) {
      const resp = await postJson(url, payload, ownerHeaders());
      expect(resp.status).toBe(501);
      expect((resp.json['error'] as Record<string, unknown>)['code']).toBe(
        'worktree_unsupported',
      );
    }
    expect(worktreeCalls).toHaveLength(0);
  });

  it('rejects prototype-chain operation names instead of running a removal', async () => {
    const { gateway, sourceWorkspaceId, worktreeCalls } =
      await setupWorktreeGateway();
    const url = `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`;
    for (const operation of [
      'toString',
      'valueOf',
      'constructor',
      'hasOwnProperty',
    ]) {
      const resp = await postJson(url, { operation }, ownerHeaders());
      expect(resp.status).toBe(400);
      expect((resp.json['error'] as Record<string, unknown>)['code']).toBe(
        'invalid_operation',
      );
    }
    expect(worktreeCalls).toHaveLength(0);

    // Same hazard on the per-key lookup: JSON.parse makes `__proto__` an own
    // key, and `constructor` used to be accepted as a known field.
    for (const raw of [
      '{"operation":"remove","__proto__":{}}',
      '{"operation":"remove","constructor":1}',
      '{"operation":"remove","toString":1}',
    ]) {
      const resp = await postJson(
        url,
        JSON.parse(raw) as Record<string, unknown>,
        ownerHeaders(),
      );
      expect(resp.status).toBe(400);
      expect((resp.json['error'] as Record<string, unknown>)['code']).toBe(
        'invalid_operation',
      );
    }
    expect(worktreeCalls).toHaveLength(0);
  });

  it('forwards optional boolean isWorktree on legacy git status', async () => {
    const { gateway, sourceWorkspaceId } = await setupWorktreeGateway();
    const resp = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/git`,
      { operation: 'status' },
      ownerHeaders(),
    );
    expect(resp.status).toBe(200);
    expect(resp.json).toEqual({
      branch: 'feat/wt',
      changed: 0,
      isWorktree: true,
    });
  });

  it('projects inspect results and preserves the parent rejection details on create', async () => {
    const details = {
      suggestedParents: ['/allowed'],
      parentDir: '/outside',
      hint: 'Choose another parent',
    };
    const inspect = {
      isGitRepo: true,
      isLinkedWorktree: false,
      mainRepoRoot: '/outside/repo',
      currentBranch: 'main',
      branches: ['main'],
      defaultTargetParent: null,
      canCreate: false,
      ...details,
    };
    const code = 'worktree_parent_outside_allowed_roots';
    const { gateway, sourceWorkspaceId } = await setupWorktreeGateway({
      onWorktree: ({ operation }) =>
        operation === 'inspect'
          ? {
              status: 200,
              body: JSON.stringify({
                ...inspect,
                branches: ['main', null],
                extra: true,
              }),
            }
          : {
              status: 409,
              body: JSON.stringify({ code, ...details, extra: true }),
            },
    });
    const url = `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`;
    const info = await postJson(url, { operation: 'inspect' }, ownerHeaders());
    expect(info.status).toBe(200);
    expect(info.json).toEqual(inspect);
    const denied = await postJson(
      url,
      { operation: 'create', branchName: 'feature' },
      ownerHeaders(),
    );
    expect(denied.status).toBe(409);
    expect(denied.json).toHaveProperty('error.code', code);
    expect(denied.json).toHaveProperty('error.details', details);
  });

  it('creates a worktree and registers a new pw_* with isolationClass=session and sourceWorkspaceId', async () => {
    const { gateway, sourceWorkspaceId } = await setupWorktreeGateway({
      javaHandler: () => ({ status: 200, body: {} }),
    });

    const resp = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`,
      { operation: 'create', branchName: 'feat/new-wt', baseRef: 'main' },
      ownerHeaders(),
    );
    expect(resp.status).toBe(200);
    const createdWs = resp.json['workspace'] as Record<string, unknown>;
    expect(String(createdWs['workspaceId'])).toMatch(/^pw_[a-f0-9]{16}$/);
    expect(createdWs['workspaceId']).not.toBe(sourceWorkspaceId);
    expect(createdWs['isolationClass']).toBe('session');
    expect(createdWs['sourceWorkspaceId']).toBe(sourceWorkspaceId);
    expect(resp.json['branch']).toBe('feat/new-wt');
    expect(resp.json['baseCommit']).toBe(BASE_COMMIT);
    expect(resp.json['sourceWorkspaceId']).toBe(sourceWorkspaceId);

    const stored = gateway.store.findWorkspaceById(
      TENANT,
      String(createdWs['workspaceId']),
    );
    expect(stored?.sourceWorkspaceId).toBe(sourceWorkspaceId);
    expect(stored?.isolationClass).toBe('session');
  });

  it('requires a confirmed branch and sends the guarded operation only for a match', async () => {
    const { gateway, sourceWorkspaceId, worktreeCalls } =
      await setupWorktreeGateway();
    const url = `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`;
    const request = {
      operation: 'remove',
      force: true,
      deleteBranch: true,
      forceDeleteBranch: true,
    };
    expect((await postJson(url, request, ownerHeaders())).status).toBe(400);
    const mismatch = await postJson(
      url,
      { ...request, expectedBranch: 'other' },
      ownerHeaders(),
    );
    expect(mismatch.status).toBe(409);
    expect(mismatch.json).toHaveProperty(
      'error.code',
      'worktree_branch_changed',
    );
    expect(worktreeCalls.map((c) => c['operation'])).toEqual([
      'preflightRemove',
    ]);
    const match = await postJson(
      url,
      { ...request, expectedBranch: 'feat/new-wt' },
      ownerHeaders(),
    );
    expect(match.status).toBe(200);
    expect(worktreeCalls.at(-1)).toMatchObject({
      ...request,
      operation: 'removeWithBranch',
      expectedBranch: 'feat/new-wt',
    });
  });

  it('only requests unforced cleanup when storage registration fails before materialization', async () => {
    let storageCount = 0;
    const { gateway, sourceWorkspaceId, worktreeCalls } =
      await setupWorktreeGateway({
        javaHandler: (pathname) => {
          if (pathname.endsWith('/storage:register-external')) {
            storageCount++;
            if (storageCount > 1) {
              return {
                status: 503,
                body: {
                  error: {
                    code: 'java_storage_registration_failed',
                    message: 'Java unavailable',
                  },
                },
              };
            }
          }
          return { status: 200, body: {} };
        },
      });

    const resp = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`,
      { operation: 'create', branchName: 'feat/rollback-me' },
      ownerHeaders(),
    );
    expect(resp.status).toBe(503);
    expect(resp.json['error']).toMatchObject({
      code: 'java_storage_registration_failed',
      details: { compensation: 'cleaned' },
    });
    expect(worktreeCalls).toHaveLength(2);
    expect(worktreeCalls[0]!['operation']).toBe('create');
    expect(worktreeCalls[1]).toMatchObject({
      operation: 'removeWithBranch',
      expectedBranch: 'feat/rollback-me',
      path: '/Users/dev/.qwen-worker-worktrees/repo/feat-new-wt',
      force: false,
      deleteBranch: true,
      forceDeleteBranch: false,
      sourceMainRepoRoot: '/Users/dev/repo',
    });

    // When existingBranch:true, compensation must NOT delete the pre-existing branch.
    const existingResp = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`,
      {
        operation: 'create',
        branchName: 'feat/keep-existing',
        existingBranch: true,
      },
      ownerHeaders(),
    );
    expect(existingResp.status).toBe(503);
    expect(worktreeCalls[3]).toMatchObject({
      operation: 'remove',
      force: false,
      deleteBranch: false,
      forceDeleteBranch: false,
    });
  });

  it.each([true, false])(
    'keeps the checkout after a lost Java reply (replay succeeds: %s)',
    async (recover) => {
      const commits = new Map<string, string>();
      const attempts: Array<Record<string, unknown>> = [];
      const { gateway, sourceWorkspaceId, worktreeCalls } =
        await setupWorktreeGateway({
          javaHandler: (path, body) => {
            if (path.endsWith('/workspace:materialize-external')) {
              const id = String(body['registeredAliasId']);
              commits.set(String(body['idempotencyKey']), id);
              if (commits.size > 1) {
                attempts.push(body);
                if (!recover || attempts.length === 1) return null;
              }
            }
            return { status: 200, body: {} };
          },
        });
      const result = await postJson(
        `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`,
        { operation: 'create', branchName: 'feat/new-wt' },
        ownerHeaders(),
      );
      expect(worktreeCalls.map((call) => call['operation'])).toEqual([
        'create',
      ]);
      expect(attempts).toHaveLength(2);
      expect(commits.size).toBe(2);
      const id = String(attempts[0]!['registeredAliasId']);
      expect(attempts[1]).toMatchObject({
        registeredAliasId: id,
        idempotencyKey: attempts[0]!['idempotencyKey'],
      });
      const stored = gateway.store.findWorkspaceById(TENANT, id);
      if (recover) {
        expect(result.status).toBe(200);
        expect(stored?.sourceWorkspaceId).toBe(sourceWorkspaceId);
        expect(result.json).toHaveProperty('workspace.workspaceId', id);
      } else {
        expect(stored).toBeNull();
        expect(result.status).toBe(503);
        expect(result.json).toHaveProperty('error.details', {
          compensation: 'retained',
          canonicalRoot: '/Users/dev/.qwen-worker-worktrees/repo/feat-new-wt',
        });
      }
    },
  );

  it('keeps the worktree when the failure happens only at capability confirmation', async () => {
    let materializeCount = 0;
    const { gateway, sourceWorkspaceId, worktreeCalls } =
      await setupWorktreeGateway({
        javaHandler: (pathname) => {
          if (pathname.endsWith('/workspace:materialize-external'))
            materializeCount++;
          if (
            materializeCount > 1 &&
            pathname.endsWith('/storage:update-capabilities')
          ) {
            return {
              status: 503,
              body: {
                error: {
                  code: 'java_unavailable',
                  message: 'Java unavailable',
                },
              },
            };
          }
          return { status: 200, body: {} };
        },
      });

    const resp = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`,
      { operation: 'create', branchName: 'feat/keep-wt' },
      ownerHeaders(),
    );
    expect(resp.status).toBe(502);
    expect(resp.json['error']).toMatchObject({
      code: 'capability_sync_failed',
      details: { workspaceBound: true },
    });
    // The personal_workspaces row and the Java materialization already exist,
    // so removing the directory here would strand a live binding.
    expect(worktreeCalls).toHaveLength(1);
    expect(worktreeCalls[0]!['operation']).toBe('create');
  });

  it('enforces the four-step removal fence: active lease, Java refusal, Step 3 failure retention, and idempotent retry', async () => {
    const events: string[] = [];
    let javaBlockRemove = false;
    let workerFailRemove = false;
    let dirtyAt: string | undefined;
    const dirty = {
      scanComplete: false,
      ignoredCount: 0,
      blockers: [
        { code: 'worktree_dirty', overridable: true, message: 'Dirty' },
      ],
    };
    let workerAlreadyRemoved = false;

    const { gateway, sourceWorkspaceId, javaRequests } =
      await setupWorktreeGateway({
        javaHandler: (pathname, body) => {
          if (
            pathname ===
            '/internal/managed-workspaces/v1/workspace:manage-external'
          ) {
            events.push(`java:${String(body['operation'])}`);
            // Pin exact 4-key Java contract on remove.
            expect(Object.keys(body).sort()).toEqual([
              'operation',
              'ownerActorId',
              'requestId',
              'workspaceId',
            ]);
            if (javaBlockRemove) {
              return {
                status: 409,
                body: {
                  error: {
                    code: 'external_workspace_conflict',
                    message: 'Active session holds workspace',
                  },
                },
              };
            }
            return {
              status: 200,
              body: {
                workspaceId: body['workspaceId'],
                operation: body['operation'],
              },
            };
          }
          return { status: 200, body: {} };
        },
        onWorktree: (payload) => {
          const op = String(payload['operation']);
          events.push(`worker:${op}`);
          if (op === 'create') {
            const wtPath = '/Users/dev/.qwen-worker-worktrees/repo/feat-fence';
            return {
              status: 200,
              body: JSON.stringify({
                canonicalPath: wtPath,
                markerId: `marker:${wtPath}`,
                branch: 'feat/fence',
                baseCommit: BASE_COMMIT,
                mainRepoRoot: '/Users/dev/repo',
              }),
            };
          }
          if (op === 'preflightRemove') {
            return {
              status: 200,
              body: JSON.stringify({
                isLinkedWorktree: true,
                canonicalRoot: String(payload['path']),
                branch: 'feat/fence',
                canRemove: true,
                forceOverridable: false,
                blockers: [],
                dirtyCount: 0,
                untrackedCount: 0,
                unpushedCount: 0,
                ignoredCount: 0,
                ...(dirtyAt === op
                  ? { ...dirty, canRemove: false, forceOverridable: true }
                  : {}),
                ...(workerAlreadyRemoved ? { alreadyRemoved: true } : {}),
              }),
            };
          }
          if (op === 'remove') {
            if (dirtyAt === op) {
              return {
                status: 409,
                body: JSON.stringify({
                  ...dirty,
                  code: 'worktree_dirty',
                  workspaceUnbound: true,
                }),
              };
            }
            if (workerFailRemove) {
              return {
                status: 503,
                errorCode: 'worktree_remove_failed',
                body: JSON.stringify({
                  code: 'worktree_remove_failed',
                  error: 'Transient worker I/O failure',
                }),
              };
            }
            return {
              status: 200,
              body: JSON.stringify({
                ok: true,
                worktreeRemoved: true,
                branchDeleted: payload['deleteBranch'] === true,
                ...(workerAlreadyRemoved ? { alreadyRemoved: true } : {}),
              }),
            };
          }
          return { status: 400 };
        },
      });

    const created = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`,
      { operation: 'create', branchName: 'feat/fence' },
      ownerHeaders(),
    );
    expect(created.status).toBe(200);
    const wtId = String(
      (created.json['workspace'] as Record<string, unknown>)['workspaceId'],
    );
    const wtRecord = gateway.store.findWorkspaceById(TENANT, wtId)!;
    const wtUrl = `${gateway.publicUrl}/v1/personal-workers/workspaces/${wtId}/worktree`;

    // 1. Active RUNNING lease blocks preflightRemove & remove BEFORE touching Worker or Java.
    events.length = 0;
    gateway.store.upsertLease({
      leaseId: 'lease-active-1',
      leaseTokenHash: 'hash-1',
      leaseEpoch: 1,
      handle: 'str:handle-1',
      runtimeInstanceId: 'rti-1',
      runtimeIncarnation: 'inc-1',
      provisionRequestId: 'prov-1',
      identity: null,
      tenantId: TENANT,
      actorId: ACTOR,
      workspaceId: wtId,
      nodeId: wtRecord.nodeId,
      canonicalRoot: wtRecord.canonicalRoot,
      virtualMountRoot: wtRecord.virtualMountRoot,
      providerId: wtRecord.providerId,
      physicalKey: wtRecord.physicalKey,
      registrationRevision: wtRecord.registrationRevision,
      storageRef: wtRecord.storageRef,
      state: 'RUNNING',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const leasePre = await postJson(
      wtUrl,
      { operation: 'preflightRemove' },
      ownerHeaders(),
    );
    expect(leasePre.status).toBe(200);
    expect(leasePre.json).toMatchObject({
      canRemove: false,
      forceOverridable: false,
      blockers: [expect.objectContaining({ code: 'worktree_active_lease' })],
    });
    const leaseRm = await postJson(
      wtUrl,
      { operation: 'remove', force: true },
      ownerHeaders(),
    );
    expect(leaseRm.status).toBe(409);
    expect((leaseRm.json['error'] as Record<string, unknown>)['code']).toBe(
      'worktree_active_lease',
    );
    expect(events).toEqual([]);

    gateway.store.updateLeaseState('lease-active-1', 'STOPPED', Date.now());

    const unsupported = await postJson(
      wtUrl,
      { operation: 'remove', deleteBranch: true, expectedBranch: 'feat/fence' },
      ownerHeaders(),
    );
    expect(unsupported.status).toBe(501);
    expect(unsupported.json).toHaveProperty(
      'error.code',
      'worktree_branch_delete_unsupported',
    );
    expect(events).toEqual(['worker:preflightRemove']);

    // 2. Java Step 2 refusal prevents Worker Step 3 disk removal and retains Gateway row.
    events.length = 0;
    javaBlockRemove = true;
    const javaBlocked = await postJson(
      wtUrl,
      { operation: 'remove' },
      ownerHeaders(),
    );
    expect(javaBlocked.status).toBe(409);
    expect((javaBlocked.json['error'] as Record<string, unknown>)['code']).toBe(
      'external_workspace_conflict',
    );
    expect(events).toEqual(['worker:preflightRemove', 'java:remove']);
    expect(gateway.store.findWorkspaceById(TENANT, wtId)).not.toBeNull();

    javaBlockRemove = false;
    for (dirtyAt of ['preflightRemove', 'remove']) {
      const blocked = await postJson(
        wtUrl,
        { operation: 'remove' },
        ownerHeaders(),
      );
      expect(blocked.status).toBe(409);
      expect(blocked.json).toMatchObject({
        error: { code: 'worktree_dirty', details: dirty },
      });
      expect(blocked.json).toHaveProperty('error.details.scanComplete', false);
      if (dirtyAt === 'remove') {
        expect(blocked.json).toHaveProperty(
          'error.details.workspaceUnbound',
          true,
        );
      } else {
        expect(blocked.json).not.toHaveProperty(
          'error.details.workspaceUnbound',
        );
      }
    }
    dirtyAt = undefined;

    // 3. Worker Step 3 failure retains Gateway row so caller can retry idempotently.
    events.length = 0;
    workerFailRemove = true;
    const step3Fail = await postJson(
      wtUrl,
      { operation: 'remove' },
      ownerHeaders(),
    );
    expect(step3Fail.status).toBe(503);
    expect(events).toEqual([
      'worker:preflightRemove',
      'java:remove',
      'worker:remove',
    ]);
    expect(gateway.store.findWorkspaceById(TENANT, wtId)).not.toBeNull();

    // 4. Retry succeeds cleanly (absent dir idempotent) and deletes Gateway row in Step 4.
    events.length = 0;
    workerFailRemove = false;
    workerAlreadyRemoved = true;
    const retryOk = await postJson(
      wtUrl,
      { operation: 'remove' },
      ownerHeaders(),
    );
    expect(retryOk.status).toBe(200);
    expect(retryOk.json).toEqual({
      ok: true,
      branchDeleted: false,
      alreadyRemoved: true,
    });
    expect(events).toEqual([
      'worker:preflightRemove',
      'java:remove',
      'worker:remove',
    ]);
    expect(gateway.store.findWorkspaceById(TENANT, wtId)).toBeNull();
    expect(gateway.store.removedWorkspaceRevision(TENANT, ACTOR, wtId)).toBe(
      wtRecord.registrationRevision,
    );
    const manageReq = javaRequests.find(
      (r) =>
        r.pathname ===
        '/internal/managed-workspaces/v1/workspace:manage-external',
    );
    expect(manageReq?.headers['authorization']).toBe('Bearer java-op-secret');
    expect(manageReq?.headers['x-qwen-tenant-id']).toBe(TENANT);
  });

  it('does not bind or remove a directory replaced before registration', async () => {
    const { gateway, sourceWorkspaceId, worktreeCalls } =
      await setupWorktreeGateway({
        onRegisterStorage: ({ path }) => ({
          status: 200,
          body: JSON.stringify({
            allowed: true,
            canonicalRoot: path,
            markerId: path === '/Users/dev/repo' ? 'source' : 'replacement',
          }),
        }),
      });
    const result = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`,
      { operation: 'create', branchName: 'feat/new-wt' },
      ownerHeaders(),
    );
    expect(result.status).toBe(409);
    expect(result.json).toHaveProperty('error.code', 'workspace_changed');
    expect(gateway.store.listWorkspacesByOwner(TENANT, ACTOR)).toHaveLength(1);
    expect(worktreeCalls.map((call) => call['operation'])).toEqual(['create']);
  });

  it('rejects a worker create reply that aliases an existing workspace without invoking compensating removal', async () => {
    const { gateway, sourceWorkspaceId, worktreeCalls } =
      await setupWorktreeGateway({
        onWorktree: (payload) => {
          if (payload['operation'] === 'create') {
            return {
              status: 200,
              body: JSON.stringify({
                canonicalPath: '/Users/dev/repo',
                markerId: 'marker:/Users/dev/repo',
                branch: 'feat/alias-source',
                baseCommit: BASE_COMMIT,
                mainRepoRoot: '/Users/dev/repo',
              }),
            };
          }
          return { status: 200, body: JSON.stringify({ ok: true }) };
        },
      });

    const resp = await postJson(
      `${gateway.publicUrl}/v1/personal-workers/workspaces/${sourceWorkspaceId}/worktree`,
      { operation: 'create', branchName: 'feat/alias-source' },
      ownerHeaders(),
    );
    expect(resp.status).toBe(502);
    expect((resp.json['error'] as Record<string, unknown>)['code']).toBe(
      'personal_worker_invalid_response',
    );
    expect(worktreeCalls).toHaveLength(1);
    expect(worktreeCalls[0]!['operation']).toBe('create');
  });
});
