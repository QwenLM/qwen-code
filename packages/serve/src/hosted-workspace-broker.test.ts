/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerExecutionUnresolved,
  HostedWorkspaceBrokerRejection,
  HostedWorkspaceBrokerTransportError,
} from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { PRIVATE_ROOT_CAPABILITY_DIGEST } from './managed-private-root.js';
import {
  WORKSPACE_CAPABILITY_DIGEST,
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  }
});
const identity = {
  protocolVersion: 1,
  harnessSessionId: 'session',
  runtimeSessionId: 'turn',
};

it('acquires a tool session over remote HTTP only with the TLS opt-out', async ({
  onTestFinished,
}) => {
  const options = { baseUrl: 'http://runtime-broker:4182', token: 'test' };
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: 'session',
  };
  expect(() => new HostedWorkspaceBroker(options, key, 'turn')).toThrow(
    'HTTPS',
  );
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json(runtimeResponse()));
  onTestFinished(() => fetch.mockRestore());

  const broker = new HostedWorkspaceBroker(
    { ...options, requireTls: false },
    key,
    'turn',
  );
  await broker.acquire();

  expect(broker.acquired).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe(
    `${options.baseUrl}/internal/runtime-broker/v1/tool-sessions:acquire`,
  );
  expect(init).toMatchObject({
    method: 'POST',
    headers: { Authorization: 'Bearer test' },
    redirect: 'error',
  });
});

it('resolves and pins Harness capability once without acquiring or warming a Runtime', async () => {
  const requests: string[] = [];
  const broker = await fixture((path, body) => {
    requests.push(path);
    expect(body['runtimeSessionId']).toBeUndefined();
    return {
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          workspaceGeneration: '1',
          capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
          isolationClass: 'workspace',
        },
      },
    };
  });
  await Promise.all([
    broker.resolveCapabilities(),
    broker.resolveCapabilities(),
  ]);
  expect(broker.capabilityDigest).toBe(RESIDENT_WORKSPACE_CAPABILITY_DIGEST);
  expect(requests).toEqual([
    '/internal/runtime-broker/v1/runtimes:capabilities',
  ]);
  expect(broker.acquired).toBe(false);
  expect(broker.runtime).toBeUndefined();
});

it('retains frozen measurements observed by a cancellation status poll', async () => {
  const metadata = {
    protocolVersion: 4,
    executionProtocol: 2,
    resultDigest: 'a'.repeat(64),
    measurements: {
      protocol: 'managed-tool-measurements/1',
      executionDurationMs: 0,
      executionOutcome: 'success',
      file: null,
    },
  };
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'execution',
      status: {
        state: 'settled',
        result: {
          executionStatus: 'success',
          responseParts: [],
          diagnostics: metadata,
        },
      },
    },
  }));
  expect(await broker.status('execution')).toEqual({
    state: 'settled',
    executionStatus: 'success',
  });
  expect(broker.toolMeasurements('execution')).toEqual({
    resultDigest: metadata.resultDigest,
    measurements: metadata.measurements,
  });
  broker.releaseToolMeasurements('execution');
  expect(broker.toolMeasurements('execution')).toBeUndefined();
});

it('reads a fresh saved Workspace context after capabilities were cached', async () => {
  let generation = 0;
  const broker = await fixture(() => ({
    body: {
      protocolVersion: 1,
      harnessSessionId: 'session',
      scope: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceGeneration: '1',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        isolationClass: 'session',
      },
      workspaceContext: {
        cwdRelative: `project-${++generation}`,
        contextRevision: String(generation),
      },
    },
  }));
  await broker.resolveCapabilities();
  expect(await broker.readWorkspaceContext()).toEqual({
    cwdRelative: 'project-2',
    contextRevision: '2',
  });
  expect(await broker.readWorkspaceContext()).toEqual({
    cwdRelative: 'project-3',
    contextRevision: '3',
  });
  expect(broker.acquired).toBe(false);
});

it.each([
  ['a lost connection', { drop: true }],
  ['an outage', { code: 503, body: { error: 'unavailable' } }],
])('repeats the context read of a Turn after %s', async (_name, failure) => {
  let requests = 0;
  const broker = await fixture(() =>
    ++requests === 1
      ? failure
      : {
          body: {
            protocolVersion: 1,
            harnessSessionId: 'session',
            scope: {
              tenantId: 'tenant',
              workspaceId: 'workspace',
              workspaceGeneration: '1',
              capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
              isolationClass: 'session',
            },
            workspaceContext: {
              cwdRelative: '.qwen-managed-worktrees/id/queries',
              contextRevision: '3',
              projectRelative: 'queries',
            },
          },
        },
  );
  await expect(broker.readWorkspaceContext()).rejects.toThrow();
  requests = 0;
  expect(
    await broker.readWorkspaceContext(new AbortController().signal),
  ).toMatchObject({ projectRelative: 'queries' });
  expect(requests).toBe(2);
});

it.each([
  { cwdRelative: '.', contextRevision: '1', projectRelative: '../other' },
  { cwdRelative: '.', contextRevision: '1', projectRelative: null },
  { cwdRelative: '.', contextRevision: 1 },
  { cwdRelative: '.', contextRevision: '0' },
  { cwdRelative: '.', contextRevision: '01' },
  { cwdRelative: '.', contextRevision: '1.5' },
  { cwdRelative: '.', contextRevision: '9'.repeat(20) },
  { cwdRelative: '/absolute', contextRevision: '1' },
  { cwdRelative: '../escape', contextRevision: '1' },
  { cwdRelative: 'a\\b', contextRevision: '1' },
  { cwdRelative: 'https://other', contextRevision: '1' },
  { cwdRelative: 'a//b', contextRevision: '1' },
  { cwdRelative: 'a\u0000b', contextRevision: '1' },
])(
  'rejects an invalid saved Workspace context %j without acquiring a Runtime',
  async (workspaceContext) => {
    const broker = await fixture(() => ({
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          workspaceGeneration: '1',
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
          isolationClass: 'session',
        },
        workspaceContext,
      },
    }));
    await expect(broker.readWorkspaceContext()).rejects.toThrow(
      'Invalid saved Workspace context.',
    );
    expect(broker.acquired).toBe(false);
  },
);

