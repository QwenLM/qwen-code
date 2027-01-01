/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import {
  BROKER_CLAIM_WAIT_MS,
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';

const key = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: 'session',
};
const identity = {
  protocolVersion: 1,
  harnessSessionId: 'session',
  runtimeSessionId: 'turn',
};

let server: Server | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  server?.closeAllConnections();
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function fixture(
  handler: (
    path: string,
    body: Record<string, unknown>,
  ) => { code?: number; body: Record<string, unknown> },
) {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = chunks.length
      ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >)
      : Object.fromEntries(url.searchParams.entries());
    const reply = handler(url.pathname, body);
    const payload = Buffer.from(JSON.stringify(reply.body));
    res.writeHead(reply.code ?? 200, {
      'Content-Type': 'application/json',
      'Content-Length': payload.length,
    });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return new HostedWorkspaceBroker(
    {
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'broker-token',
      lifecycleAuthority: () => ({
        operationId: 'op-1',
        claimGeneration: 1,
      }),
    },
    key,
    'turn',
  );
}

it('retries retryable 503 tenant_guard_contended on Tool v3 start until the guard clears', async () => {
  let starts = 0;
  let statusReads = 0;
  const broker = await fixture((path) => {
    if (path.endsWith(':start')) {
      starts++;
      if (starts <= 2) {
        return {
          code: 503,
          body: {
            error: 'Tenant guard is contended; retry.',
            code: 'tenant_guard_contended',
            retryable: true,
          },
        };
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
    }
    statusReads++;
    return { body: { ...identity, executionCallId: 'execution' } };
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
  expect(starts).toBe(3);
  expect(statusReads).toBe(0);
});

it('does not retry 503 tenant_guard_contended when retryable is false', async () => {
  let calls = 0;
  const broker = await fixture(() => {
    calls++;
    return {
      code: 503,
      body: {
        error: 'Tenant guard is contended; retry.',
        code: 'tenant_guard_contended',
        retryable: false,
      },
    };
  });

  await expect(broker.authorizeLifecycle()).rejects.toMatchObject({
    status: 503,
    code: 'tenant_guard_contended',
  });
  expect(calls).toBe(1);
});

it.each([
  { status: 500, code: 'tenant_guard_contended' },
  { status: 503, code: 'runtime_broker_overloaded' },
])(
  'does not retry a retryable $status $code outside the contention envelope',
  async ({ status, code }) => {
    let calls = 0;
    const broker = await fixture(() => {
      calls++;
      return {
        code: status,
        body: { error: 'Refused.', code, retryable: true },
      };
    });

    await expect(broker.authorizeLifecycle()).rejects.toMatchObject({
      status,
      code,
    });
    expect(calls).toBe(1);
  },
);

it('bounds tenant_guard_contended retries to the claim wait and preserves the refusal in executeV3', async () => {
  vi.useFakeTimers({ now: 1_790_000_000_000 });
  const timeoutArgs: number[] = [];
  const realAbortSignalTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    timeoutArgs.push(ms);
    return realAbortSignalTimeout(ms);
  });
  let starts = 0;
  let statusReads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith(':start')) {
        starts++;
        return Response.json(
          {
            error: 'Tenant guard is contended; retry.',
            code: 'tenant_guard_contended',
            retryable: true,
          },
          { status: 503 },
        );
      }
      statusReads++;
      return Response.json({
        ...identity,
        executionCallId: 'execution',
        status: { state: 'prepared' },
      });
    }),
  );

  const broker = new HostedWorkspaceBroker(
    { baseUrl: 'http://127.0.0.1:8080', token: 'broker-token' },
    key,
    'turn',
  );
  const execution = broker.executeV3(
    'execution',
    '{"toolName":"run_shell_command","input":{}}',
    'publication',
    'token',
    new AbortController().signal,
  );
  const settled = execution.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(BROKER_CLAIM_WAIT_MS + 1_000);
  const error = await settled;

  expect(error).toBeInstanceOf(HostedWorkspaceBrokerRejection);
  expect(error).toMatchObject({
    status: 503,
    code: 'tenant_guard_contended',
  });
  expect(starts).toBeGreaterThan(120);
  expect(starts).toBeLessThanOrEqual(BROKER_CLAIM_WAIT_MS / 250);
  expect(statusReads).toBe(0);
  // One attempt never gets more than a request's own 30 s.
  expect(timeoutArgs[0]).toBe(30_000);
  expect(timeoutArgs.at(-1)).toBeLessThan(6_000);
});

