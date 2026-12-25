/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookOperationView } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';

const pin = {
  catalogId: 'deployment',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};

let root: string;
let session: ManagedSession;
let server: Server;
let options: { baseUrl: string; token: string };
let hooks: HostedHookSession;
/** The Hook controls the Broker received, and those it let reach the Worker. */
let received: string[];
let forwarded: string[];
/** How many of each control still meet another request's recovery claim. */
let collisions: Record<string, number>;
/** The code of those refusals. */
let refusal: string;
/** What the Worker answers when a Hook starts. */
let started: 'settled' | 'running';
/** What becomes of the Broker's reply once the Worker started the Hook. */
let reply: 'sent' | 'lost' | 'held';
/** The Worker's answer to a cancel. A lost cancel reaches it only when repeated. */
let cancelReply: 'settled' | 'running' | 'lost';
/** Runs before the Broker answers a control. */
let beforeAnswer: (kind: string) => void;

const result = {
  success: true,
  outcome: 'success',
  duration: 1,
  output: { hookSpecificOutput: { additionalContext: 'checked' } },
} as const;

function worker(operation: Record<string, string>): ManagedHookOperationView {
  forwarded.push(operation['kind']);
  switch (operation['kind']) {
    case 'hook-catalog':
      return {
        operationId: operation['operationId'],
        state: 'settled',
        catalog: {
          ...pin,
          hooks: [
            {
              hookId: 'before',
              eventName: HookEventName.PreToolUse,
              sequential: false,
              async: false,
              failClosed: true,
              onceKey: null,
              config: { type: 'command' },
            },
          ],
        },
      };
    case 'hook-execute':
      return started === 'running'
        ? { operationId: operation['operationId'], state: 'running' }
        : { operationId: operation['operationId'], state: 'settled', result };
    default:
      if (
        started === 'running' &&
        (operation['kind'] === 'hook-cancel'
          ? cancelReply === 'running'
          : cancelReply === 'lost' && !forwarded.includes('hook-cancel'))
      )
        return {
          operationId: operation['targetOperationId'],
          state: 'running',
        };
      return forwarded.includes('hook-execute')
        ? {
            operationId: operation['targetOperationId'],
            state: 'settled',
            result,
          }
        : {
            operationId: operation['targetOperationId'],
            state: 'outcome_unknown',
          };
  }
}

beforeEach(async () => {
  received = [];
  forwarded = [];
  collisions = {};
  refusal = 'runtime_reconcile_in_progress';
  started = 'settled';
  reply = 'sent';
  cancelReply = 'settled';
  beforeAnswer = () => {};
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-hooks-collision-'));
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey: key,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionId: key.sessionId,
    sessionKey: key,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 600_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const envelope = {
      protocolVersion: 1,
      requestId: body.requestId,
      harnessSessionId: body.harnessSessionId,
      runtimeSessionId: body.runtimeSessionId,
      scope: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceGeneration: '1',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      },
      runtime: { bindingId: 'binding', generation: '3' },
    };
    res.setHeader('Content-Type', 'application/json');
    if (!req.url!.endsWith('/control')) {
      res.end(JSON.stringify({ ...envelope, acquired: true }));
      return;
    }
    const kind = body.operation.kind as string;
    received.push(kind);
    beforeAnswer(kind);
    if (collisions[kind]) {
      collisions[kind]--;
      res.statusCode = 503;
      res.end(
        JSON.stringify({
          error: 'Runtime recovery is already in progress',
          code: refusal,
          retryable: true,
        }),
      );
      return;
    }
    if (
      kind === 'hook-cancel' &&
      cancelReply === 'lost' &&
      count(received, kind) === 1
    ) {
      res.destroy();
      return;
    }
    const answer = worker(body.operation);
    if (kind === 'hook-execute' && reply !== 'sent') {
      if (reply === 'lost') res.destroy();
      return;
    }
    res.end(JSON.stringify({ ...envelope, result: answer }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  options = { baseUrl: `http://127.0.0.1:${port}`, token: 'test' };
  hooks = new HostedHookSession(options, session, pin);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  await session.close();
  await rm(root, { recursive: true, force: true });
});

function execution() {
  return session.authority
    .extensionRecordsInDomain('hook_execution')
    .map((entry) => parseHookExecution(entry.record))
    .find((record) => record.hookId !== '__plan__')!.run;
}

const count = (kinds: string[], kind: string) =>
  kinds.filter((entry) => entry === kind).length;

/**
 * Refuses every control for `ms` once the first `kind` arrives, as the claim of
 * a Broker lost during a recovery does. Each refusal takes a third of that, at
 * most a minute.
 */
function holdClaim(kind: string, ms: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  let until: number | undefined;
  const before = beforeAnswer;
  beforeAnswer = (current) => {
    before(current);
    if (current === kind) until ??= Date.now() + ms;
    if (until === undefined || Date.now() >= until) return;
    collisions = { [current]: 1 };
    vi.setSystemTime(Date.now() + Math.min(ms / 3, 60_000));
  };
}

it('runs a Hook once after its dispatch met a Runtime recovery in progress', async () => {
  collisions = { 'hook-execute': 2 };

  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call',
    { tool_name: 'read_file' },
    new AbortController().signal,
  );

  expect(output?.hookSpecificOutput?.['additionalContext']).toBe('checked');
  expect(count(received, 'hook-execute')).toBe(3);
  expect(count(forwarded, 'hook-execute')).toBe(1);
  expect(execution()).toMatchObject({
    state: 'settled',
    execution: 'settled',
    reason: null,
  });
});