it.each(['http503', 'connection-drop', 'scope-mismatch'])(
  'retries capability resolution after %s while sharing concurrent reads',
  async (failure) => {
    let requests = 0;
    const broker = await fixture(() => {
      requests++;
      if (requests === 1 && failure === 'http503')
        return { code: 503, body: { error: 'unavailable' } };
      if (requests === 1 && failure === 'connection-drop')
        return { drop: true };
      return {
        body: {
          protocolVersion: 1,
          harnessSessionId: 'session',
          scope: {
            tenantId:
              requests === 1 && failure === 'scope-mismatch'
                ? 'foreign'
                : 'tenant',
            workspaceId: 'workspace',
            workspaceGeneration: '1',
            capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
            isolationClass: 'workspace',
          },
        },
      };
    });
    const failed = await Promise.allSettled([
      broker.resolveCapabilities(),
      broker.resolveCapabilities(),
    ]);
    expect(failed.map((result) => result.status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(requests).toBe(1);
    expect(() => broker.capabilityDigest).toThrow('unavailable');
    await Promise.all([
      broker.resolveCapabilities(),
      broker.resolveCapabilities(),
    ]);
    await broker.resolveCapabilities();
    expect(requests).toBe(2);
    expect(broker.capabilityDigest).toBe(RESIDENT_WORKSPACE_CAPABILITY_DIGEST);
    expect(broker.runtime).toBeUndefined();
    expect(broker.acquired).toBe(false);
  },
);

it.each(['tenantId', 'workspaceId', 'capabilityDigest', 'isolationClass'])(
  'refuses a mismatched %s in Harness capability resolution',
  async (field) => {
    const broker = await fixture(() => ({
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          workspaceGeneration: '1',
          capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
          isolationClass: 'workspace',
          [field]: 'wrong',
        },
      },
    }));
    await expect(broker.resolveCapabilities()).rejects.toThrow('scope');
    expect(() => broker.capabilityDigest).toThrow('unavailable');
    expect(broker.runtime).toBeUndefined();
  },
);
async function fixture(
  handler: (
    path: string,
    body: Record<string, unknown>,
  ) => { code?: number; body?: unknown; drop?: boolean },
) {
  const server = createServer(async (req, res) => {
    expect(req.headers.authorization).toBe('Bearer test');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const url = new URL(req.url!, 'http://fixture');
    const response = handler(
      url.pathname,
      body ? JSON.parse(body) : Object.fromEntries(url.searchParams),
    );
    if (response.drop) {
      res.destroy();
      return;
    }
    res.writeHead(response.code ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No fixture listener');
  return new HostedWorkspaceBroker(
    { baseUrl: `http://127.0.0.1:${address.port}`, token: 'test' },
    { tenantId: 'tenant', workspaceId: 'workspace', sessionId: 'session' },
    'turn',
  );
}

function runtimeResponse(provisionerKind?: unknown) {
  return {
    ...identity,
    ready: true,
    acquired: true,
    scope: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '3',
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    },
    runtime: {
      bindingId: 'binding',
      generation: '7',
      ...(provisionerKind !== undefined ? { provisionerKind } : {}),
    },
  };
}

it('pins a child prompt acquisition to the verified shared external process Runtime', async () => {
  const requests: Array<Record<string, unknown>> = [];
  let isolationClass = 'session';
  const broker = await fixture((_path, body) => {
    requests.push(body);
    const response = runtimeResponse('external-workspace');
    return {
      body: {
        ...response,
        childPromptId: body['childPromptId'],
        bindingId: body['expectedBindingId'],
        generation: body['expectedGeneration'],
        scope: {
          ...response.scope,
          capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
          isolationClass,
        },
      },
    };
  });
  await broker.warm();
  expect(broker.externalPackageProcessRuntime).toBe(false);
  isolationClass = 'workspace';
  await broker.warm();
  expect(broker.externalPackageProcessRuntime).toBe(true);
  await broker.recordChildDispatch('turn');
  expect(requests.at(-1)).toMatchObject({
    childPromptId: 'turn',
    expectedBindingId: 'binding',
    expectedGeneration: '7',
  });
  await broker.acquire();
  expect(requests.at(-1)).toMatchObject({
    runtimeSessionId: 'turn',
    expectedBindingId: 'binding',
    expectedGeneration: '7',
  });
  expect(requests.at(-1)).not.toHaveProperty('recoveryBindingId');
});

it('learns from each acquire whether the Worker supervises background work', async () => {
  let declared: unknown = true;
  const broker = await fixture(() => ({
    body: {
      ...runtimeResponse('external-workspace'),
      ...(declared === undefined ? {} : { backgroundWork: declared }),
    },
  }));
  await broker.warm();
  expect(broker.backgroundWork).toBe(false);
  await broker.acquire();
  expect(broker.backgroundWork).toBe(true);
  declared = undefined;
  await broker.acquire();
  expect(broker.backgroundWork).toBe(false);
});

it('reads the runs that the Broker gave up beside the staged entries', async () => {
  let answer: Record<string, unknown> = { entries: [], givenUp: ['lost'] };
  const broker = await fixture((path) => {
    expect(path).toContain('/staged-deliveries/list');
    return {
      body: { protocolVersion: 1, harnessSessionId: 'session', ...answer },
    };
  });
  const writer = { writerId: 'writer', writerGeneration: 1 };
  expect(await broker.listStagedDeliveries(writer)).toEqual({
    entries: [],
    givenUp: ['lost'],
  });
  answer = { entries: [] };
  expect(await broker.listStagedDeliveries(writer)).toEqual({
    entries: [],
    givenUp: [],
  });
  answer = { entries: [], givenUp: [1] };
  await expect(broker.listStagedDeliveries(writer)).rejects.toThrow(
    'staged deliveries response is invalid',
  );
});

it.each(['local-process', 'ssh-process', 'external-workspace'])(
  'reads %s provider metadata through HTTP warm and recovery acquire without extending identity',
  async (provider) => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const broker = await fixture((path, body) => {
      requests.push({ path, body });
      return { body: runtimeResponse(provider) };
    });
    await broker.warm();
    expect(broker.provisionerKind).toBe(provider);
    expect(broker.acquired).toBe(false);
    expect(broker.runtime).toEqual({
      bindingId: 'binding',
      generation: '7',
      workspaceGeneration: '3',
    });
    await broker.acquire({ runtimeBindingId: 'binding', generation: '7' });
    expect(broker.provisionerKind).toBe(provider);
    expect(broker.acquired).toBe(true);
    expect(broker.runtime).toEqual({
      bindingId: 'binding',
      generation: '7',
      workspaceGeneration: '3',
    });
    expect(requests.map((request) => request.path)).toEqual([
      '/internal/runtime-broker/v1/runtimes:warm',
      '/internal/runtime-broker/v1/tool-sessions:acquire',
    ]);
    expect(requests[1].body).toMatchObject({
      recoveryBindingId: 'binding',
      recoveryGeneration: '7',
    });
  },
);

it.each(['warm', 'acquire'] as const)(
  'clears stale provider metadata when HTTP %s returns an older binding response',
  async (operation) => {
    let response = runtimeResponse('local-process');
    const broker = await fixture(() => ({ body: response }));
    await broker[operation]();
    expect(broker.provisionerKind).toBe('local-process');
    response = runtimeResponse();
    await broker[operation]();
    expect(broker.provisionerKind).toBeUndefined();
    expect(broker.runtime).toEqual({
      bindingId: 'binding',
      generation: '7',
      workspaceGeneration: '3',
    });
  },
);

it.each(
  (['warm', 'acquire'] as const).flatMap((operation) =>
    [null, '', 1, false, {}, []].map((provider) => ({ operation, provider })),
  ),
)(
  'rejects invalid provider metadata from HTTP $operation ($provider)',
  async ({ operation, provider }) => {
    const broker = await fixture(() => ({ body: runtimeResponse(provider) }));
    await expect(broker[operation]()).rejects.toThrow(
      'Runtime Broker provider is invalid.',
    );
    expect(broker.provisionerKind).toBeUndefined();
    expect(broker.acquired).toBe(false);
    expect(broker.runtime).not.toHaveProperty('provisionerKind');
  },
);

it.each([false, true])(
  'carries the original cleanup fence with drain=%s',
  async (drain) => {
    const requests: Array<Record<string, unknown>> = [];
    const broker = await fixture((_path, body) => {
      requests.push(body);
      return { body: { ...identity, released: true } };
    });
    await broker.release({
      bindingId: 'original-binding',
      generation: '7',
      ...(drain ? { drain: true } : {}),
    });
    expect(requests[0]).toMatchObject({
      runtimeSessionId: 'turn',
      cleanupBindingId: 'original-binding',
      cleanupGeneration: '7',
    });
    expect(requests[0]['drain']).toBe(drain ? true : undefined);
  },
);

it.each([false, true])(
  'carries the drain marker without a cleanup fence (drain=%s)',
  async (drain) => {
    const requests: Array<Record<string, unknown>> = [];
    const broker = await fixture((_path, body) => {
      requests.push(body);
      return { body: { ...identity, released: true } };
    });
    await broker.release(drain ? { drain: true } : undefined);
    expect(requests).toHaveLength(1);
    expect(requests[0]['drain']).toBe(drain ? true : undefined);
    expect('cleanupBindingId' in requests[0]).toBe(false);
  },
);

it.each(['tenantId', 'workspaceId', 'capabilityDigest'])(
  'rejects a mismatched %s at acquisition',
  async (field) => {
    const broker = await fixture(() => ({
      body: {
        ...identity,
        acquired: true,
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
          [field]: 'wrong',
        },
      },
    }));
    await expect(broker.acquire()).rejects.toThrow('scope');
  },
);