it('bounds tenant_guard_contended retries to one request budget and preserves the refusal in execute', async () => {
  vi.useFakeTimers({ now: 1_790_000_000_000 });
  let starts = 0;
  let statusReads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith(':start')) {
        starts++;
        return Response.json(
          {
            error: 'Tenant guard is contended; retry.',
            code: 'tenant_guard_contended',
            retryable: true,
          },
          { status: 503 },
        );
      }
      statusReads++;
      return Response.json(
        { error: 'Execution not found.', code: 'runtime_execution_not_found' },
        { status: 404 },
      );
    }),
  );

  const broker = new HostedWorkspaceBroker(
    { baseUrl: 'http://127.0.0.1:8080', token: 'broker-token' },
    key,
    'turn',
  );
  const settled = broker
    .execute(
      'execution',
      '{"toolName":"run_shell_command","input":{}}',
      new AbortController().signal,
    )
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(31_000);
  const error = await settled;

  expect(error).toBeInstanceOf(HostedWorkspaceBrokerRejection);
  expect(error).toMatchObject({
    status: 503,
    code: 'tenant_guard_contended',
  });
  expect(starts).toBeGreaterThan(3);
  expect(starts).toBeLessThanOrEqual(120);
  expect(statusReads).toBe(0);
});

it('throws the refusal when a late retry wake-up lands past the request budget', async () => {
  const start = 1_790_000_000_000;
  vi.useFakeTimers({ now: start });
  const deadline = start + BROKER_CLAIM_WAIT_MS;
  let starts = 0;
  let statusReads = 0;
  let lateWakeUps = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith(':start')) starts++;
      else statusReads++;
      return Response.json(
        {
          error: 'Tenant guard is contended; retry.',
          code: 'tenant_guard_contended',
          retryable: true,
        },
        { status: 503 },
      );
    }),
  );
  // A real timer can fire after its deadline. Model that by moving the clock
  // past the budget exactly as the contention wait resolves.
  const fakeSetTimeout = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', (fn: () => void, ms?: number) =>
    fakeSetTimeout(() => {
      if (ms === 250) {
        lateWakeUps++;
        vi.setSystemTime(deadline + 1);
      }
      fn();
    }, ms),
  );

  const broker = new HostedWorkspaceBroker(
    { baseUrl: 'http://127.0.0.1:8080', token: 'broker-token' },
    key,
    'turn',
  );
  const settled = broker
    .executeV3(
      'execution',
      '{"toolName":"run_shell_command","input":{}}',
      'publication',
      'token',
      new AbortController().signal,
    )
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(1_000);
  const error = await settled;

  expect(lateWakeUps).toBe(1);
  expect(error).toBeInstanceOf(HostedWorkspaceBrokerRejection);
  expect(error).toMatchObject({
    status: 503,
    code: 'tenant_guard_contended',
  });
  expect(starts).toBe(1);
  expect(statusReads).toBe(0);
});

it('preserves the refusal when the remaining budget cannot cover one contention attempt', async () => {
  vi.useFakeTimers({ now: 1_790_000_000_000 });
  let starts = 0;
  let statusReads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith(':start')) {
        starts++;
        if (starts === 1) {
          // The tenant guard answers with only ~300ms of the request budget
          // left -- less than the guard's own bounded acquire window, so a
          // second request could only be a timeout, not a settled answer.
          vi.advanceTimersByTime(BROKER_CLAIM_WAIT_MS - 300);
          return Response.json(
            {
              error: 'Tenant guard is contended; retry.',
              code: 'tenant_guard_contended',
              retryable: true,
            },
            { status: 503 },
          );
        }
        // A request admitted here would abort on its remaining budget before
        // the broker could answer it.
        vi.advanceTimersByTime(1_000);
        throw new DOMException(
          'The operation was aborted due to timeout',
          'TimeoutError',
        );
      }
      statusReads++;
      return Response.json({
        ...identity,
        executionCallId: 'execution',
        status: { state: 'prepared' },
      });
    }),
  );

  const broker = new HostedWorkspaceBroker(
    { baseUrl: 'http://127.0.0.1:8080', token: 'broker-token' },
    key,
    'turn',
  );
  const settled = broker
    .executeV3(
      'execution',
      '{"toolName":"run_shell_command","input":{}}',
      'publication',
      'token',
      new AbortController().signal,
    )
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(1_000);
  const error = await settled;

  // The refusal is a settled answer, so it must survive: re-requesting turns
  // it into an unrelated timeout and an uncertain start.
  expect(error).toBeInstanceOf(HostedWorkspaceBrokerRejection);
  expect(error).toMatchObject({
    status: 503,
    code: 'tenant_guard_contended',
  });
  expect(starts).toBe(1);
  expect(statusReads).toBe(0);
});

