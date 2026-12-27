/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import { RemoteShellResultPublisher } from './remote-shell-result-publication.js';

// Pinned independently of the production constant so shortening it fails here.
const OBSERVATION_TIMEOUT_MS = 30 * 60_000;

const digest = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');

const succeeded = (receipt: unknown): string =>
  JSON.stringify({ state: 'SUCCEEDED', receipt });

const boot = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
} as unknown as ManagedContextBoot;

const binding = {
  publication: 'managed-tool-publication/1',
  publicationId: 'publication-a',
  sessionKey: {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    sessionId: 'session-a',
  },
  turnId: 'turn-a',
  executionCallId: 'execution-a',
  modelCallId: 'model-call-a',
  runtimeBindingId: 'binding-a',
  reference: {
    sessionId: 'runtime-a',
    promptId: 'runtime-a',
    callId: 'runtime-call-a',
    argsDigest: 'sha256:' + 'a'.repeat(64),
  },
  bindingGeneration: '1',
  captureId: 'capture-a',
  revision: 1,
  captureScope: 'process_pipes',
  capturePolicy: 'complete_required',
  argsRef: {
    resourceId: 'args-a',
    kind: 'managed-tool-input',
    schemaVersion: 1,
    byteLength: 2,
    digest: 'a'.repeat(64),
  },
  requestDigest: 'sha256:' + 'b'.repeat(64),
  writerId: 'writer-a',
  writerGeneration: 1,
  activationId: 'activation-a',
  activationEpoch: 1,
  intentSequence: 1,
  checkpointRef: {
    resourceId: 'checkpoint-a',
    kind: 'managed-checkpoint',
    schemaVersion: 1,
    byteLength: 2,
    digest: 'c'.repeat(64),
  },
};

const installation = {
  protocolVersion: 3,
  publication: 'managed-tool-publication/1',
  publicationId: 'publication-a',
  publicationToken: 'A'.repeat(43),
  serviceBaseUrl: 'http://127.0.0.1:4567/',
  binding,
};