it('pins the resident capability and refuses a later profile change', async () => {
  let resident = true;
  const broker = await fixture(() => ({
    body: {
      ...identity,
      acquired: true,
      scope: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        isolationClass: 'workspace',
        capabilityDigest: resident
          ? RESIDENT_WORKSPACE_CAPABILITY_DIGEST
          : WORKSPACE_CAPABILITY_DIGEST,
      },
    },
  }));
  expect(() => broker.capabilityDigest).toThrow('before resolution');
  await broker.acquire();
  expect(broker.capabilityDigest).toBe(RESIDENT_WORKSPACE_CAPABILITY_DIGEST);
  resident = false;
  await expect(broker.acquire()).rejects.toThrow('scope');
});

it('refuses the resident capability with Session isolation', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      acquired: true,
      scope: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        isolationClass: 'session',
        capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
      },
    },
  }));
  await expect(broker.acquire()).rejects.toThrow('scope');
});

it.each([EXTERNAL_SHELL_CAPABILITY_DIGEST, PRIVATE_ROOT_CAPABILITY_DIGEST])(
  'admits %s with Session isolation and refuses Workspace isolation',
  async (capabilityDigest) => {
    let isolationClass: 'session' | 'workspace' = 'session';
    const broker = await fixture(() => ({
      body: {
        ...identity,
        acquired: true,
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          isolationClass,
          capabilityDigest,
        },
      },
    }));
    await broker.acquire();
    expect(broker.capabilityDigest).toBe(capabilityDigest);

    isolationClass = 'workspace';
    const workspaceIsolated = await fixture(() => ({
      body: {
        ...identity,
        acquired: true,
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          isolationClass,
          capabilityDigest,
        },
      },
    }));
    await expect(workspaceIsolated.acquire()).rejects.toThrow('scope');
  },
);

it('preserves payload identity separately from the explicitly selected v3 input digest', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const broker = await fixture((path, body) => {
    requests.push(body);
    return {
      body: {
        ...identity,
        ...(path.endsWith(':publisher')
          ? { installed: true, bindingGeneration: '7' }
          : {
              executionCallId: 'execution',
              status: { state: 'prepared' },
            }),
      },
    };
  });
  expect(
    await broker.registerPublisher({
      url: 'http://127.0.0.1:99/internal/hosted-shell-publisher/v1',
      token: 'x'.repeat(43),
    }),
  ).toBe('7');
  await broker.prepare(
    'runtime-call',
    `sha256:${'a'.repeat(64)}`,
    'b'.repeat(64),
  );
  expect(requests[1]).toMatchObject({
    requestDigest: `sha256:${'a'.repeat(64)}`,
    reference: {
      sessionId: 'turn',
      promptId: 'turn',
      callId: 'runtime-call',
      argsDigest: `sha256:${'a'.repeat(64)}`,
      runtimeProtocol: 3,
      inputDigest: 'b'.repeat(64),
    },
  });
});

it('reserves a Tool v3 original under the logical turn id and the mapped Runtime Session', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const broker = await fixture((_path, body) => {
    requests.push(body);
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        runtimeBindingId: 'binding',
        bindingGeneration: '7',
        status: { state: 'prepared' },
      },
    };
  });
  await broker.prepareV3(
    'runtime-call',
    `sha256:${'b'.repeat(64)}`,
    `sha256:${'a'.repeat(64)}`,
    'publication',
    'arun_x:input',
    new AbortController().signal,
  );
  expect(requests).toHaveLength(1);
  // The publication store compares the persisted execution's turn id
  // against the reserve reference's promptId (`Broker execution
  // identity conflicts` when they split), while the Runtime identity
  // stays the mapped one — one pair, two axes.
  expect(requests[0]).toMatchObject({
    idempotencyKey: 'turn:runtime-call',
    turnId: 'arun_x:input',
    toolCallId: 'runtime-call',
    requestDigest: `sha256:${'a'.repeat(64)}`,
    toolProtocol: 'v3',
    publicationId: 'publication',
    reference: {
      sessionId: 'turn',
      promptId: 'arun_x:input',
      callId: 'runtime-call',
      argsDigest: `sha256:${'b'.repeat(64)}`,
    },
  });
});