it('reports a timed-out retry as a timeout rather than the earlier refusal', async () => {
  vi.useFakeTimers({ now: 1_790_000_000_000 });
  let calls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async () => {
      calls++;
      if (calls === 1) {
        return Response.json(
          {
            error: 'Tenant guard is contended; retry.',
            code: 'tenant_guard_contended',
            retryable: true,
          },
          { status: 503 },
        );
      }
      vi.advanceTimersByTime(30_000);
      throw new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      );
    }),
  );

  const broker = new HostedWorkspaceBroker(
    {
      baseUrl: 'http://127.0.0.1:8080',
      token: 'broker-token',
      lifecycleAuthority: () => ({ operationId: 'op-1', claimGeneration: 1 }),
    },
    key,
    'turn',
  );
  const request = broker.authorizeLifecycle();
  const settled = request.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(1_000);
  const error = await settled;

  // The retried request may have been accepted, so the earlier refusal
  // must not stand in for its outcome.
  expect(error).toBeInstanceOf(DOMException);
  expect((error as DOMException).name).toBe('TimeoutError');
  expect(calls).toBe(2);
});

it('reconciles a start whose retry timed out instead of reporting the earlier refusal', async () => {
  vi.useFakeTimers({ now: 1_790_000_000_000 });
  let starts = 0;
  let statusReads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith(':start')) {
        starts++;
        if (starts === 1) {
          return Response.json(
            {
              error: 'Tenant guard is contended; retry.',
              code: 'tenant_guard_contended',
              retryable: true,
            },
            { status: 503 },
          );
        }
        // The retry reached the Broker, which accepted it; only its reply
        // was lost to the shared budget, so the start is uncertain.
        vi.advanceTimersByTime(30_000);
        throw new DOMException(
          'The operation was aborted due to timeout',
          'TimeoutError',
        );
      }
      statusReads++;
      return Response.json({
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'success', responseParts: [] },
        },
      });
    }),
  );

  const broker = new HostedWorkspaceBroker(
    { baseUrl: 'http://127.0.0.1:8080', token: 'broker-token' },
    key,
    'turn',
  );
  const execution = broker.executeV3(
    'execution',
    '{"toolName":"run_shell_command","input":{}}',
    'publication',
    'token',
    new AbortController().signal,
  );
  const settled = execution.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  const outcome = await settled;

  expect(outcome).toMatchObject({ value: { executionStatus: 'success' } });
  expect(starts).toBe(2);
  expect(statusReads).toBe(1);
});

it('cancels the prepared reservation instead of retrying tenant_guard_contended when aborted in executeV3', async () => {
  vi.useFakeTimers({ now: 1_790_000_000_000 });
  const paths: string[] = [];
  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      const pathname = new URL(String(input)).pathname;
      paths.push(pathname);
      if (pathname.endsWith(':cancel')) {
        return Response.json({
          ...identity,
          executionCallId: 'execution',
          status: {
            state: 'settled',
            result: { executionStatus: 'cancelled', responseParts: [] },
          },
        });
      }
      return Response.json(
        {
          error: 'Tenant guard is contended; retry.',
          code: 'tenant_guard_contended',
          retryable: true,
        },
        { status: 503 },
      );
    }),
  );

  const broker = new HostedWorkspaceBroker(
    { baseUrl: 'http://127.0.0.1:8080', token: 'broker-token' },
    key,
    'turn',
  );
  const execution = broker.executeV3(
    'execution',
    '{"toolName":"run_shell_command","input":{}}',
    'publication',
    'token',
    controller.signal,
  );
  await vi.advanceTimersByTimeAsync(100);
  controller.abort();
  await vi.advanceTimersByTimeAsync(500);

  await expect(execution).resolves.toMatchObject({
    executionStatus: 'cancelled',
  });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution:cancel',
  ]);
});

it('cancels the prepared reservation instead of retrying tenant_guard_contended when aborted in execute', async () => {
  vi.useFakeTimers({ now: 1_790_000_000_000 });
  const paths: string[] = [];
  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input) => {
      const pathname = new URL(String(input)).pathname;
      paths.push(pathname);
      if (pathname.endsWith(':cancel')) {
        return Response.json({
          ...identity,
          executionCallId: 'execution',
          status: {
            state: 'settled',
            result: { executionStatus: 'cancelled', responseParts: [] },
          },
        });
      }
      return Response.json(
        {
          error: 'Tenant guard is contended; retry.',
          code: 'tenant_guard_contended',
          retryable: true,
        },
        { status: 503 },
      );
    }),
  );

  const broker = new HostedWorkspaceBroker(
    { baseUrl: 'http://127.0.0.1:8080', token: 'broker-token' },
    key,
    'turn',
  );
  const execution = broker.execute(
    'execution',
    '{"toolName":"run_shell_command","input":{}}',
    controller.signal,
  );
  await vi.advanceTimersByTimeAsync(100);
  controller.abort();
  await vi.advanceTimersByTimeAsync(500);

  await expect(execution).resolves.toMatchObject({
    executionStatus: 'cancelled',
  });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution:cancel',
  ]);
});
