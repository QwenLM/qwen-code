/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  compactAndReloadSession,
  formatTranscriptBytes,
  parseTranscriptTooLargeError,
  requestSessionTranscriptCompact,
  retainTranscriptTooLarge,
} from './transcript-too-large.js';

const { createRestMock, restMock } = vi.hoisted(() => ({
  createRestMock: vi.fn(),
  restMock: vi.fn(),
}));

vi.mock('../rest-request.js', () => ({
  createDaemonRestRequest: createRestMock,
}));

beforeEach(() => {
  createRestMock.mockReset();
  restMock.mockReset();
  createRestMock.mockReturnValue(restMock);
});

function tooLargeError(body: Record<string, unknown>): DaemonHttpError {
  return new DaemonHttpError(
    413,
    body,
    typeof body['error'] === 'string' ? body['error'] : 'too large',
  );
}

describe('retainTranscriptTooLarge', () => {
  const info = parseTranscriptTooLargeError(
    tooLargeError({
      error: 'too large',
      code: 'transcript_too_large',
      sessionId: 'big-1',
    }),
  );

  it('keeps the flag while the same session is reloaded', () => {
    expect(retainTranscriptTooLarge(info, 'big-1')).toBe(info);
  });

  it('drops the flag for a different session or an unknown target', () => {
    expect(retainTranscriptTooLarge(info, 'other')).toBeUndefined();
    expect(retainTranscriptTooLarge(info, undefined)).toBeUndefined();
    expect(retainTranscriptTooLarge(undefined, 'big-1')).toBeUndefined();
  });
});

describe('parseTranscriptTooLargeError', () => {
  it('extracts the structured metadata from a 413 transcript_too_large', () => {
    const info = parseTranscriptTooLargeError(
      tooLargeError({
        error: 'Transcript snapshot ... too large to index',
        code: 'transcript_too_large',
        sessionId: 'big-1',
        snapshotSize: 1358873327,
        maxBytes: 1073741824,
        dimension: 'snapshot',
        retryable: false,
      }),
    );
    expect(info).toEqual({
      sessionId: 'big-1',
      snapshotSize: 1358873327,
      maxBytes: 1073741824,
      measuredBytes: undefined,
      dimension: 'snapshot',
      retryable: undefined,
      message: 'Transcript snapshot ... too large to index',
    });
  });

  it('keeps retryable true and the measured bytes for memory-pressure errors', () => {
    const info = parseTranscriptTooLargeError(
      tooLargeError({
        code: 'transcript_too_large',
        dimension: 'index',
        measuredBytes: 128 * 1024 * 1024,
        retryable: true,
      }),
    );
    expect(info?.retryable).toBe(true);
    expect(info?.dimension).toBe('index');
    expect(info?.measuredBytes).toBe(128 * 1024 * 1024);
    expect(info?.snapshotSize).toBeUndefined();
  });

  it('drops an unknown dimension but keeps the rest', () => {
    const info = parseTranscriptTooLargeError(
      tooLargeError({ code: 'transcript_too_large', dimension: 'bogus' }),
    );
    expect(info?.dimension).toBeUndefined();
    expect(info).toBeDefined();
  });

  it('returns undefined for non-413, wrong code, and non-HTTP errors', () => {
    expect(
      parseTranscriptTooLargeError(
        new DaemonHttpError(500, { code: 'transcript_too_large' }, 'boom'),
      ),
    ).toBeUndefined();
    expect(
      parseTranscriptTooLargeError(
        new DaemonHttpError(413, { code: 'something_else' }, 'nope'),
      ),
    ).toBeUndefined();
    expect(parseTranscriptTooLargeError(new Error('plain'))).toBeUndefined();
    expect(parseTranscriptTooLargeError(undefined)).toBeUndefined();
  });

  it('falls back to the error message when the body has no error string', () => {
    const info = parseTranscriptTooLargeError(
      new DaemonHttpError(
        413,
        { code: 'transcript_too_large' },
        'fallback msg',
      ),
    );
    expect(info?.message).toBe('fallback msg');
  });
});