it.each([undefined, 'b'.repeat(64)])(
  'keeps the original Runtime owner separate from the prompt and input digest (%s)',
  async (inputDigest) => {
    const requests: Array<Record<string, unknown>> = [];
    const broker = await fixture((_path, body) => {
      requests.push(body);
      return {
        body: {
          ...identity,
          executionCallId: 'execution',
          status: { state: 'prepared' },
        },
      };
    });
    await broker.prepare('call', 'sha256:payload', inputDigest, 'next-prompt');
    expect(requests[0]).toMatchObject({
      runtimeSessionId: 'turn',
      turnId: 'next-prompt',
      idempotencyKey: 'turn:call',
      requestDigest: 'sha256:payload',
    });
    expect(requests[0]['reference']).toEqual({
      sessionId: 'turn',
      promptId: 'next-prompt',
      callId: 'call',
      argsDigest: 'sha256:payload',
      ...(inputDigest ? { runtimeProtocol: 3, inputDigest } : {}),
    });
  },
);

it('requires confirmation for the exact Shell receipt acknowledgement', async () => {
  const broker = await fixture((_path, body) => {
    expect(body['receipt']).toMatchObject({
      executionCallId: 'execution',
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    expect(body['receipt']).not.toHaveProperty('outcomeRef');
    return {
      body: { ...identity, executionCallId: 'other', acknowledged: true },
    };
  });
  await expect(
    broker.acknowledge('execution', {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
      outcomeRef: {
        resourceId: 'outcome',
        kind: 'managed-tool-outcome',
        schemaVersion: 1,
        byteLength: 0,
        digest: 'a'.repeat(64),
      },
    }),
  ).rejects.toThrow('acknowledge');
});

it('replays a Shell receipt acknowledgement whose reply was lost', async () => {
  const attempts: Array<Record<string, unknown>> = [];
  const broker = await fixture((_path, body) => {
    attempts.push(body);
    // The Broker applies the acknowledgement, but the reply never arrives.
    if (attempts.length === 1) return { drop: true };
    return {
      body: { ...identity, executionCallId: 'execution', acknowledged: true },
    };
  });
  await expect(
    broker.acknowledge('execution', {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
      outcomeRef: {
        resourceId: 'outcome',
        kind: 'managed-tool-outcome',
        schemaVersion: 1,
        byteLength: 0,
        digest: 'a'.repeat(64),
      },
    }),
  ).resolves.toBeUndefined();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual({
    ...attempts[0],
    requestId: expect.any(String),
  });
  expect((attempts[1] as Record<string, unknown>)['receipt']).toEqual(
    attempts[0]!['receipt'],
  );
});

it('does not replay a refused Shell receipt acknowledgement', async () => {
  const attempts: Array<Record<string, unknown>> = [];
  const broker = await fixture((_path, body) => {
    attempts.push(body);
    return {
      code: 409,
      body: { code: 'runtime_execution_conflict', message: 'conflict' },
    };
  });
  await expect(
    broker.acknowledge('execution', {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
      outcomeRef: {
        resourceId: 'outcome',
        kind: 'managed-tool-outcome',
        schemaVersion: 1,
        byteLength: 0,
        digest: 'a'.repeat(64),
      },
    }),
  ).rejects.toBeInstanceOf(HostedWorkspaceBrokerRejection);
  expect(attempts).toHaveLength(1);
});

it('accepts the Broker acknowledgement envelope for a remote v3 receipt', async () => {
  const broker = await fixture((_path, body) => {
    expect(body['receipt']).toEqual({
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        acknowledged: true,
        status: { state: 'settled' },
      },
    };
  });
  await expect(
    broker.acknowledgeV3('execution', {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    }),
  ).resolves.toBeUndefined();
});

it('waits for original terminal evidence after a cancellation request', async () => {
  let cancelled = false;
  let stopped = false;
  let starts = 0;
  const broker = await fixture((path) => {
    if (path.endsWith(':start')) starts++;
    if (path.endsWith(':cancel')) cancelled = true;
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: stopped
            ? 'settled'
            : cancelled
              ? 'cancel_requested'
              : 'executing',
          ...(stopped ? { result: { executionStatus: 'cancelled' } } : {}),
        },
      },
    };
  });
  const abort = new AbortController();
  let finished = false;
  const execution = broker
    .execute('execution', '{}', abort.signal)
    .then((value) => {
      finished = true;
      return value;
    });
  await vi.waitFor(() => expect(starts).toBe(1));
  abort.abort();
  await vi.waitFor(() => expect(cancelled).toBe(true));
  expect(finished).toBe(false);
  stopped = true;
  await expect(execution).resolves.toMatchObject({
    executionStatus: 'cancelled',
    responseParts: [],
  });
  expect(starts).toBe(1);
});

it('marks a dropped execution poll outside a Turn', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    return path.endsWith(':start')
      ? {
          body: {
            ...identity,
            executionCallId: 'execution',
            status: { state: 'executing' },
          },
        }
      : { drop: true };
  });
  await expect(
    broker.execute('execution', '{}', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedWorkspaceBrokerTransportError);
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution',
  ]);
});

it('retries a lost prepare reply with the original reservation', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/executions:prepare');
    requests.push(body);
    return requests.length === 1
      ? { drop: true }
      : {
          body: {
            ...identity,
            executionCallId: 'reserved',
            status: { state: 'prepared' },
          },
        };
  });
  await expect(broker.prepare('call', 'sha256:original')).resolves.toBe(
    'reserved',
  );
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual({
    ...requests[0],
    requestId: expect.any(String),
  });
  expect(requests[0]).toMatchObject({
    idempotencyKey: 'turn:call',
    toolCallId: 'call',
    requestDigest: 'sha256:original',
    reference: {
      sessionId: 'turn',
      promptId: 'turn',
      callId: 'call',
      argsDigest: 'sha256:original',
    },
  });
});

it.each([
  { code: 409, body: { code: 'runtime_idempotency_conflict' } },
  { code: 503, body: { code: 'runtime_unavailable' } },
  { body: { ...identity, harnessSessionId: 'wrong' } },
  { body: { ...identity, status: { state: 'prepared' } } },
])('does not retry a definite or invalid prepare reply: %j', async (reply) => {
  let requests = 0;
  const broker = await fixture(() => {
    requests++;
    return reply;
  });
  await expect(broker.prepare('call', 'digest')).rejects.toThrow();
  expect(requests).toBe(1);
});

it('never starts a pre-cancelled reservation', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: { state: 'settled', result: { executionStatus: 'cancelled' } },
      },
    };
  });
  await expect(
    broker.execute('execution', '{}', AbortSignal.abort()),
  ).resolves.toMatchObject({ executionStatus: 'cancelled' });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:cancel',
  ]);
});