it('keeps waiting for a running Hook whose status met a Runtime recovery in progress', async () => {
  started = 'running';
  collisions = { 'hook-status': 1 };

  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call',
    { tool_name: 'read_file' },
    new AbortController().signal,
  );

  expect(output?.hookSpecificOutput?.['additionalContext']).toBe('checked');
  expect(count(received, 'hook-status')).toBe(2);
  expect(count(forwarded, 'hook-execute')).toBe(1);
  expect(execution()).toMatchObject({ state: 'settled', reason: null });
});

it.each(['hook-execute', 'hook-status'])(
  'finishes a Hook whose %s waits out the claim of a lost Broker',
  async (kind) => {
    started = kind === 'hook-status' ? 'running' : 'settled';
    // The claim of a lost Broker and one recovery that uses all of its time.
    holdClaim(kind, 150_000);

    const output = await hooks.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      new AbortController().signal,
    );

    expect(output?.hookSpecificOutput?.['additionalContext']).toBe('checked');
    expect(count(received, kind)).toBeGreaterThan(3);
    expect(count(forwarded, 'hook-execute')).toBe(1);
    expect(execution()).toMatchObject({ state: 'settled', reason: null });
  },
);

it('waits out the claim of a lost Broker after it reacquired the Session', async () => {
  started = 'running';
  holdClaim('hook-status', 150_000);
  refusal = 'runtime_session_not_found';
  const before = beforeAnswer;
  beforeAnswer = (kind) => {
    if (count(received, 'hook-status') === 2)
      refusal = 'runtime_reconcile_in_progress';
    before(kind);
  };

  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call',
    { tool_name: 'read_file' },
    new AbortController().signal,
  );

  expect(output?.hookSpecificOutput?.['additionalContext']).toBe('checked');
  expect(execution()).toMatchObject({ state: 'settled', reason: null });
});

it('finds the result of a Hook whose Broker was lost before it answered', async () => {
  reply = 'lost';
  holdClaim('hook-status', 30_000);

  const output = await hooks.fire(
    HookEventName.PreToolUse,
    'call',
    { tool_name: 'read_file' },
    new AbortController().signal,
  );

  expect(output?.hookSpecificOutput?.['additionalContext']).toBe('checked');
  expect(count(forwarded, 'hook-execute')).toBe(1);
  expect(execution()).toMatchObject({ state: 'settled', reason: null });
});

it('resumes the Hook of an earlier owner once the claim of a lost Broker lapses', async () => {
  reply = 'held';
  const fire = (owner: HostedHookSession) =>
    owner.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      new AbortController().signal,
    );
  void fire(hooks).catch(() => {});
  await vi.waitFor(() => expect(count(forwarded, 'hook-execute')).toBe(1));
  holdClaim('hook-status', 30_000);

  const output = await fire(new HostedHookSession(options, session, pin));

  expect(output?.hookSpecificOutput?.['additionalContext']).toBe('checked');
  expect(count(forwarded, 'hook-execute')).toBe(1);
  expect(execution()).toMatchObject({ state: 'settled', reason: null });
});