describe('formatTranscriptBytes', () => {
  it.each([
    [1358873327, '1.27 GiB'],
    [1073741824, '1.00 GiB'],
    [160563200, '153.1 MiB'],
    [1048576, '1.0 MiB'],
    [2048, '2 KiB'],
    [512, '512 B'],
    [0, '0 B'],
  ])('formats %d bytes as %s', (bytes, expected) => {
    expect(formatTranscriptBytes(bytes)).toBe(expected);
  });

  it('guards non-finite and negative input', () => {
    expect(formatTranscriptBytes(Number.NaN)).toBe('0 B');
    expect(formatTranscriptBytes(-5)).toBe('0 B');
    expect(formatTranscriptBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
  });
});

describe('requestSessionTranscriptCompact', () => {
  const successBody = {
    v: 1,
    sessionId: 's1',
    status: 'compacted',
    beforeBytes: 1358873327,
    afterBytes: 160563200,
    savedBytes: 1198310127,
    removedRecords: { attributionSnapshots: 3, redundantReanchors: 2 },
    rewiredParentUuids: 4,
    migratedAttributionSidecar: true,
  };

  it('uses the workspace-qualified route when a workspace cwd is known', async () => {
    restMock.mockResolvedValue(Response.json(successBody));
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      token: 'tok',
      sessionId: 's1',
      workspaceCwd: '/ws',
    });
    expect(createRestMock).toHaveBeenCalledWith(
      'https://daemon.example',
      'tok',
      undefined,
    );
    expect(restMock).toHaveBeenCalledWith(
      '/workspaces/%2Fws/session/s1/compact',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(outcome).toEqual({ kind: 'success', data: successBody });
  });

  it('falls back to the primary route without a workspace cwd', async () => {
    restMock.mockResolvedValue(Response.json(successBody));
    await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(restMock).toHaveBeenCalledWith(
      '/session/s1/compact',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('encodes the session id and sends dryRun only when requested', async () => {
    restMock.mockResolvedValue(Response.json(successBody));
    await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 'a/b',
      dryRun: true,
    });
    const [path, init] = restMock.mock.calls[0];
    expect(path).toBe('/session/a%2Fb/compact');
    expect(JSON.parse(init.body)).toEqual({ dryRun: true });
  });

  it('forwards the caller abort signal to the REST request', async () => {
    restMock.mockResolvedValue(Response.json(successBody));
    const controller = new AbortController();
    await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
      signal: controller.signal,
    });
    expect(restMock).toHaveBeenCalledWith(
      '/session/s1/compact',
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it('maps 409 session_busy to busy', async () => {
    restMock.mockResolvedValue(
      Response.json(
        { error: 'busy', code: 'session_busy', sessionId: 's1' },
        { status: 409 },
      ),
    );
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(outcome).toEqual({ kind: 'busy' });
  });

  it('maps a non-session_busy 409 to an error with the daemon message', async () => {
    restMock.mockResolvedValue(
      Response.json({ error: 'other conflict' }, { status: 409 }),
    );
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(outcome).toEqual({ kind: 'error', message: 'other conflict' });
  });

  it('maps 404 to not_found', async () => {
    restMock.mockResolvedValue(
      Response.json(
        { error: 'missing', code: 'session_not_found', sessionId: 's1' },
        { status: 404 },
      ),
    );
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(outcome).toEqual({ kind: 'not_found' });
  });

  it('treats a 404 without session_not_found as a retryable error', async () => {
    restMock.mockResolvedValue(
      Response.json({ error: 'Not Found' }, { status: 404 }),
    );
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(outcome).toEqual({ kind: 'error', message: 'Not Found' });
  });

  it('treats a body-less 404 as a retryable error', async () => {
    restMock.mockResolvedValue(new Response(null, { status: 404 }));
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(outcome).toEqual({
      kind: 'error',
      message: 'Compact request failed (404)',
    });
  });

  it.each([
    ['empty body', {}],
    ['wrong version', { ...successBody, v: 2 }],
    ['unknown status', { ...successBody, status: 'weird' }],
    ['missing counters', { ...successBody, beforeBytes: undefined }],
    [
      'missing removed records',
      { ...successBody, removedRecords: { attributionSnapshots: 1 } },
    ],
  ])('rejects an invalid 2xx body (%s)', async (_label, body) => {
    restMock.mockResolvedValue(Response.json(body));
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(outcome).toEqual({
      kind: 'error',
      message: 'Unexpected compact response',
    });
  });

  it('maps other non-OK statuses to an error carrying the body message', async () => {
    restMock.mockResolvedValue(
      Response.json({ error: 'server exploded' }, { status: 500 }),
    );
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(outcome).toEqual({ kind: 'error', message: 'server exploded' });
  });

  it('maps a network failure to an error', async () => {
    restMock.mockRejectedValue(new TypeError('offline'));
    const outcome = await requestSessionTranscriptCompact({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
    });
    expect(outcome).toEqual({ kind: 'error', message: 'offline' });
  });
});

describe('compactAndReloadSession', () => {
  const compactedBody = {
    v: 1,
    sessionId: 's1',
    status: 'compacted',
    beforeBytes: 1358873327,
    afterBytes: 160563200,
    savedBytes: 1198310127,
    removedRecords: { attributionSnapshots: 0, redundantReanchors: 0 },
    rewiredParentUuids: 0,
    migratedAttributionSidecar: false,
  };

  it('reloads and reports feedback only on compacted', async () => {
    restMock.mockResolvedValue(Response.json(compactedBody));
    const reload = vi.fn().mockResolvedValue(undefined);
    const onCompacted = vi.fn();
    const outcome = await compactAndReloadSession({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
      reload,
      onCompacted,
    });
    expect(outcome.kind).toBe('success');
    expect(onCompacted).toHaveBeenCalledWith(compactedBody);
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each([
    ['already_compact', { ...compactedBody, status: 'already_compact' }],
    ['busy', undefined],
  ])('does not reload on %s', async (_label, body) => {
    restMock.mockResolvedValue(
      body
        ? Response.json(body)
        : Response.json({ code: 'session_busy' }, { status: 409 }),
    );
    const reload = vi.fn();
    const outcome = await compactAndReloadSession({
      baseUrl: 'https://daemon.example',
      sessionId: 's1',
      reload,
    });
    expect(reload).not.toHaveBeenCalled();
    expect(
      outcome.kind === 'success' ? outcome.data.status : outcome.kind,
    ).toBe(body ? 'already_compact' : 'busy');
  });
});