it.each(['runtime_idempotency_conflict', 'runtime_execution_conflict'])(
  'preserves a definite %s start rejection without polling',
  async (code) => {
    const paths: string[] = [];
    const broker = await fixture((path) => {
      paths.push(path);
      return { code: 409, body: { code } };
    });
    await expect(
      broker.execute('execution', '{}', new AbortController().signal),
    ).rejects.toEqual(new HostedWorkspaceBrokerRejection(409, code));
    expect(paths).toEqual([
      '/internal/runtime-broker/v1/executions/execution:start',
    ]);
  },
);

it.each([
  { window: undefined, settles: false },
  { window: 360_000, settles: true },
])(
  'observes a late result according to the requested window ($window)',
  async ({ window, settles }) => {
    let now = 0;
    let polls = 0;
    const broker = await fixture((path) => {
      const isPoll = !path.endsWith(':start');
      if (isPoll) {
        polls++;
        now = 180_000;
      }
      return {
        body: {
          ...identity,
          executionCallId: 'execution',
          status:
            polls < 2
              ? { state: 'executing' }
              : {
                  state: 'settled',
                  result: { executionStatus: 'success', responseParts: [] },
                },
        },
      };
    });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const result = broker.execute(
        'execution',
        '{}',
        new AbortController().signal,
        window,
      );
      if (settles) {
        await expect(result).resolves.toMatchObject({
          executionStatus: 'success',
        });
        expect(polls).toBe(2);
      } else {
        await expect(result).rejects.toThrow('observation window');
        expect(polls).toBe(1);
      }
    } finally {
      clock.mockRestore();
    }
  },
);

it('preserves a definite payload-invalid start rejection without polling', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    return { code: 400, body: { code: 'runtime_payload_invalid' } };
  });
  await expect(
    broker.execute('execution', '{}', new AbortController().signal, 50),
  ).rejects.toMatchObject({ status: 400, code: 'runtime_payload_invalid' });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
  ]);
});

it('queries the original identity when start reports an unknown execution', async () => {
  const paths: string[] = [];
  const broker = await fixture((path, fields) => {
    paths.push(path);
    expect(fields).not.toHaveProperty('reconcile');
    return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
  });
  await expect(
    broker.execute('execution', '{}', new AbortController().signal),
  ).rejects.toThrow('409');
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution',
  ]);
});

it('reconciles an unknown recovery read once and reports the settled result', async () => {
  const paths: string[] = [];
  const queries: Array<Record<string, unknown>> = [];
  const broker = await fixture((path, fields) => {
    paths.push(path);
    if (path.endsWith(':start'))
      return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
    if (fields['reconcile'] !== 'true') {
      queries.push(fields);
      return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
    }
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'success', responseParts: [] },
        },
      },
    };
  });
  await expect(
    broker.execute(
      'execution',
      '{}',
      new AbortController().signal,
      undefined,
      false,
      true,
    ),
  ).resolves.toMatchObject({ executionStatus: 'success' });
  expect(queries).toHaveLength(1);
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution',
    '/internal/runtime-broker/v1/executions/execution',
  ]);
});

it.each([{ state: 'executing' }, { state: 'unknown' }])(
  'parks a recovery read reconciliation cannot settle (%o)',
  async (observation) => {
    const broker = await fixture((path, fields) => {
      if (path.endsWith(':start'))
        return {
          code: 409,
          body: { code: 'runtime_broker_execution_unknown' },
        };
      if (fields['reconcile'] !== 'true')
        return {
          code: 409,
          body: { code: 'runtime_broker_execution_unknown' },
        };
      return {
        body: {
          ...identity,
          executionCallId: 'execution',
          status: observation,
        },
      };
    });
    await expect(
      broker.execute(
        'execution',
        '{}',
        new AbortController().signal,
        undefined,
        false,
        true,
      ),
    ).rejects.toThrow(HostedWorkspaceBrokerExecutionUnresolved);
  },
);

it('keeps the terminal fence when reconciliation reports the record abandoned', async () => {
  const broker = await fixture((path, fields) => {
    if (path.endsWith(':start') || fields['reconcile'] !== 'true')
      return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
    return {
      code: 409,
      body: {
        code: 'runtime_broker_execution_unknown',
        details: { terminal: true },
      },
    };
  });
  await expect(
    broker.execute(
      'execution',
      '{}',
      new AbortController().signal,
      undefined,
      false,
      true,
    ),
  ).rejects.toMatchObject({
    status: 409,
    code: 'runtime_broker_execution_unknown',
    details: { terminal: true },
  });
});

it('reads the owner of an execution, or none when the Broker cannot name it', async () => {
  const body = {
    protocolVersion: 1,
    harnessSessionId: 'session',
    executionCallId: 'execution',
    runtimeSessionId: 'hooks-activation-1',
  };
  let answer: { code?: number; body: unknown } = { body };
  const broker = await fixture((path, fields) => {
    expect(path).toMatch(/\/harness-sessions\/session\/executions\/execution$/);
    expect(fields).toMatchObject({ harnessSessionId: 'session' });
    return answer;
  });
  const owner = () => broker.executionOwner('execution');
  await expect(owner()).resolves.toBe('hooks-activation-1');
  for (const code of [
    'runtime_execution_not_found',
    // A Broker from before this route.
    'runtime_broker_route_not_found',
  ]) {
    answer = { code: 404, body: { code, message: code } };
    await expect(owner()).resolves.toBeUndefined();
  }
  answer = { code: 503, body: { code: 'unavailable', message: 'later' } };
  await expect(owner()).rejects.toThrow();
  for (const wrong of [
    { executionCallId: 'other' },
    { runtimeSessionId: undefined },
    { runtimeSessionId: 'not/a/path' },
  ]) {
    answer = { body: { ...body, ...wrong } };
    await expect(owner()).rejects.toThrow('owner is invalid');
  }
});

it('asks for reconciliation only on a recovery status read', async () => {
  const queries: Array<Record<string, unknown>> = [];
  const broker = await fixture((_path, fields) => {
    queries.push(fields);
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: { state: 'executing' },
      },
    };
  });
  await broker.status('execution');
  await broker.status('execution', { reconcile: true });
  expect(queries).toHaveLength(2);
  expect(queries[0]?.['reconcile']).toBeUndefined();
  expect(queries[1]?.['reconcile']).toBe('true');
});