const request = {
  reference: binding.reference,
  capture: {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    turnId: 'turn-a',
    executionCallId: 'execution-a',
    bindingGeneration: '1',
    capturePolicy: 'complete_required' as const,
  },
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('remote Shell result publication pacing and diagnostics', () => {
  it('applies bounded exponential backoff with jitter during recovery contention without consuming attempts', async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const scheduledDelays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (typeof timeout === 'number') scheduledDelays.push(timeout);
      return originalSetTimeout(handler, timeout, ...args);
    }) as typeof setTimeout);

    let recoveryCalls = 0;
    let recovered = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        if (input.pathname.endsWith('/recover')) {
          recoveryCalls++;
          if (recoveryCalls <= 5) {
            return new Response(
              JSON.stringify({
                error: { code: 'managed_tool_publication_busy' },
              }),
              { status: 429 },
            );
          }
          recovered = true;
          return new Response(JSON.stringify({ state: 'RETRYABLE' }));
        }
        if (input.pathname.includes('/operations/')) {
          return new Response(
            JSON.stringify({ state: recovered ? 'RETRYABLE' : 'EXPIRED' }),
          );
        }
        const bytes = Buffer.from(init.body as Buffer);
        if (!recovered) {
          return new Response(
            JSON.stringify({
              error: { code: 'managed_tool_publication_operation_expired' },
            }),
            { status: 409 },
          );
        }
        return new Response(
          succeeded({
            captureId: 'capture-a',
            streamId: 'stdout',
            ordinal: 0,
            byteLength: bytes.length,
            digest: digest(bytes),
          }),
        );
      }),
    );

    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;

    const pending = store.publish({
      captureId: 'capture-a',
      streamId: 'stdout',
      ordinal: 0,
      bytes: Buffer.from('original'),
    });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ status: 'ok' });
    expect(recoveryCalls).toBe(6);
    // Five busy retries step 200 -> 400 -> 800 -> 1000 -> 1000, then reset to 200 on RETRYABLE.
    expect(scheduledDelays).toEqual([200, 400, 800, 1000, 1000, 200]);

    // Verify jitter stays within +/-25% around the 200 ms base delay.
    scheduledDelays.length = 0;
    randomSpy.mockReturnValue(1);
    let postAttempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        if (input.pathname.includes('/operations/')) {
          return new Response(
            JSON.stringify({
              error: { code: 'managed_tool_publication_operation_unknown' },
            }),
            { status: 404 },
          );
        }
        postAttempts++;
        if (postAttempts === 1) {
          return new Response(
            JSON.stringify({
              error: { code: 'managed_tool_publication_busy' },
            }),
            { status: 429 },
          );
        }
        const bytes = Buffer.from(init.body as Buffer);
        return new Response(
          succeeded({
            captureId: 'capture-a',
            streamId: 'stdout',
            ordinal: 1,
            byteLength: bytes.length,
            digest: digest(bytes),
          }),
        );
      }),
    );
    const jittered = store.publish({
      captureId: 'capture-a',
      streamId: 'stdout',
      ordinal: 1,
      bytes: Buffer.from('jitter'),
    });
    await vi.runAllTimersAsync();
    expect(await jittered).toMatchObject({ status: 'ok' });
    expect(scheduledDelays).toEqual([250]);
  });

  it('reports safe final HTTP/code context when observation deadline expires and sanitizes untrusted codes', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    const runUntilDeadline = async (
      ordinal: number,
      fetchImpl: (input: URL) => Promise<Response>,
    ): Promise<string> => {
      vi.stubGlobal('fetch', vi.fn(fetchImpl));
      const publisher = new RemoteShellResultPublisher();
      publisher.install(installation, boot);
      const { sink } = await publisher.prepare(request);
      const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
      const start = Date.now();
      const attempt = store
        .publish({
          captureId: 'capture-a',
          streamId: 'stdout',
          ordinal,
          bytes: Buffer.from('x'),
        })
        .then(
          () => '',
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
      let settled = false;
      void attempt.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(OBSERVATION_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const message = await attempt;
      expect(Date.now() - start).toBe(OBSERVATION_TIMEOUT_MS);
      return message;
    };

    const busyMessage = await runUntilDeadline(0, async (input: URL) => {
      if (input.pathname.includes('/operations/')) {
        return new Response(
          JSON.stringify({
            error: { code: 'managed_tool_publication_operation_unknown' },
          }),
          { status: 404 },
        );
      }
      return new Response(
        JSON.stringify({ error: { code: 'managed_tool_publication_busy' } }),
        { status: 429 },
      );
    });
    expect(busyMessage).toBe(
      'Publication operation exceeded its observation deadline (last: HTTP 429 (managed_tool_publication_busy)).',
    );

    const sanitizedMessage = await runUntilDeadline(1, async (input: URL) => {
      if (input.pathname.includes('/operations/')) {
        return new Response(
          JSON.stringify({
            error: { code: 'Bearer secret-token-value with spaces' },
          }),
          { status: 503 },
        );
      }
      return new Response(
        JSON.stringify({ error: { code: 'internal_error' } }),
        { status: 503 },
      );
    });
    expect(sanitizedMessage).toBe(
      'Publication operation exceeded its observation deadline (last: HTTP 503 (unknown)).',
    );
    expect(sanitizedMessage).not.toContain('secret-token-value');

    const pendingMessage = await runUntilDeadline(
      2,
      async () =>
        new Response(JSON.stringify({ state: 'PENDING' }), {
          status: 202,
        }),
    );
    expect(pendingMessage).toBe(
      'Publication operation exceeded its observation deadline (last: state PENDING).',
    );

    // The fixture's publication token matches the old charset filter, so only
    // an allowlist keeps it out of the error when a service echoes it back.
    const echoedToken = installation.publicationToken;
    const tokenMessage = await runUntilDeadline(
      3,
      async () =>
        new Response(JSON.stringify({ error: { code: echoedToken } }), {
          status: 503,
        }),
    );
    expect(tokenMessage).toBe(
      'Publication operation exceeded its observation deadline (last: HTTP 503 (unknown)).',
    );
    expect(tokenMessage).not.toContain(echoedToken);
  });

  it('fails closed immediately without retrying on narrowed verification budget refusal', async () => {
    let posts = 0;
    let observations = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL) => {
        if (input.pathname.includes('/operations/')) {
          observations++;
          return new Response(JSON.stringify({ state: 'EXPIRED' }));
        }
        posts++;
        return new Response(
          JSON.stringify({
            error: {
              code: 'managed_tool_publication_verification_budget_exceeded',
            },
          }),
          { status: 409 },
        );
      }),
    );

    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    await expect(
      store.seal({
        captureId: 'capture-a',
        streamId: 'stdout',
        segmentCount: 1,
        byteLength: 1024,
        digest: digest(Buffer.from('a'.repeat(1024))),
      }),
    ).rejects.toThrow('HTTP 409');
    expect(posts).toBe(1);
    expect(observations).toBe(0);
  });
});