it('stops a running Hook once the claim of a lost Broker lapses', async () => {
  started = 'running';
  const cancel = new AbortController();
  beforeAnswer = (kind) => {
    if (kind === 'hook-execute') cancel.abort();
  };
  holdClaim('hook-cancel', 30_000);

  await expect(
    hooks.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      cancel.signal,
    ),
  ).resolves.toMatchObject({ continue: false });
  expect(count(forwarded, 'hook-cancel')).toBe(1);
  expect(execution()).toMatchObject({ execution: 'settled', reason: null });
});

it.each(['runtime_reconcile_in_progress', 'tenant_guard_contended'])(
  'never starts a Hook cancelled while its dispatch meets %s',
  async (code) => {
    refusal = code;
    collisions = { 'hook-execute': 1 };
    const cancel = new AbortController();
    const fired = hooks.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      cancel.signal,
    );
    await vi.waitFor(() => expect(count(received, 'hook-execute')).toBe(1));
    cancel.abort();

    await expect(fired).resolves.toMatchObject({ continue: false });
    expect(count(forwarded, 'hook-execute')).toBe(0);
    expect(execution()).toMatchObject({
      state: 'cancelled',
      execution: 'not_started_proven',
      reason: null,
    });
  },
);

it('answers a cancel request for a Hook whose dispatch waits out a Runtime recovery', async () => {
  // The cancel meets the recovery too, so the dispatch settles before it.
  collisions = { 'hook-execute': 1, 'hook-cancel': 1 };
  const fired = hooks.fire(
    HookEventName.PreToolUse,
    'call',
    { tool_name: 'read_file' },
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(count(received, 'hook-execute')).toBe(1));

  await expect(
    hooks.status(execution().effectId!, true),
  ).resolves.toMatchObject({
    cancelRequested: true,
    run: { state: 'cancelled', execution: 'not_started_proven' },
  });
  await expect(fired).resolves.toMatchObject({ continue: false });
  expect(count(forwarded, 'hook-execute')).toBe(0);
});

it('cancels on the Worker a Hook that started as the cancel arrived', async () => {
  started = 'running';
  const cancel = new AbortController();
  beforeAnswer = (kind) => {
    if (kind === 'hook-execute') cancel.abort();
  };

  await expect(
    hooks.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      cancel.signal,
    ),
  ).resolves.toMatchObject({ continue: false });
  expect(count(forwarded, 'hook-execute')).toBe(1);
  expect(count(forwarded, 'hook-cancel')).toBe(1);
  // The cancel already brought the result; a failed read must not discard it.
  expect(count(received, 'hook-status')).toBe(0);
  expect(execution()).toMatchObject({ execution: 'settled', reason: null });
});

it.each(['started', 'lost', 'resumed', 'reacquired'] as const)(
  'cancels a %s Hook at once while its status meets a Runtime recovery',
  async (hook) => {
    started = 'running';
    if (hook === 'lost') reply = 'lost';
    const cancel = new AbortController();
    const fire = (owner: HostedHookSession, signal: AbortSignal) =>
      owner.fire(
        HookEventName.PreToolUse,
        'call',
        { tool_name: 'read_file' },
        signal,
      );
    let owner = hooks;
    if (hook === 'resumed') {
      reply = 'held';
      void fire(hooks, new AbortController().signal).catch(() => {});
      await vi.waitFor(() => expect(count(forwarded, 'hook-execute')).toBe(1));
      owner = new HostedHookSession(options, session, pin);
    }
    collisions = { 'hook-status': Infinity };
    const reads = hook === 'reacquired' ? 2 : 1;
    if (hook === 'reacquired') refusal = 'runtime_session_not_found';
    beforeAnswer = () => {
      if (count(received, 'hook-status') === 2)
        refusal = 'runtime_reconcile_in_progress';
    };

    const fired = fire(owner, cancel.signal);
    await vi.waitFor(() => expect(count(received, 'hook-status')).toBe(reads));
    cancel.abort();

    await expect(fired).resolves.toMatchObject({ continue: false });
    expect(count(received, 'hook-status')).toBe(reads);
    expect(count(forwarded, 'hook-cancel')).toBe(1);
    expect(execution()).toMatchObject({ execution: 'settled', reason: null });
  },
);