it('observes a late original result after unknown cancellation without starting again', async () => {
  const paths: string[] = [];
  const queries: Array<Record<string, unknown>> = [];
  let observations = 0;
  const broker = await fixture((path, fields) => {
    paths.push(path);
    if (!path.endsWith(':cancel')) queries.push(fields);
    if (path.endsWith(':cancel') || observations++ === 0)
      return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'success', responseParts: [] },
        },
      },
    };
  });
  const abort = new AbortController();
  abort.abort();
  await expect(
    broker.execute('execution', '{}', abort.signal, 5000, true),
  ).resolves.toMatchObject({ executionStatus: 'success' });
  expect(paths.filter((path) => path.endsWith(':cancel'))).toHaveLength(1);
  expect(paths.filter((path) => path.endsWith(':start'))).toHaveLength(0);
  expect(paths.filter((path) => path.endsWith('/execution'))).toHaveLength(2);
  for (const query of queries)
    expect(query).toMatchObject({
      reconcile: 'true',
      harnessSessionId: 'session',
      runtimeSessionId: 'turn',
    });
});

it('queries the original identity after an uncertain start failure', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    if (path.endsWith(':start'))
      return { code: 503, body: { code: 'runtime_execution_failed' } };
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'success', responseParts: [] },
        },
      },
    };
  });
  await expect(
    broker.execute('execution', '{}', new AbortController().signal),
  ).resolves.toMatchObject({ executionStatus: 'success' });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution',
  ]);
});

it('restarts the same Tool v3 reservation after an uncertain start leaves it prepared', async () => {
  let starts = 0;
  const broker = await fixture((path, body) => {
    if (path.endsWith(':start')) {
      starts++;
      expect(body['payloadJson']).toBe(
        '{"toolName":"run_shell_command","input":{}}',
      );
      if (starts === 1)
        return { code: 503, body: { code: 'runtime_execution_failed' } };
    }
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status:
          starts < 2
            ? { state: 'prepared' }
            : {
                state: 'settled',
                result: { executionStatus: 'success', responseParts: [] },
              },
      },
    };
  });
  await expect(
    broker.executeV3(
      'execution',
      '{"toolName":"run_shell_command","input":{}}',
      'publication',
      'token',
      new AbortController().signal,
    ),
  ).resolves.toMatchObject({ executionStatus: 'success' });
  expect(starts).toBe(2);
});

it('preserves an explicit unsupported Tool v3 start rejection', async () => {
  let statusReads = 0;
  const broker = await fixture((path) => {
    if (path.endsWith(':start'))
      return { code: 501, body: { code: 'runtime_tool_v3_unsupported' } };
    statusReads++;
    return { body: { ...identity, status: { state: 'prepared' } } };
  });
  await expect(
    broker.executeV3(
      'execution',
      '{"toolName":"run_shell_command","input":{}}',
      'publication',
      'token',
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    status: 501,
    code: 'runtime_tool_v3_unsupported',
  });
  expect(statusReads).toBe(0);
});

it('preserves a definite acquisition refusal from the HTTP response', async () => {
  const broker = await fixture(() => ({
    code: 409,
    body: { code: 'workspace_busy' },
  }));
  await expect(broker.acquire()).rejects.toEqual(
    new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
  );
});

it('hands the mount back only under the claim its acquire recorded before the reply (#13800)', async () => {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let mountReleased: unknown = true;
  const broker = await fixture((path, body) => {
    requests.push({ path, body });
    if (path.endsWith('/tool-sessions:acquire')) return { drop: true };
    return { body: { ...identity, mountReleased } };
  });
  expect(broker.mountClaim()).toBeUndefined();
  // A reply lost after the grant still names the claim the request carried.
  await expect(broker.acquire()).rejects.toThrow();
  const claim = broker.mountClaim();
  expect(requests[0].body['mountClaimId']).toBe(claim);
  await broker.releaseMount(claim!);
  expect(requests[1]).toMatchObject({
    path: '/internal/runtime-broker/v1/tool-sessions/turn:release-mount',
    body: { ...identity, mountClaimId: claim },
  });
  // An answer that does not confirm the release never passes for one.
  mountReleased = undefined;
  await expect(broker.releaseMount(claim!)).rejects.toThrow('unconfirmed');
});

it('requires an affirmative drain response for the claimed Runtime', async () => {
  let confirmed = false;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/tool-sessions/turn:drain');
    expect(body).toMatchObject({ ...identity, mountClaimId: 'claim' });
    return { body: { ...identity, drained: confirmed } };
  });
  await expect(broker.drain('claim')).rejects.toThrow('unconfirmed');
  confirmed = true;
  await expect(broker.drain('claim')).resolves.toBeUndefined();
});

it('retries a cancellation whose transport reply was lost without restarting', async () => {
  const paths: string[] = [];
  let cancellations = 0;
  const broker = await fixture((path) => {
    paths.push(path);
    if (path.endsWith(':cancel') && ++cancellations === 1)
      return { drop: true };
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'cancelled' },
        },
      },
    };
  });
  const abort = new AbortController();
  abort.abort();
  await expect(
    broker.execute('execution', '{}', abort.signal, 3000, true),
  ).resolves.toMatchObject({ executionStatus: 'cancelled' });
  expect(paths.filter((entry) => entry.endsWith(':cancel'))).toHaveLength(2);
  expect(paths.some((entry) => entry.endsWith(':start'))).toBe(false);
});

it('observes an execution across a lost reply without starting it', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    if (paths.length === 1) return { drop: true };
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status:
          paths.length === 2
            ? { state: 'executing' }
            : { state: 'settled', result: { executionStatus: 'error' } },
      },
    };
  });
  await expect(
    broker.observe('execution', new AbortController().signal, 3000, true),
  ).resolves.toMatchObject({ executionStatus: 'error' });
  expect(paths).toHaveLength(3);
  expect(paths.some((entry) => entry.endsWith(':start'))).toBe(false);
});

it('stops observation immediately when the original execution is terminally unknown', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    return {
      code: 409,
      body: {
        code: 'runtime_broker_execution_unknown',
        details: { terminal: true, reason: 'runtime_lost' },
      },
    };
  });
  const abort = new AbortController();
  abort.abort();
  await expect(
    broker.execute('execution', '{}', abort.signal, 500, true),
  ).rejects.toMatchObject({
    code: 'runtime_broker_execution_unknown',
    details: { terminal: true, reason: 'runtime_lost' },
  });
  expect(paths).toHaveLength(1);
});

it('forwards hook recovery to the original owner and rejects a changed receipt identity', async () => {
  let changed = false;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/tool-sessions/turn/control');
    expect(body['operation']).toMatchObject({
      kind: 'hook-status',
      targetOperationId: 'original-hook',
    });
    return {
      body: {
        ...identity,
        result: {
          operationId: changed ? 'different-hook' : 'original-hook',
          state: 'outcome_unknown',
        },
      },
    };
  });
  const control = {
    kind: 'hook-status' as const,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'session',
    },
    operationId: 'lookup',
    targetOperationId: 'original-hook',
  };
  expect(await broker.hookControl(control)).toEqual({
    operationId: 'original-hook',
    state: 'outcome_unknown',
  });
  changed = true;
  await expect(broker.hookControl(control)).rejects.toThrow(
    'Hook response identity',
  );
});

