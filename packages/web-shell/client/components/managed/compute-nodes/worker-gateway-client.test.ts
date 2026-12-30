/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../../test/zh-tw-glyphs';
import {
  COMPUTE_NODES_MESSAGES_EN,
  COMPUTE_NODES_MESSAGES_ZH,
  COMPUTE_NODES_MESSAGES_ZH_TW,
  formatWorkerGatewayError,
  getComputeNodesMessages,
} from './compute-nodes-messages';
import { getWorkerWorkspaceMessages } from './worker-workspace-messages';
import {
  WorkerGatewayClientError,
  buildLoopbackReverseTunnelCommand,
  buildWorkerEnrollCommand,
  createWorkerGatewayClient,
  formatCapacityBytes,
  formatCountdownMmSs,
  isCandidateEligible,
  isPairingLoopbackHost,
  isWorkerEnrollCommandError,
  type WorkerGatewayNode,
} from './worker-gateway-client';

function makeNode(
  overrides: Partial<WorkerGatewayNode> = {},
): WorkerGatewayNode {
  return {
    nodeId: 'node-1',
    displayName: 'Build Box 01',
    status: 'ACTIVE',
    onlineState: 'ONLINE',
    online: true,
    tokenGeneration: 1,
    protocolVersion: 1,
    clientVersion: '0.31.0',
    platform: 'linux',
    capabilities: ['git', 'node'],
    allowedRoots: ['/srv/work'],
    lastHeartbeatAt: 1_700_000_000_000,
    revokedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

it('maps only valid resource fields, including zero space, on nodes and directories', async () => {
  const valid = {
    arch: 'arm64',
    cpuCount: 8,
    cpuPercent: 0,
    totalMemoryBytes: 8192,
    availableMemoryBytes: 0,
    singleRootFreeBytes: 0,
    sampledAt: new Date().toISOString(),
  };
  const directory = {
    exists: true,
    isDirectory: true,
    allowed: true,
    canonicalPath: '/work',
    diskFreeBytes: 0,
  };
  const client = createWorkerGatewayClient({
    request: async () =>
      jsonResponse({
        nodes: [
          { nodeId: 'one', resources: { ...valid, extra: 'drop' } },
          {
            nodeId: 'two',
            resources: {
              arch: 'arm64',
              cpuCount: 0,
              cpuPercent: 101,
              totalMemoryBytes: 1,
              availableMemoryBytes: 2,
              singleRootFreeBytes: -1,
              sampledAt: 'invalid',
            },
          },
          { nodeId: 'legacy' },
        ],
        ...directory,
        directories: [],
      }),
  });
  const { nodes } = await client.listNodes();
  expect(nodes.map((n) => n.resources)).toEqual([
    valid,
    { arch: 'arm64', totalMemoryBytes: 1 },
    undefined,
  ]);
  expect(await client.probeDirectory('one', '/work')).toEqual(directory);
  expect(await client.listDirectory('one', '/work')).toEqual({
    ...directory,
    directories: [],
    truncated: false,
  });
});

it('drops disk space from contradictory probes and rejects non-object payloads', async () => {
  const probe = async (patch: Record<string, unknown>) => {
    const client = createWorkerGatewayClient({
      request: async () =>
        jsonResponse({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/work',
          diskFreeBytes: 42,
          ...patch,
        }),
    });
    return client.probeDirectory('one', '/work');
  };
  expect(await probe({ allowed: false })).not.toHaveProperty('diskFreeBytes');
  expect(await probe({ exists: false })).not.toHaveProperty('diskFreeBytes');
  expect(await probe({ isDirectory: false })).not.toHaveProperty(
    'diskFreeBytes',
  );
  expect(await probe({ diskFreeBytes: -1 })).not.toHaveProperty(
    'diskFreeBytes',
  );
  const malformed = createWorkerGatewayClient({
    request: async () => jsonResponse([1, 2]),
  });
  await expect(malformed.probeDirectory('one', '/work')).rejects.toMatchObject({
    status: 502,
  });
});

function parseMsvcCommandLine(commandLine: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < commandLine.length) {
    while (commandLine[i] === ' ' || commandLine[i] === '\t') i++;
    if (i >= commandLine.length) break;
    let arg = '';
    let inQuotes = false;
    while (
      i < commandLine.length &&
      (inQuotes || (commandLine[i] !== ' ' && commandLine[i] !== '\t'))
    ) {
      if (commandLine[i] === '\\') {
        let slashes = 0;
        while (commandLine[i] === '\\') {
          slashes++;
          i++;
        }
        if (commandLine[i] === '"') {
          arg += '\\'.repeat(slashes >> 1);
          if (slashes % 2) arg += '"';
          else inQuotes = !inQuotes;
          i++;
        } else {
          arg += '\\'.repeat(slashes);
        }
      } else if (commandLine[i] === '"') {
        inQuotes = !inQuotes;
        i++;
      } else {
        arg += commandLine[i++];
      }
    }
    args.push(arg);
  }
  return args;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('worker-gateway-client', () => {
  it.each([
    undefined,
    'http://remote.example',
    'https://gw.example/?x=1',
    'https://gw.example/qwen',
    'http://192.168.1.2:8780',
  ])(
    'does not issue a token without a trusted managed gateway origin (%s)',
    async (publicUrl) => {
      const request = vi.fn(async () =>
        jsonResponse({ workerGateway: { enabled: true, publicUrl } }),
      );
      await expect(
        createWorkerGatewayClient({ request }).createEnrollmentToken(),
      ).rejects.toThrow('Worker gateway address unavailable');
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(
        '/managed/local/ops/status',
        expect.objectContaining({ method: 'GET' }),
      );
    },
  );

  it('caches ops policy for the client lifetime and retries failed reads without caching null', async () => {
    let mode: 'fail' | 'ok' | 'disabled' = 'fail';
    const request = vi.fn(async (path: string) => {
      expect(path).toBe('/managed/local/ops/status');
      if (mode === 'fail') {
        return jsonResponse({ error: 'unavailable' }, 404);
      }
      if (mode === 'disabled') {
        return jsonResponse({ workerGateway: { enabled: false } });
      }
      return jsonResponse({
        workerGateway: { enabled: true, externalShellEnabled: false },
      });
    });
    const client = createWorkerGatewayClient({ request });

    await expect(client.getOpsPolicy!()).resolves.toBeNull();
    mode = 'disabled';
    await expect(client.getOpsPolicy!()).resolves.toBeNull();
    mode = 'ok';
    const [first, second] = await Promise.all([
      client.getOpsPolicy!(),
      client.getOpsPolicy!(),
    ]);
    expect(first).toEqual({ externalShellEnabled: false });
    expect(second).toEqual({ externalShellEnabled: false });
    expect(request).toHaveBeenCalledTimes(3);

    await expect(client.getOpsPolicy!()).resolves.toEqual({
      externalShellEnabled: false,
    });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('accepts the full loopback range for pairing gateway hosts', () => {
    for (const host of [
      'localhost',
      '127.0.0.1',
      '127.0.0.2',
      '::1',
      '[::1]',
    ]) {
      expect(isPairingLoopbackHost(host)).toBe(true);
    }
    expect(isPairingLoopbackHost('192.168.1.2')).toBe(false);
  });

  it('carries a verified loopback Gateway origin on the issued enrollment token', async () => {
    const request = vi.fn(async (path: string) =>
      path === '/managed/local/ops/status'
        ? jsonResponse({
            workerGateway: {
              enabled: true,
              publicUrl: 'http://127.0.0.2:8780',
            },
          })
        : jsonResponse({
            pairingId: 'pair',
            enrollmentToken: 'qw_enr_once',
            displayName: 'Host',
            expiresAt: 1,
          }),
    );
    const issued = await createWorkerGatewayClient({
      request,
    }).createEnrollmentToken();
    expect(issued.gatewayOrigin).toBe('http://127.0.0.2:8780');
  });

  it('calls device-code approve/deny and enrollment token endpoints with expected payloads and headers without exposing browser device-code start or poll', async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        expect(headers.get('X-Qwen-Tenant-Id')).toBe('tenant-a');
        expect(headers.get('X-Qwen-Actor-Id')).toBe('actor-1');
        expect(headers.get('X-Qwen-Management-Token')).toBe('mgmt-secret');

        if (
          url ===
          'https://gw.example.com/v1/personal-workers/device-codes/approve'
        ) {
          return jsonResponse({
            pairingId: 'pair-1',
            displayName: 'Laptop',
            status: 'approved',
          });
        }
        if (
          url === 'https://gw.example.com/v1/personal-workers/device-codes/deny'
        ) {
          return jsonResponse({ status: 'denied' });
        }
        if (
          url === 'https://gw.example.com/v1/personal-workers/enrollment-tokens'
        ) {
          return jsonResponse({
            pairingId: 'pair-2',
            enrollmentToken: 'qw_enr_once',
            displayName: 'GPU Host',
            expiresAt: 1_700_000_900_000,
          });
        }
        return jsonResponse(
          { error: { code: 'not_found', message: 'nope' } },
          404,
        );
      },
    );

    const client = createWorkerGatewayClient({
      baseUrl: 'https://gw.example.com/',
      fetch: fetchMock,
      tenantId: 'tenant-a',
      actorId: 'actor-1',
      managementToken: 'mgmt-secret',
    });

    expect('startDeviceCode' in client).toBe(false);
    expect('pollDeviceCode' in client).toBe(false);

    const approved = await client.approveDeviceCode({
      userCode: 'ABCD-EFGH',
      displayName: 'Laptop',
    });
    expect(approved.status).toBe('approved');

    const denied = await client.denyDeviceCode('WXYZ-1234');
    expect(denied.status).toBe('denied');

    const enrolled = await client.createEnrollmentToken('GPU Host');
    expect(enrolled.enrollmentToken).toBe('qw_enr_once');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('calls node lifecycle, Step 2b probe/drain/enable, directory probe, workspace creation, and placement preview routes', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });

        if (url.endsWith('/v1/personal-workers/nodes?includeRevoked=true')) {
          return jsonResponse({ nodes: [makeNode()] });
        }
        if (url.endsWith('/v1/personal-workers/nodes/node%2F1/probe')) {
          return jsonResponse({
            node: makeNode({ nodeId: 'node/1', cpuCores: 16 }),
          });
        }
        if (url.endsWith('/v1/personal-workers/nodes/node%2F1/drain')) {
          return jsonResponse(makeNode({ nodeId: 'node/1', draining: true }));
        }
        if (url.endsWith('/v1/personal-workers/nodes/node%2F1/enable')) {
          return jsonResponse(makeNode({ nodeId: 'node/1', draining: false }));
        }
        if (
          url.endsWith('/v1/personal-workers/nodes/node%2F1') &&
          method === 'DELETE'
        ) {
          return jsonResponse(
            makeNode({ nodeId: 'node/1', status: 'REVOKED', online: false }),
          );
        }
        if (url.endsWith('/v1/personal-workers/probe-directory')) {
          return jsonResponse({
            exists: true,
            isDirectory: true,
            allowed: true,
            canonicalPath: '/srv/work/repo',
          });
        }
        if (
          url.endsWith('/v1/personal-workers/workspaces') &&
          method === 'POST'
        ) {
          return jsonResponse({
            workspaceId: 'ws-ext-1',
            nodeId: 'node/1',
            canonicalRoot: '/srv/work/repo',
            virtualMountRoot: '/mnt/ws-ext-1',
            aliasPath: '/mnt/ws-ext-1',
            displayName: 'repo',
            isolationClass: 'workspace',
          });
        }
        if (url.endsWith('/v1/personal-workers/placement:preview')) {
          return jsonResponse({
            selectedNodeId: 'node/1',
            candidates: [
              { nodeId: 'node/1', score: 0.92, eligible: true },
              {
                nodeId: 'node-2',
                eligible: false,
                ineligibleReason: 'draining',
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      },
    );

    const client = createWorkerGatewayClient({ fetch: fetchMock });

    const listed = await client.listNodes({ includeRevoked: true });
    expect(listed.supported).toBe(true);
    expect(listed.nodes).toHaveLength(1);

    const probed = await client.probeNode('node/1');
    expect(probed.cpuCores).toBe(16);

    const drained = await client.drainNode('node/1');
    expect(drained.draining).toBe(true);

    const enabled = await client.enableNode('node/1');
    expect(enabled.draining).toBe(false);

    const dirProbe = await client.probeDirectory('node/1', '/srv/work/repo');
    expect(dirProbe.allowed).toBe(true);
    expect(dirProbe.canonicalPath).toBe('/srv/work/repo');

    const createdWs = await client.createWorkspace({
      nodeId: 'node/1',
      path: '/srv/work/repo',
      displayName: 'repo',
      isolationClass: 'workspace',
    });
    expect(createdWs.workspaceId).toBe('ws-ext-1');

    const preview = await client.previewPlacement({
      workspaceId: 'ws-ext-1',
      requiredCapabilities: ['git'],
    });
    expect(preview.selectedNodeId).toBe('node/1');
    expect(preview.candidates).toHaveLength(2);

    const removed = await client.removeNode('node/1');
    expect(removed.status).toBe('REVOKED');

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /v1/personal-workers/nodes?includeRevoked=true',
      'POST /v1/personal-workers/nodes/node%2F1/probe',
      'POST /v1/personal-workers/nodes/node%2F1/drain',
      'POST /v1/personal-workers/nodes/node%2F1/enable',
      'POST /v1/personal-workers/probe-directory',
      'POST /v1/personal-workers/workspaces',
      'POST /v1/personal-workers/placement:preview',
      'DELETE /v1/personal-workers/nodes/node%2F1',
    ]);
  });

  it('rejects malformed runner toggle responses', async () => {
    const request = vi.fn(async () => jsonResponse({ enabled: 'true' }));
    const client = createWorkerGatewayClient({ request });
    await expect(
      client.setRunnerEnabled('node-1', { enabled: true, revision: 'r1' }),
    ).rejects.toMatchObject({
      status: 502,
      code: 'invalid_response',
    });
    expect(request).toHaveBeenCalledWith(
      '/v1/personal-workers/nodes/node-1/runner',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ enabled: true, revision: 'r1' }),
      }),
    );
  });

  it('treats a node list containing malformed entries as unsupported', async () => {
    const fetchMalformed = vi.fn(async () =>
      jsonResponse({ nodes: [makeNode(), { nodeId: 123 }, null] }),
    );
    const client = createWorkerGatewayClient({
      baseUrl: 'https://gw.example.com',
      fetch: fetchMalformed,
    });
    await expect(client.listNodes()).rejects.toMatchObject({
      status: 502,
      code: 'invalid_response',
    });
  });

  it('gracefully degrades listNodes and listWorkspaces on 404 or non-gateway JSON', async () => {
    const fetch404 = vi.fn(
      async () => new Response('Not Found', { status: 404 }),
    );
    const client404 = createWorkerGatewayClient({ fetch: fetch404 });
    expect(await client404.listNodes()).toEqual({
      supported: false,
      nodes: [],
    });
    expect(await client404.listWorkspaces()).toEqual({
      supported: false,
      workspaces: [],
    });

    const fetchNonGateway = vi.fn(async () => jsonResponse({ ok: true }));
    const clientNonGateway = createWorkerGatewayClient({
      fetch: fetchNonGateway,
    });
    expect(await clientNonGateway.listNodes()).toEqual({
      supported: false,
      nodes: [],
    });
    expect(await clientNonGateway.listWorkspaces()).toEqual({
      supported: false,
      workspaces: [],
    });
  });

  it('parses gateway error envelopes and maps known codes in EN and ZH', async () => {
    const fetchErr = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            code: 'personal_worker_offline',
            message: 'Personal worker device is currently offline.',
          },
        },
        503,
      ),
    );
    const client = createWorkerGatewayClient({ fetch: fetchErr });
    await expect(client.probeDirectory('node-1', '/tmp')).rejects.toMatchObject(
      {
        name: 'WorkerGatewayClientError',
        status: 503,
        code: 'personal_worker_offline',
      },
    );

    const err = new WorkerGatewayClientError(
      403,
      'personal_worker_device_pairing_disabled',
      'disabled',
    );
    expect(formatWorkerGatewayError(err, COMPUTE_NODES_MESSAGES_EN)).toContain(
      'enrollment token',
    );
    expect(formatWorkerGatewayError(err, COMPUTE_NODES_MESSAGES_ZH)).toContain(
      '一次性注册令牌',
    );
  });

  it.each([
    ['runner_changed', 'Refresh nodes', '刷新节点'],
    ['runner_pool_unavailable', 'new pool ID', '新池 ID'],
    ['worker_revoked', 'revoked', '已被撤销'],
    ['worker_gateway_timeout', 'timed out', '超时'],
    ['worker_gateway_request_failed', 'complete the request', '未能完成请求'],
  ])('explains %s even when Serve replaces the message', (code, en, zh) => {
    const error = new WorkerGatewayClientError(409, code, 'Request failed');
    expect(
      formatWorkerGatewayError(error, COMPUTE_NODES_MESSAGES_EN),
    ).toContain(en);
    expect(
      formatWorkerGatewayError(error, COMPUTE_NODES_MESSAGES_ZH),
    ).toContain(zh);
  });

  it('keeps EN and ZH message catalogs symmetric and formats helper outputs', () => {
    expect(Object.keys(COMPUTE_NODES_MESSAGES_ZH).sort()).toEqual(
      Object.keys(COMPUTE_NODES_MESSAGES_EN).sort(),
    );
    expect(COMPUTE_NODES_MESSAGES_ZH.slotCounts(1, 2, 3, 4, 5)).toContain(
      '排空中（含前述槽位）：5',
    );
    expect(Object.keys(COMPUTE_NODES_MESSAGES_ZH_TW).sort()).toEqual(
      Object.keys(COMPUTE_NODES_MESSAGES_EN).sort(),
    );
    expect(getComputeNodesMessages('zh-CN').title).toBe('远端计算节点');
    expect(getComputeNodesMessages('zh-TW').title).toBe('遠端計算節點');
    expect(COMPUTE_NODES_MESSAGES_ZH_TW.statusRevoked).toBe('已撤銷');
    expect(COMPUTE_NODES_MESSAGES_ZH_TW.statusRevoked).toBe(
      getWorkerWorkspaceMessages('zh-TW').statusRevoked,
    );
    expect(getComputeNodesMessages('en').title).toBe(
      COMPUTE_NODES_MESSAGES_EN.title,
    );
    const samples: Record<string, unknown[]> = {
      summaryCounts: [1, 2, 1],
      capacitySessions: [1, 2],
      capacityTurns: [1, 2],
      capacityWeight: [1],
      allowedRootsLabel: [['/srv/ws']],
      nodeActionUnsupported: ['drain'],
      workspacesTitle: [2],
      placementSelected: ['node-1'],
      placementScore: [0.5],
      placementIneligible: ['offline'],
      pairingApprovedFeedback: ['dev'],
      pairingExpiresIn: ['01:00'],
      loopbackTunnelDescription: [8080],
      workspaceBindTitle: ['node'],
      workspaceCreateSummary: ['node', '/tmp', 'shared'],
      workspaceProbeAllowed: ['/tmp'],
      workspaceProbeBlocked: ['denied'],
      workspaceCreatedFeedback: ['ws', '/mnt'],
      locationNodeLabel: ['dev', 'linux', 'online'],
      existingWorkspaceDifferentIsolation: ['shared'],
    };
    for (const [key, value] of Object.entries(COMPUTE_NODES_MESSAGES_ZH_TW)) {
      const text =
        typeof value === 'function'
          ? String(value(...(samples[key] ?? [])))
          : Array.isArray(value)
            ? value.join('')
            : String(value);
      expect(`${key}: ${text}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
    for (const reason of [
      'outside_allowed_roots',
      'not_found',
      'path_not_found',
      'not_a_directory',
      'invalid_path',
      'path_unreadable',
      'directory_unreadable',
      'no_allowed_roots_configured',
      'path_unsupported',
      'local_policy_denied',
      'path_too_long',
      'path_exceeds_1024_characters',
    ]) {
      expect(
        `${reason}: ${COMPUTE_NODES_MESSAGES_ZH_TW.workspaceProbeBlocked(reason)}`,
      ).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
    expect(formatCapacityBytes(16 * 1024 * 1024 * 1024)).toBe('16.0 GiB');
    expect(formatCapacityBytes(512 * 1024 * 1024)).toBe('512 MiB');
    expect(formatCapacityBytes(null)).toBeNull();
    expect(formatCountdownMmSs(125_000, 0)).toBe('02:05');
    expect(formatCountdownMmSs(0, 10_000)).toBe('00:00');
    expect(
      buildWorkerEnrollCommand(
        'tok_123',
        'https://gw.example.com/',
        '/srv/app',
      ),
    ).toBe(
      "printf '%s' 'tok_123' | qwen worker connect --server https://gw.example.com --root /srv/app --token-stdin --start",
    );
    expect(
      buildWorkerEnrollCommand(
        "tok'123$x",
        'https://gw.example.com',
        "/srv/Bob's $repo",
      ),
    ).toBe(
      `printf '%s' 'tok'"'"'123$x' | qwen worker connect --server https://gw.example.com --root '/srv/Bob'"'"'s $repo' --token-stdin --start`,
    );
    expect(
      buildWorkerEnrollCommand(
        'tok_123',
        'https://gw.example.com',
        '/srv/$repo',
      ),
    ).toContain(`--root '/srv/$repo' --token-stdin --start`);
    expect(
      buildWorkerEnrollCommand(
        'tok_123',
        'https://gw.example.com',
        'C:\\Users\\Alice\\My Project',
      ),
    ).toBe(
      'echo tok_123 | qwen worker connect --server "https://gw.example.com" --root "C:\\Users\\Alice\\My Project" --token-stdin --start',
    );
    expect(
      buildWorkerEnrollCommand(
        'tok_123',
        'https://gw.example.com',
        'C:\\Projects\\R&D',
      ),
    ).toContain('--root "C:\\Projects\\R&D" --token-stdin --start');
    // Safe ASCII tokens that start with a digit or match cmd echo keywords use
    // powershell -NoProfile -Command so the command works in both cmd.exe and PowerShell.
    expect(
      buildWorkerEnrollCommand(
        'on',
        'https://gw.example.com',
        'C:\\Projects\\ok',
      ),
    ).toBe(
      `powershell -NoProfile -Command "'on'" | qwen worker connect --server "https://gw.example.com" --root "C:\\Projects\\ok" --token-stdin --start`,
    );
    expect(
      buildWorkerEnrollCommand(
        '00123',
        'https://gw.example.com',
        'C:\\Projects\\ok',
      ),
    ).toBe(
      `powershell -NoProfile -Command "'00123'" | qwen worker connect --server "https://gw.example.com" --root "C:\\Projects\\ok" --token-stdin --start`,
    );
    // Windows enrollment tokens fail closed on Unicode smart quotes, cmd.exe
    // metacharacters, whitespace, and lone surrogates.
    for (const badWinToken of [
      "tok'123$x",
      'tok\u2018bad',
      'tok\u2019bad',
      'tok\u201Abad',
      'tok\u201Bbad',
      'tok&calc',
      'tok|calc',
      'tok>out',
      'tok<in',
      'tok^x',
      'tok%PATH%',
      'tok"quote',
      'tok;cmd',
      'tok space',
    ]) {
      expect(() =>
        buildWorkerEnrollCommand(
          badWinToken,
          'https://gw.example.com',
          'C:\\Projects\\ok',
        ),
      ).toThrow(/unsupported shell characters/);
    }
    for (const badToken of [
      '',
      '   ',
      'tok\nrm -rf /',
      'tok\r\nevil',
      'tok\uD800bad',
    ]) {
      expect(() =>
        buildWorkerEnrollCommand(
          badToken,
          'https://gw.example.com',
          '/srv/app',
        ),
      ).toThrow(/Enrollment token/);
    }
    for (const unsafeRoot of [
      'C:\\Projects\\$repo',
      'C:\\Projects\\%USER%\\repo',
      'C:\\Projects\\`repo',
      'C:\\x"; calc; echo "',
      '\\\\server\\$share\\repo',
    ]) {
      expect(() =>
        buildWorkerEnrollCommand(
          'tok_123',
          'https://gw.example.com',
          unsafeRoot,
        ),
      ).toThrow(/cannot contain/);
    }
    expect(
      buildWorkerEnrollCommand(
        'tok_123',
        'http://[::1]:4170',
        'C:\\Projects\\R&D',
      ),
    ).toBe(
      'echo tok_123 | qwen worker connect --server "http://[::1]:4170" --root "C:\\Projects\\R&D" --token-stdin --start',
    );
    expect(
      buildWorkerEnrollCommand(
        'tok_123',
        'https://gw.example.com/',
        'C:\\Users\\alice\\project\\',
      ),
    ).toContain('--root "C:\\Users\\alice\\project\\\\" --token-stdin --start');
    for (const unsafeServer of [
      'https://gw.example.com/$gw',
      'https://gw.example.com/a%20b',
      'https://gw.example.com/a"b',
    ]) {
      expect(() =>
        buildWorkerEnrollCommand('tok_123', unsafeServer, 'C:\\Projects\\ok'),
      ).toThrow(/cannot contain/);
    }
    for (const winCase of [
      {
        root: 'C:\\Users\\alice\\My Project',
        server: 'https://gw.example.com',
      },
      { root: 'C:\\Users\\alice\\project\\', server: 'http://[::1]:4170' },
      {
        root: '\\\\server\\share\\dir\\',
        server: 'https://gw.example.com/base/',
      },
      { root: 'C:\\', server: 'https://gw.example.com' },
    ]) {
      const cmd = buildWorkerEnrollCommand(
        'tok_123',
        winCase.server,
        winCase.root,
      );
      const [pipePrefix, qwenCmd] = cmd.split(' | ');
      expect(pipePrefix).toBe('echo tok_123');
      expect(parseMsvcCommandLine(qwenCmd)).toEqual([
        'qwen',
        'worker',
        'connect',
        '--server',
        winCase.server.replace(/\/+$/, ''),
        '--root',
        winCase.root,
        '--token-stdin',
        '--start',
      ]);
    }
    expect(
      buildWorkerEnrollCommand(
        'tok_123',
        'https://gw.example.com',
        '\\\\server\\share\\repo',
      ),
    ).toContain('--root "\\\\server\\share\\repo" --token-stdin --start');
    expect(isCandidateEligible({ nodeId: 'a', score: 0.8 })).toBe(true);
    expect(
      isCandidateEligible({ nodeId: 'b', ineligibleReason: 'draining' }),
    ).toBe(false);
  });

  it('tags enroll command failures as token vs argument errors', () => {
    const cases: Array<[string, string, string, 'token' | 'arguments']> = [
      ['', 'https://gw.example.com', '/srv/app', 'token'],
      ['tok\nbad', 'https://gw.example.com', '/srv/app', 'token'],
      ['tok\u2019bad', 'https://gw.example.com', 'C:\\ok', 'token'],
      ['tok&calc', 'https://gw.example.com', 'C:\\ok', 'token'],
      ['tok_123', 'https://gw.example.com/$gw', 'C:\\ok', 'arguments'],
      ['tok_123', 'https://gw.example.com', 'C:\\$repo', 'arguments'],
      ['tok_123', 'https://gw.example.com/\n', 'C:\\ok', 'arguments'],
      ['tok_123', 'https://gw.example.com', '/srv/bad\nroot', 'arguments'],
    ];
    for (const [token, origin, root, expected] of cases) {
      let caught: unknown;
      try {
        buildWorkerEnrollCommand(token, origin, root);
      } catch (error) {
        caught = error;
      }
      if (!isWorkerEnrollCommandError(caught)) {
        throw new Error(`Expected WorkerEnrollCommandError for ${origin}`);
      }
      expect(caught.reason).toBe(expected);
    }
  });

  it('builds SSH reverse-tunnel guidance only for loopback gateway URLs', () => {
    expect(buildLoopbackReverseTunnelCommand('http://127.0.0.1:8780')).toEqual({
      host: '127.0.0.1',
      port: 8780,
      command:
        'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
    });
    expect(buildLoopbackReverseTunnelCommand('http://localhost:4170/')).toEqual(
      {
        host: '127.0.0.1',
        port: 4170,
        command:
          'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:4170:127.0.0.1:4170" user@remote-host',
      },
    );
    expect(buildLoopbackReverseTunnelCommand('http://127.0.0.2:9000')).toEqual({
      host: '127.0.0.2',
      port: 9000,
      command:
        'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.2:9000:127.0.0.2:9000" user@remote-host',
    });
    expect(buildLoopbackReverseTunnelCommand('http://[::1]:8780')).toEqual({
      host: '[::1]',
      port: 8780,
      command:
        'ssh -N -o ExitOnForwardFailure=yes -R "[::1]:8780:[::1]:8780" user@remote-host',
    });
    expect(buildLoopbackReverseTunnelCommand('https://127.0.0.1')).toEqual({
      host: '127.0.0.1',
      port: 443,
      command:
        'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:443:127.0.0.1:443" user@remote-host',
    });
    expect(buildLoopbackReverseTunnelCommand('http://localhost')).toEqual({
      host: '127.0.0.1',
      port: 80,
      command:
        'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:80:127.0.0.1:80" user@remote-host',
    });
    for (const nonLoopback of [
      '',
      'not-a-url',
      'https://gw.example.com',
      'http://192.168.0.128:8780',
      'http://127.0.0.1:8780?x=1',
      'http://user:pass@127.0.0.1:8780',
    ]) {
      expect(buildLoopbackReverseTunnelCommand(nonLoopback)).toBeNull();
    }
  });

  it('normalizes minimal node payloads without required display fields', async () => {
    const request = vi.fn(async () =>
      jsonResponse({ nodeId: 'node-minimal', onlineState: 'ONLINE' }),
    );
    const client = createWorkerGatewayClient({ request });
    const node = await client.getNode('node-minimal');
    expect(node).toMatchObject({
      nodeId: 'node-minimal',
      displayName: 'node-minimal',
      status: 'ACTIVE',
      onlineState: 'ONLINE',
      online: true,
      clientVersion: '',
      platform: '',
      capabilities: [],
      allowedRoots: [],
    });
  });

  it('normalizes nested Step 2b node.capacity payloads and sends nodeIds for placement:preview', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const body =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        calls.push({ url, body });
        if (url.endsWith('/v1/personal-workers/nodes')) {
          return jsonResponse({
            nodes: [
              {
                nodeId: 'pwn_nested_1',
                displayName: 'Nested Cap Node',
                status: 'ACTIVE',
                onlineState: 'ONLINE',
                online: true,
                draining: false,
                tokenGeneration: 1,
                protocolVersion: 1,
                clientVersion: '0.31.0',
                platform: 'linux',
                capabilities: ['files/1'],
                allowedRoots: ['/work'],
                lastHeartbeatAt: 1700000000000,
                lastProbeAt: 1700000001000,
                revokedAt: null,
                createdAt: 1700000000000,
                updatedAt: 1700000001000,
                capacity: {
                  cpuCores: 16,
                  memoryFreeBytes: 17_179_869_184,
                  memoryTotalBytes: 34_359_738_368,
                  diskFreeBytes: 214_748_364_800,
                  activeSessions: 2,
                  maxSessions: 8,
                  activeTurns: 1,
                  maxTurns: 4,
                  weight: 250,
                  reportedAt: 1700000001000,
                },
              },
            ],
          });
        }
        if (url.endsWith('/v1/personal-workers/placement:preview')) {
          return jsonResponse({
            selectedNodeId: 'pwn_nested_1',
            candidates: [
              {
                nodeId: 'pwn_nested_1',
                eligible: true,
                score: 0.91,
                capacity: {
                  cpuCores: 16,
                  memoryFreeBytes: 17_179_869_184,
                  diskFreeBytes: 214_748_364_800,
                  activeSessions: 2,
                  maxSessions: 8,
                  weight: 250,
                },
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      },
    );

    const client = createWorkerGatewayClient({
      baseUrl: 'https://gw.example.com',
      fetch: fetchMock,
    });
    const list = await client.listNodes();
    expect(list.supported).toBe(true);
    expect(list.nodes[0]).toMatchObject({
      nodeId: 'pwn_nested_1',
      cpuCores: 16,
      memoryFreeBytes: 17_179_869_184,
      diskFreeBytes: 214_748_364_800,
      activeSessions: 2,
      maxSessions: 8,
      activeTurns: 1,
      maxTurns: 4,
      weight: 250,
    });

    const preview = await client.previewPlacement({
      preferredNodeIds: ['pwn_nested_1'],
      requiredCapabilities: ['files/1'],
    });
    expect(calls.at(-1)?.body).toEqual({
      nodeIds: ['pwn_nested_1'],
      requiredCapabilities: ['files/1'],
    });
    expect(preview.candidates[0]).toMatchObject({
      nodeId: 'pwn_nested_1',
      cpuCores: 16,
      memoryFreeBytes: 17_179_869_184,
      maxSessions: 8,
      weight: 250,
    });
  });

  it('lists remote child directories and treats 404/501 as unsupported', async () => {
    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      body?: unknown;
    }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        calls.push({
          url,
          headers,
          body:
            typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        });
        if (url.endsWith('/v1/personal-workers/list-directory')) {
          return jsonResponse({
            exists: true,
            isDirectory: true,
            allowed: true,
            canonicalPath: '/Users/alice/Work',
            directories: [
              { name: 'alpha', canonicalPath: '/Users/alice/Work/alpha' },
              { name: 'bad-entry', canonicalPath: 123 },
            ],
            truncated: true,
          });
        }
        return jsonResponse({}, 404);
      },
    );

    const client = createWorkerGatewayClient({
      baseUrl: 'https://gw.example.com',
      getHeaders: async () => ({ Authorization: 'Bearer daemon-tok' }),
      fetch: fetchMock,
    });
    const listing = await client.listDirectory('pwn_1', '/Users/alice/Work');
    expect(listing).toEqual({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: '/Users/alice/Work',
      directories: [
        { name: 'alpha', canonicalPath: '/Users/alice/Work/alpha' },
      ],
      truncated: true,
    });
    expect(calls[0]).toMatchObject({
      url: 'https://gw.example.com/v1/personal-workers/list-directory',
      body: { nodeId: 'pwn_1', path: '/Users/alice/Work' },
    });
    expect(calls[0]?.headers['authorization']).toBe('Bearer daemon-tok');
    expect(calls[0]?.headers['x-qwen-management-token']).toBeUndefined();

    const unsupportedClient = createWorkerGatewayClient({
      fetch: vi.fn(async () => jsonResponse({ error: 'not_found' }, 501)),
    });
    await expect(
      unsupportedClient.listDirectory('pwn_1', '/Users/alice/Work'),
    ).rejects.toMatchObject({
      status: 501,
      isUnsupported: true,
    });

    const malformedClient = createWorkerGatewayClient({
      fetch: vi.fn(async () => jsonResponse({ exists: true })),
    });
    await expect(
      malformedClient.listDirectory('pwn_1', '/Users/alice/Work'),
    ).rejects.toMatchObject({
      status: 502,
      code: 'invalid_response',
    });

    const credInits: Array<RequestInit | undefined> = [];
    const syncUndefinedClient = createWorkerGatewayClient({
      getHeaders: () => undefined,
      credentials: 'include',
      fetch: vi.fn(async (_url, init) => {
        credInits.push(init);
        return jsonResponse({ nodes: [] });
      }),
    });
    await syncUndefinedClient.listNodes();
    expect(credInits[0]?.credentials).toBe('include');

    const defaultCredClient = createWorkerGatewayClient({
      fetch: vi.fn(async (_url, init) => {
        credInits.push(init);
        return jsonResponse({ nodes: [] });
      }),
    });
    await defaultCredClient.listNodes();
    expect(credInits[1]?.credentials).toBeUndefined();
  });
});