it('waits for the Worker to stop a cancelled Hook during a Runtime recovery', async () => {
  started = 'running';
  cancelReply = 'running';
  collisions = { 'hook-status': 1 };
  const cancel = new AbortController();
  beforeAnswer = (kind) => {
    if (kind === 'hook-execute') cancel.abort();
  };

  await expect(
    hooks.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      cancel.signal,
    ),
  ).resolves.toMatchObject({ continue: false });
  expect(count(received, 'hook-cancel')).toBe(1);
  expect(count(received, 'hook-status')).toBe(2);
  expect(execution()).toMatchObject({ execution: 'settled', reason: null });
});

it('repeats a cancel that was lost with its Broker', async () => {
  started = 'running';
  cancelReply = 'lost';
  const cancel = new AbortController();
  beforeAnswer = (kind) => {
    if (kind === 'hook-execute') cancel.abort();
  };

  await expect(
    hooks.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      cancel.signal,
    ),
  ).resolves.toMatchObject({ continue: false });
  expect(received.filter((kind) => kind !== 'hook-catalog')).toEqual([
    'hook-execute',
    'hook-cancel',
    'hook-status',
    'hook-cancel',
  ]);
  expect(execution()).toMatchObject({ execution: 'settled', reason: null });
});

it('gives up on a cancel that a recovery refuses to the last', async () => {
  started = 'running';
  const cancel = new AbortController();
  beforeAnswer = (kind) => {
    if (kind === 'hook-execute') cancel.abort();
  };
  holdClaim('hook-cancel', 600_000);

  await expect(
    hooks.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      cancel.signal,
    ),
  ).rejects.toThrow('requires reconciliation');
  // Asking for the status next would double the wait.
  expect(count(received, 'hook-status')).toBe(0);
  expect(execution()).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
  });
});

it.each([
  { budgetMs: undefined, repeatsMs: 25_000 },
  { budgetMs: 180_000, repeatsMs: 175_000 },
])(
  'repeats a refused Hook control for $repeatsMs ms',
  async ({ budgetMs, repeatsMs }) => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetched = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          error: 'Another Broker owns Runtime recovery',
          code: 'runtime_reconcile_in_progress',
          retryable: true,
        },
        { status: 503 },
      ),
    );
    vi.stubGlobal('fetch', fetched);
    const key = session.authority.sessionHeader.sessionKey;
    const settled = vi.fn();
    const refused = new HostedWorkspaceBroker(
      { baseUrl: 'http://127.0.0.1:8080', token: 'test' },
      key,
      'turn',
    )
      .hookControl(
        {
          kind: 'hook-status',
          sessionKey: key,
          operationId: 'hook',
          targetOperationId: 'hook',
        },
        budgetMs,
      )
      .catch((error: unknown) => error)
      .finally(settled);

    await vi.advanceTimersByTimeAsync(repeatsMs - 1_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(refused).resolves.toMatchObject({
      status: 503,
      code: 'runtime_reconcile_in_progress',
    });
    expect(fetched.mock.calls.length).toBeLessThanOrEqual(repeatsMs / 250);
    // No single request may outlive the usual limit.
    expect(Math.max(...timeout.mock.calls.map(([ms]) => ms))).toBe(30_000);
  },
);

it('gives up on a Hook that a recovery refuses to the last', async () => {
  holdClaim('hook-execute', 600_000);

  await expect(
    hooks.fire(
      HookEventName.PreToolUse,
      'call',
      { tool_name: 'read_file' },
      new AbortController().signal,
    ),
  ).rejects.toThrow('requires reconciliation');
  expect(received.filter((kind) => kind !== 'hook-catalog')).toEqual(
    Array(received.length - 1).fill('hook-execute'),
  );
  expect(execution()).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
  });
});