it('forwards a Monitor stop on the control route and admits only a watch answer (#13896)', async () => {
  const control = {
    kind: 'monitor-stop' as const,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'session',
    },
    operationId: 'execution',
    targetOperationId: 'runtime-call',
  };
  const exited = {
    operationId: 'runtime-call',
    state: 'exited',
    unitName: 'qwen-mon-runtime-call',
    evidence: { exitCode: null, exitSignal: 'SIGTERM' },
  };
  let answer: Record<string, unknown> = exited;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/tool-sessions/turn/control');
    expect(body['operation']).toEqual(control);
    return { body: { ...identity, result: answer } };
  });
  expect(await broker.monitorControl(control)).toEqual(exited);
  // An unproven answer is still a watch answer: the handle, not the
  // wrapper, maps it to an unproven stop.
  for (const accepted of [
    {
      operationId: 'runtime-call',
      state: 'running',
      unitName: 'qwen-mon-runtime-call',
    },
    { operationId: 'runtime-call', state: 'unknown' },
  ]) {
    answer = accepted;
    expect(await broker.monitorControl(control)).toEqual(accepted);
  }
  for (const invalid of [
    { ...exited, operationId: 'another-call' },
    // A Hook/MCP settlement state is not a watch answer.
    { operationId: 'runtime-call', state: 'settled' },
    // `exited` is the proof, so it never arrives without its evidence.
    { operationId: 'runtime-call', state: 'exited' },
  ]) {
    answer = invalid;
    await expect(broker.monitorControl(control)).rejects.toThrow(
      'Runtime Monitor response is invalid.',
    );
  }
});

it('surfaces the refusal of a Monitor control that names another Session (#13896)', async () => {
  const broker = await fixture(() => ({
    code: 400,
    body: {
      code: 'runtime_control_operation_invalid',
      error: 'Monitor operation does not belong to the acquired Session.',
    },
  }));
  await expect(
    broker.monitorControl({
      kind: 'monitor-stop',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: 'another-session',
      },
      operationId: 'execution',
      targetOperationId: 'runtime-call',
    }),
  ).rejects.toMatchObject({
    status: 400,
    code: 'runtime_control_operation_invalid',
  });
});

it('preserves a worker history refusal reason', async () => {
  const broker = await fixture(() => ({
    code: 409,
    body: {
      code: 'managed_runtime_provider_operation_failed',
      error: 'ordinary files only',
    },
  }));
  await expect(
    broker.fileHistory({
      kind: 'raw-file-history',
      action: 'prepare',
      promptId: 'prompt',
      paths: ['dir'],
    }),
  ).rejects.toMatchObject({
    status: 409,
    code: 'managed_runtime_provider_operation_failed',
    reason: 'ordinary files only',
  });
});

it('resolves a durable execution status for recovery reports', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'execution',
      status: {
        state: 'settled',
        result: { executionStatus: 'success', responseParts: [] },
      },
    },
  }));
  await expect(broker.status('execution')).resolves.toEqual({
    state: 'settled',
    executionStatus: 'success',
  });
});

it('distinguishes unknown outcomes from definitive not-found records', async () => {
  const missing = await fixture(() => ({
    code: 404,
    body: { code: 'runtime_execution_not_found' },
  }));
  await expect(missing.status('execution')).resolves.toBeUndefined();

  // A terminally abandoned record carries the terminal marker and reaches
  // the caller as its own state — never folded into the not-found sentinel
  // the stop path reads as "already stopped".
  const abandoned = await fixture(() => ({
    code: 409,
    body: {
      code: 'runtime_broker_execution_unknown',
      details: { terminal: true },
    },
  }));
  await expect(abandoned.status('execution')).resolves.toEqual({
    state: 'abandoned',
  });

  // A still-reconcilable UNKNOWN carries no marker, so it reaches the caller
  // as a state instead of reading as stopped.
  const unknown = await fixture(() => ({
    code: 409,
    body: { code: 'runtime_broker_execution_unknown' },
  }));
  await expect(unknown.status('execution')).resolves.toEqual({
    state: 'unknown',
  });

  const failing = await fixture(() => ({
    code: 500,
    body: { code: 'runtime_broker_internal_error' },
  }));
  await expect(failing.status('execution')).rejects.toEqual(
    new HostedWorkspaceBrokerRejection(500, 'runtime_broker_internal_error'),
  );

  const busy = await fixture(() => ({
    code: 409,
    body: { code: 'workspace_busy' },
  }));
  await expect(busy.status('execution')).rejects.toEqual(
    new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
  );
});

it('refuses a runtime state it cannot name', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'execution',
      status: { state: 'mystery' },
    },
  }));
  await expect(broker.status('execution')).rejects.toThrow(
    'Runtime execution outcome is unknown.',
  );
});

it('refuses a status answer for a different execution', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'other',
      status: { state: 'settled' },
    },
  }));
  await expect(broker.status('execution')).rejects.toThrow(
    'Runtime execution identity changed.',
  );
});

it('lists the held Runtime Sessions the read-only route answers (#13930 R1-2)', async () => {
  let seenBody: Record<string, unknown> | undefined;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/tool-sessions:active-holds');
    seenBody = body;
    return {
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        // The Harness-scoped answer carries no Runtime Session identity.
        heldRuntimeSessionIds: ['turn-a', `wake-${'b'.repeat(64)}`],
      },
    };
  });
  await expect(broker.activeHoldRuntimeSessionIds()).resolves.toEqual([
    'turn-a',
    `wake-${'b'.repeat(64)}`,
  ]);
  expect(seenBody?.['harnessSessionId']).toBe('session');

  const empty = await fixture(() => ({
    body: {
      protocolVersion: 1,
      harnessSessionId: 'session',
      heldRuntimeSessionIds: [],
    },
  }));
  await expect(empty.activeHoldRuntimeSessionIds()).resolves.toEqual([]);
});

it.each([
  { heldRuntimeSessionIds: 'not-an-array' },
  { heldRuntimeSessionIds: [7] },
  { heldRuntimeSessionIds: ['.'] },
  { heldRuntimeSessionIds: ['..'] },
  { heldRuntimeSessionIds: ['a/b'] },
  { heldRuntimeSessionIds: [''] },
])('refuses the malformed active-holds answer %j', async (answer) => {
  const broker = await fixture(() => ({
    body: { protocolVersion: 1, harnessSessionId: 'session', ...answer },
  }));
  await expect(broker.activeHoldRuntimeSessionIds()).rejects.toThrow(
    'Runtime Broker active-holds answer is invalid.',
  );
});

it('accepts exactly the id shape the close drain maps idempotently (#13930 R1-4)', async () => {
  // The validator and hostedRuntimeSessionId's pass-through are one
  // invariant kept in two places: a drift between them makes a legitimate
  // Broker answer fail validation, and the load then restores nothing.
  const accepted = [
    'turn',
    `wake-${'b'.repeat(64)}`,
    'a.b-c_d',
    'x'.repeat(512),
  ];
  const broker = await fixture(() => ({
    body: {
      protocolVersion: 1,
      harnessSessionId: 'session',
      heldRuntimeSessionIds: accepted,
    },
  }));
  await expect(broker.activeHoldRuntimeSessionIds()).resolves.toEqual(accepted);
  for (const id of accepted) expect(hostedRuntimeSessionId(id)).toBe(id);

  for (const rejected of [
    '.',
    '..',
    'a..b',
    'a/b',
    'a b',
    '',
    'x'.repeat(513),
  ]) {
    expect(hostedRuntimeSessionId(rejected)).not.toBe(rejected);
    const refusing = await fixture(() => ({
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        heldRuntimeSessionIds: [rejected],
      },
    }));
    await expect(refusing.activeHoldRuntimeSessionIds()).rejects.toThrow(
      'Runtime Broker active-holds answer is invalid.',
    );
  }
});
it('owns the :process ledger key behind a plain execution id', async () => {
  const paths: string[] = [];
  const found = await fixture((path) => {
    paths.push(path);
    return {
      body: {
        ...identity,
        executionCallId: 'call-1:process',
        status: { state: 'executing' },
      },
    };
  });
  await expect(found.backgroundProcessStatus('call-1')).resolves.toEqual({
    state: 'executing',
  });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/call-1%3Aprocess',
  ]);

  const missing = await fixture(() => ({
    code: 404,
    body: { code: 'runtime_execution_not_found' },
  }));
  await expect(
    missing.backgroundProcessStatus('call-1'),
  ).resolves.toBeUndefined();

  const unsuffixed = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'call-1',
      status: { state: 'executing' },
    },
  }));
  await expect(unsuffixed.backgroundProcessStatus('call-1')).rejects.toThrow(
    'Runtime execution identity changed.',
  );
});

it('reserves a replayable execution afresh, or reads the terminal one back', async () => {
  const requests: Array<Record<string, unknown>> = [];
  let settled = false;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/executions:prepare');
    requests.push(body);
    return {
      body: {
        ...identity,
        executionCallId: 'gate-execution',
        status: settled
          ? {
              state: 'settled',
              result: {
                executionStatus: 'success',
                responseParts: [{ text: '{"kind":"quiet","durationMs":3}' }],
              },
            }
          : { state: 'prepared' },
      },
    };
  });
  await expect(
    broker.prepareReplayable('run:gate', 'sha256:digest'),
  ).resolves.toEqual({ executionCallId: 'gate-execution' });
  // Every part of the reservation is derived, so a retry sends the same.
  expect(requests[0]).toMatchObject({
    idempotencyKey: 'turn:run:gate',
    turnId: 'turn',
    toolCallId: 'run:gate',
    requestDigest: 'sha256:digest',
    reference: {
      sessionId: 'turn',
      promptId: 'turn',
      callId: 'run:gate',
      argsDigest: 'sha256:digest',
    },
  });
  settled = true;
  await expect(
    broker.prepareReplayable('run:gate', 'sha256:digest'),
  ).resolves.toEqual({
    executionCallId: 'gate-execution',
    settled: {
      executionStatus: 'success',
      responseParts: [{ text: '{"kind":"quiet","durationMs":3}' }],
    },
  });
});

it('refuses a replayable reservation the Broker answers mid-flight', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'gate-execution',
      status: { state: 'executing' },
    },
  }));
  await expect(
    broker.prepareReplayable('run:gate', 'sha256:digest'),
  ).rejects.toThrow(/neither fresh nor settled/);
});

it('drops Worker facts when the binding changes or warm returns no runtime', async () => {
  const facts = { platform: 'linux', arch: 'arm64', osVersion: 'Linux 6.8' };
  let generation = '1';
  const broker = await fixture(() => {
    const response = runtimeResponse('external-workspace');
    return {
      body: {
        ...response,
        runtime: generation ? { ...response.runtime, generation } : undefined,
        workerEnvironment: { ...facts, hostname: 'private' },
      },
    };
  });
  await broker.warm();
  expect(broker.workerEnvironment).toEqual(facts);
  generation = '2';
  await broker.acquire();
  expect(broker.workerEnvironment).toBeUndefined();
  await broker.warm();
  expect(broker.workerEnvironment).toEqual(facts);
  generation = '';
  await broker.warm();
  expect(broker.workerEnvironment).toBeUndefined();
});

it('records only the latest warm selection and lets a child dispatch pin outrank it', async () => {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let generation = '7';
  let withRuntime = true;
  const broker = await fixture((path, body) => {
    requests.push({ path, body });
    const response = runtimeResponse('external-workspace');
    const runtime = { ...response.runtime, generation };
    return {
      body: {
        ...response,
        ...(withRuntime ? { runtime } : { runtime: undefined }),
        childPromptId: body['childPromptId'],
        bindingId: 'binding',
        generation,
        scope: { ...response.scope, isolationClass: 'workspace' },
      },
    };
  });
  await broker.warm();
  expect(broker.warmedRuntime).toEqual({
    initialBindingId: 'binding',
    initialGeneration: '7',
  });
  await broker.acquire(broker.warmedRuntime);
  expect(requests.at(-1)?.body).toMatchObject({
    expectedBindingId: 'binding',
    expectedGeneration: '7',
  });
  expect(requests.at(-1)?.body).not.toHaveProperty('recoveryBindingId');

  withRuntime = false;
  await broker.warm();
  expect(broker.runtime?.generation).toBe('7');
  expect(broker.warmedRuntime).toBeUndefined();

  withRuntime = true;
  await broker.warm();
  await broker.recordChildDispatch('turn');
  generation = '8';
  await broker.warm();
  expect(broker.warmedRuntime?.initialGeneration).toBe('8');
  await broker.acquire(broker.warmedRuntime);
  expect(requests.at(-1)?.body).toMatchObject({ expectedGeneration: '7' });
  await broker.acquire({ runtimeBindingId: 'binding', generation: '8' });
  expect(requests.at(-1)?.body).toMatchObject({ recoveryGeneration: '8' });
  expect(requests.at(-1)?.body).not.toHaveProperty('expectedBindingId');
});
