/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import {
  classifySessionImportError,
  runManagedSessionImport,
  SESSION_IMPORT_MAX_BYTES,
  validateSessionImportFile,
  type SessionImportProgressSnapshot,
} from './managed-session-import-runner';
import type {
  ManagedSessionImport,
  ManagedSessionImportsProvider,
  ManagedSessionImportUploadPlan,
} from './managed-session-import-types';

const NO_SLEEP = () => Promise.resolve();

function makeProvider(
  overrides: Partial<ManagedSessionImportsProvider> = {},
): ManagedSessionImportsProvider {
  return {
    create: vi.fn(),
    refreshUploadUrls: vi.fn(),
    start: vi.fn(),
    get: vi.fn(),
    cancel: vi.fn().mockResolvedValue({
      importId: 'imp_1',
      state: 'cancelled',
      phase: 'cancelled',
    }),
    ...overrides,
  };
}

function makeBlob(size: number, fill = 'a'): Blob {
  return new Blob([fill.repeat(size)], { type: 'application/x-ndjson' });
}

describe('managed-session-import-runner', () => {
  it('validates empty and oversize files without calling the server', async () => {
    expect(validateSessionImportFile({ size: 0 })).toBe('empty_file');
    expect(validateSessionImportFile({ size: SESSION_IMPORT_MAX_BYTES })).toBe(
      undefined,
    );
    expect(
      validateSessionImportFile({ size: SESSION_IMPORT_MAX_BYTES + 1 }),
    ).toBe('file_too_large');

    const provider = makeProvider();
    const emptyOutcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(0),
      clientId: 'client-1',
      agentId: 'qwen-code',
      signal: new AbortController().signal,
    });
    expect(emptyOutcome).toEqual({
      status: 'failed',
      errorCode: 'empty_file',
      diagnostics: [],
    });
    expect(provider.create).not.toHaveBeenCalled();
  });

  it('completes a single-PUT import end-to-end with progress and report', async () => {
    const file = makeBlob(64);
    const states: ManagedSessionImport[] = [
      {
        importId: 'imp_single',
        state: 'running',
        phase: 'indexing',
        progress: { processedBytes: 32, totalBytes: 64 },
      },
      {
        importId: 'imp_single',
        state: 'running',
        phase: 'ingesting_public',
        progress: {
          processedBytes: 64,
          totalBytes: 64,
          importedTurns: 3,
          totalTurns: 5,
        },
      },
      {
        importId: 'imp_single',
        state: 'succeeded',
        phase: 'completed',
        sessionId: '11111111-1111-4111-8111-111111111111',
        progress: {
          processedBytes: 64,
          totalBytes: 64,
          importedTurns: 5,
          totalTurns: 5,
        },
        report: {
          sourceSessionId: 'local-1',
          activeRecords: 12,
          droppedBranchRecords: 0,
          skippedMalformedLines: 1,
          skippedOversizedLines: 0,
          skippedUnsupportedRecords: 2,
          hotTurns: 2,
          coldTurns: 3,
          hotBoundaryKind: 'source_chat_compression',
          truncatedDisplayItems: 1,
          closedDanglingToolCalls: 0,
          diagnostics: [
            { code: 'turn_display_truncated', count: 2 },
            {
              code: 'skipped_unsupported_record',
              count: 2,
              subtype: 'system',
            },
          ],
        },
      },
    ];
    let pollIdx = 0;

    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_single',
        state: 'pending',
        phase: 'awaiting_upload',
        expiresAt: Date.now() + 600_000,
        upload: {
          mode: 'single_put',
          partSizeBytes: 64,
          partCount: 1,
          urls: [
            {
              partNumber: 1,
              url: 'https://oss.example.test/single',
              method: 'PUT',
              headers: { 'Content-Type': 'application/octet-stream' },
              expiresAt: Date.now() + 600_000,
            },
          ],
        },
      } satisfies ManagedSessionImport),
      start: vi.fn().mockResolvedValue({
        importId: 'imp_single',
        state: 'pending',
        phase: 'queued',
        progress: { processedBytes: 0, totalBytes: 64 },
      } satisfies ManagedSessionImport),
      get: vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(states[Math.min(pollIdx++, states.length - 1)]!),
        ),
    });

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const progressEvents: SessionImportProgressSnapshot[] = [];

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file,
      clientId: 'client-1',
      agentId: 'qwen-code',
      workspace: { workspaceId: 'ws-1', cwdRelative: 'sub' },
      title: '  My chat  ',
      modelId: 'qwen3-coder',
      approvalMode: 'default',
      idempotencyKey: 'idem-single-1',
      signal: new AbortController().signal,
      fetchImpl,
      sleep: NO_SLEEP,
      pollIntervalMs: 1,
      onProgress: (snapshot) => progressEvents.push(snapshot),
    });

    expect(provider.create).toHaveBeenCalledWith(
      {
        agentId: 'qwen-code',
        sourceFormat: 'qwen-chat-record-jsonl/1',
        expectedBytes: 64,
        hotContextMode: 'auto_compaction_cutoff',
        title: 'My chat',
        workspace: { workspaceId: 'ws-1', cwdRelative: 'sub' },
        modelId: 'qwen3-coder',
        approvalMode: 'default',
      },
      expect.objectContaining({
        clientId: 'client-1',
        idempotencyKey: 'idem-single-1',
      }),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://oss.example.test/single',
      expect.objectContaining({
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      }),
    );
    expect(provider.start).toHaveBeenCalledWith(
      { importId: 'imp_single' },
      expect.objectContaining({ clientId: 'client-1' }),
    );
    expect(progressEvents.map((e) => e.stage)).toContain('uploading');
    expect(progressEvents.map((e) => e.phase)).toContain('ingesting_public');
    expect(outcome).toMatchObject({
      status: 'succeeded',
      importId: 'imp_single',
      sessionId: '11111111-1111-4111-8111-111111111111',
      report: {
        totalTurns: 5,
        importedTurns: 5,
        hotTurns: 2,
        coldTurns: 3,
        hotBoundaryKind: 'source_chat_compression',
        skippedRecords: 3,
        truncatedDisplayItems: 1,
        closedDanglingToolCalls: 0,
      },
      diagnostics: [
        { code: 'turn_display_truncated', count: 2 },
        { code: 'skipped_unsupported_record', count: 2, subtype: 'system' },
      ],
    });
  });

  it('uploads >16 multipart chunks with concurrency 3, coalesces URL refresh, and refreshes on 403', async () => {
    const partSize = 10;
    const partCount = 20;
    const file = makeBlob(partSize * partCount - 3); // 197 bytes -> last part is 7 bytes
    const now = 1_000_000;
    const future = now + 900_000;

    const initialUrls = Array.from({ length: 16 }, (_, index) => ({
      partNumber: index + 1,
      url: `https://oss.example.test/part/${index + 1}?v=1`,
      method: 'PUT' as const,
      headers: { 'Content-Type': 'application/octet-stream' },
      expiresAt: future,
    }));

    const refreshCalls: number[][] = [];
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_mp',
        state: 'pending',
        phase: 'awaiting_upload',
        expiresAt: future,
        upload: {
          mode: 'multipart',
          partSizeBytes: partSize,
          partCount,
          urls: initialUrls,
        },
      } satisfies ManagedSessionImport),
      refreshUploadUrls: vi.fn().mockImplementation(({ partNumbers }) => {
        refreshCalls.push([...partNumbers]);
        return Promise.resolve({
          mode: 'multipart',
          partSizeBytes: partSize,
          partCount,
          urls: partNumbers.map((num: number) => ({
            partNumber: num,
            url: `https://oss.example.test/part/${num}?v=2`,
            method: 'PUT' as const,
            headers: { 'Content-Type': 'application/octet-stream' },
            expiresAt: future + 900_000,
          })),
        } satisfies ManagedSessionImportUploadPlan);
      }),
      start: vi.fn().mockResolvedValue({
        importId: 'imp_mp',
        state: 'succeeded',
        phase: 'completed',
        sessionId: '22222222-2222-4222-8222-222222222222',
      } satisfies ManagedSessionImport),
    });

    const uploadedSizes = new Map<number, number>();
    let failedPart5Once = false;
    let inFlight = 0;
    let peakConcurrency = 0;

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url, init) => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        try {
          const parsed = new URL(String(url));
          const partNumber = Number(parsed.pathname.split('/').pop());
          const version = parsed.searchParams.get('v');
          if (partNumber === 5 && version === '1' && !failedPart5Once) {
            failedPart5Once = true;
            return new Response(null, { status: 403 });
          }
          const blob = init?.body as Blob;
          uploadedSizes.set(partNumber, blob.size);
          return new Response(null, {
            status: 200,
            headers: { ETag: `"etag-${partNumber}"` },
          });
        } finally {
          inFlight -= 1;
        }
      });

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file,
      clientId: 'client-mp',
      agentId: 'qwen-code',
      signal: new AbortController().signal,
      fetchImpl,
      concurrency: 3,
      now: () => now,
      sleep: NO_SLEEP,
    });

    expect(outcome.status).toBe('succeeded');
    expect(peakConcurrency).toBeLessThanOrEqual(3);
    expect(uploadedSizes.size).toBe(20);
    expect(uploadedSizes.get(1)).toBe(10);
    expect(uploadedSizes.get(20)).toBe(7);
    // Part 5 refreshed after 403, and parts 17..20 fetched via refreshUploadUrls.
    expect(refreshCalls.flat()).toContain(5);
    expect(refreshCalls.flat()).toEqual(
      expect.arrayContaining([17, 18, 19, 20]),
    );
    expect(provider.start).toHaveBeenCalledWith(
      {
        importId: 'imp_mp',
        parts: Array.from({ length: 20 }, (_, i) => ({
          partNumber: i + 1,
          etag: `"etag-${i + 1}"`,
        })),
      },
      expect.anything(),
    );
  });

  it('fails clearly with missing_etag when OSS multipart CORS omits ETag', async () => {
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_no_etag',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'multipart',
          partSizeBytes: 16,
          partCount: 2,
          urls: [1, 2].map((partNumber) => ({
            partNumber,
            url: `https://oss.example.test/p/${partNumber}`,
            method: 'PUT',
            headers: {},
            expiresAt: Date.now() + 600_000,
          })),
        },
      } satisfies ManagedSessionImport),
    });

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(24),
      clientId: 'client-1',
      agentId: 'qwen-code',
      signal: new AbortController().signal,
      fetchImpl,
      sleep: NO_SLEEP,
    });

    expect(outcome).toMatchObject({
      status: 'failed',
      importId: 'imp_no_etag',
      errorCode: 'missing_etag',
    });
  });

  it('aborts upload and calls server cancel when AbortSignal fires', async () => {
    const abort = new AbortController();
    const cancelSpy = vi.fn().mockResolvedValue({
      importId: 'imp_cancel',
      state: 'cancelled',
      phase: 'cancelled',
    });
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_cancel',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'single_put',
          partSizeBytes: 32,
          partCount: 1,
          urls: [
            {
              partNumber: 1,
              url: 'https://oss.example.test/cancel',
              method: 'PUT',
              headers: {},
              expiresAt: Date.now() + 600_000,
            },
          ],
        },
      } satisfies ManagedSessionImport),
      cancel: cancelSpy,
    });

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
          abort.abort();
        }),
    );

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(32),
      clientId: 'client-1',
      agentId: 'qwen-code',
      signal: abort.signal,
      fetchImpl,
      sleep: NO_SLEEP,
    });

    expect(outcome).toEqual({ status: 'cancelled', importId: 'imp_cancel' });
    expect(cancelSpy).toHaveBeenCalledWith(
      'imp_cancel',
      expect.objectContaining({ clientId: 'client-1' }),
    );
  });

  it('classifies server HTTP errors accurately', () => {
    expect(
      classifySessionImportError(
        new JavaManagedAgentHttpError(413, 'import_file_too_large', 'too big'),
      ).code,
    ).toBe('import_file_too_large');
    expect(
      classifySessionImportError(
        new JavaManagedAgentHttpError(
          429,
          'session_import_concurrency_limit',
          'busy',
        ),
      ).code,
    ).toBe('session_import_concurrency_limit');
    expect(
      classifySessionImportError(
        new JavaManagedAgentHttpError(410, 'session_import_expired', 'expired'),
      ).code,
    ).toBe('session_import_expired');
    expect(
      classifySessionImportError(
        new JavaManagedAgentHttpError(409, 'session_import_disabled', 'off'),
      ).code,
    ).toBe('session_import_disabled');
    expect(
      classifySessionImportError(
        new JavaManagedAgentHttpError(
          403,
          'actor_scope_mismatch',
          'wrong tenant',
        ),
      ).code,
    ).toBe('unauthorized');
    expect(
      classifySessionImportError(
        new JavaManagedAgentHttpError(
          403,
          'workspace_forbidden',
          'no workspace access',
        ),
      ).code,
    ).toBe('workspace_forbidden');
    expect(
      classifySessionImportError(
        new JavaManagedAgentHttpError(
          409,
          'workspace_execution_unavailable',
          'external',
        ),
      ).code,
    ).toBe('workspace_execution_unavailable');
  });

  it('maps structured terminal failureCode values returned by server polling', async () => {
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_term_fail',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'single_put',
          partSizeBytes: 32,
          partCount: 1,
          urls: [
            {
              partNumber: 1,
              url: 'https://oss.example.test/term-fail',
              method: 'PUT',
              headers: {},
              expiresAt: Date.now() + 600_000,
            },
          ],
        },
      } satisfies ManagedSessionImport),
      start: vi.fn().mockResolvedValue({
        importId: 'imp_term_fail',
        state: 'running',
        phase: 'queued',
      } satisfies ManagedSessionImport),
      get: vi.fn().mockResolvedValue({
        importId: 'imp_term_fail',
        state: 'failed',
        phase: 'failed',
        failureCode: 'IMPORT_FILE_TOO_LARGE',
        failureMessage: 'Staging object exceeded 1 GiB.',
        diagnostics: [{ line: 1, code: 'SIZE_EXCEEDED', message: 'too big' }],
      } satisfies ManagedSessionImport),
    });

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(16),
      clientId: 'client-1',
      agentId: 'qwen-code',
      signal: new AbortController().signal,
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 200 })),
      sleep: NO_SLEEP,
      pollIntervalMs: 1,
    });

    expect(outcome).toMatchObject({
      status: 'failed',
      importId: 'imp_term_fail',
      errorCode: 'import_file_too_large',
      serverCode: 'IMPORT_FILE_TOO_LARGE',
      diagnostics: [{ line: 1, code: 'SIZE_EXCEEDED', message: 'too big' }],
    });
  });

  it('aborts sibling multipart workers on persistent 403, bounds retries, cancels staging, and emits no post-outcome PUTs or progress', async () => {
    const partSize = 10;
    const partCount = 6;
    const now = 1_000_000;
    const future = now + 900_000;
    const cancelSpy = vi.fn().mockResolvedValue({
      importId: 'imp_p403',
      state: 'cancelled',
      phase: 'cancelled',
    });
    const refreshSpy = vi.fn().mockImplementation(({ partNumbers }) =>
      Promise.resolve({
        mode: 'multipart',
        partSizeBytes: partSize,
        partCount,
        urls: partNumbers.map((num: number) => ({
          partNumber: num,
          url: `https://oss.example.test/p403/${num}?refreshed=1`,
          method: 'PUT' as const,
          headers: {},
          expiresAt: future + 900_000,
        })),
      } satisfies ManagedSessionImportUploadPlan),
    );
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_p403',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'multipart',
          partSizeBytes: partSize,
          partCount,
          urls: Array.from({ length: partCount }, (_, idx) => ({
            partNumber: idx + 1,
            url: `https://oss.example.test/p403/${idx + 1}`,
            method: 'PUT' as const,
            headers: {},
            expiresAt: future,
          })),
        },
      } satisfies ManagedSessionImport),
      refreshUploadUrls: refreshSpy,
      cancel: cancelSpy,
    });

    const putPartsBeforeOutcome: number[] = [];
    const putPartsAfterOutcome: number[] = [];
    const progressAfterOutcome: SessionImportProgressSnapshot[] = [];
    let settled = false;
    let part1Attempts = 0;

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url, init) => {
      const partNumber = Number(new URL(String(url)).pathname.split('/').pop());
      if (settled) {
        putPartsAfterOutcome.push(partNumber);
      } else {
        putPartsBeforeOutcome.push(partNumber);
      }
      if (partNumber === 1) {
        part1Attempts += 1;
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      // Parts 2 and 3 stay in flight until aborted by sibling failure.
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Sibling aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(partSize * partCount),
      clientId: 'client-p403',
      agentId: 'qwen-code',
      signal: new AbortController().signal,
      fetchImpl,
      concurrency: 3,
      now: () => now,
      sleep: NO_SLEEP,
      onProgress: (snapshot) => {
        if (settled) progressAfterOutcome.push(snapshot);
      },
    });
    settled = true;
    await Promise.resolve();

    expect(outcome).toMatchObject({
      status: 'failed',
      importId: 'imp_p403',
      errorCode: 'upload_failed',
    });
    expect(part1Attempts).toBe(3);
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    expect(putPartsBeforeOutcome.every((p) => p <= 3)).toBe(true);
    expect(putPartsAfterOutcome).toEqual([]);
    expect(progressAfterOutcome).toEqual([]);
    expect(provider.start).not.toHaveBeenCalled();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('retries transient 503 failures during multipart upload-urls refresh', async () => {
    const now = 1_000_000;
    const future = now + 900_000;
    let refreshAttempts = 0;
    const refreshSpy = vi.fn().mockImplementation(({ partNumbers }) => {
      refreshAttempts += 1;
      if (refreshAttempts === 1) {
        return Promise.reject(
          new JavaManagedAgentHttpError(503, 'service_unavailable', 'retry'),
        );
      }
      return Promise.resolve({
        mode: 'multipart',
        partSizeBytes: 10,
        partCount: 2,
        urls: partNumbers.map((num: number) => ({
          partNumber: num,
          url: `https://oss.example.test/retry-refresh/${num}`,
          method: 'PUT' as const,
          headers: {},
          expiresAt: future,
        })),
      } satisfies ManagedSessionImportUploadPlan);
    });
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_refresh_retry',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'multipart',
          partSizeBytes: 10,
          partCount: 2,
          urls: [],
        },
      } satisfies ManagedSessionImport),
      refreshUploadUrls: refreshSpy,
      start: vi.fn().mockResolvedValue({
        importId: 'imp_refresh_retry',
        state: 'succeeded',
        phase: 'completed',
        sessionId: '44444444-4444-4444-8444-444444444444',
      } satisfies ManagedSessionImport),
    });

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const part = new URL(String(url)).pathname.split('/').pop();
      return Promise.resolve(
        new Response(null, { status: 200, headers: { ETag: `"e-${part}"` } }),
      );
    });

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(16),
      clientId: 'client-rr',
      agentId: 'qwen-code',
      signal: new AbortController().signal,
      fetchImpl,
      concurrency: 2,
      now: () => now,
      sleep: NO_SLEEP,
    });

    expect(outcome.status).toBe('succeeded');
    expect(refreshAttempts).toBe(2);
  });

  it('aborts in-flight multipart workers cleanly on caller abort without calling start', async () => {
    const abort = new AbortController();
    const cancelSpy = vi.fn().mockResolvedValue({
      importId: 'imp_mp_abort',
      state: 'cancelled',
      phase: 'cancelled',
    });
    const now = 1_000_000;
    const future = now + 900_000;
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_mp_abort',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'multipart',
          partSizeBytes: 10,
          partCount: 4,
          urls: Array.from({ length: 4 }, (_, idx) => ({
            partNumber: idx + 1,
            url: `https://oss.example.test/mp-abort/${idx + 1}`,
            method: 'PUT' as const,
            headers: {},
            expiresAt: future,
          })),
        },
      } satisfies ManagedSessionImport),
      cancel: cancelSpy,
    });

    let startedPuts = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const rejectAbort = () => {
            const err = new Error('Caller aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            rejectAbort();
            return;
          }
          startedPuts += 1;
          init?.signal?.addEventListener('abort', rejectAbort, { once: true });
          if (startedPuts === 2) {
            abort.abort();
          }
        }),
    );

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(40),
      clientId: 'client-mp-abort',
      agentId: 'qwen-code',
      signal: abort.signal,
      fetchImpl,
      concurrency: 3,
      now: () => now,
      sleep: NO_SLEEP,
    });

    expect(outcome).toEqual({ status: 'cancelled', importId: 'imp_mp_abort' });
    expect(provider.start).not.toHaveBeenCalled();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('does not falsely expire single-PUT on client clock skew and refreshes single-PUT URL on 403', async () => {
    const now = 1_000_000;
    const refreshSpy = vi.fn().mockResolvedValue({
      mode: 'single_put',
      partSizeBytes: 32,
      partCount: 1,
      urls: [
        {
          partNumber: 1,
          url: 'https://oss.example.test/single?v=2',
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          expiresAt: now + 600_000,
        },
      ],
    } satisfies ManagedSessionImportUploadPlan);
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_single_refresh',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'single_put',
          partSizeBytes: 32,
          partCount: 1,
          urls: [
            {
              partNumber: 1,
              url: 'https://oss.example.test/single?v=1',
              method: 'PUT',
              headers: { 'Content-Type': 'application/octet-stream' },
              // Client clock is ahead of server-signed expiresAt; PUT must still be attempted.
              expiresAt: now - 1,
            },
          ],
        },
      } satisfies ManagedSessionImport),
      refreshUploadUrls: refreshSpy,
      start: vi.fn().mockResolvedValue({
        importId: 'imp_single_refresh',
        state: 'succeeded',
        phase: 'completed',
        sessionId: '55555555-5555-4555-8555-555555555555',
      } satisfies ManagedSessionImport),
    });

    const fetchedUrls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const target = String(url);
      fetchedUrls.push(target);
      if (target.endsWith('v=1')) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(16),
      clientId: 'client-exp',
      agentId: 'qwen-code',
      signal: new AbortController().signal,
      fetchImpl,
      now: () => now,
      sleep: NO_SLEEP,
    });

    expect(outcome.status).toBe('succeeded');
    expect(fetchedUrls).toEqual([
      'https://oss.example.test/single?v=1',
      'https://oss.example.test/single?v=2',
    ]);
    expect(refreshSpy).toHaveBeenCalledWith(
      { importId: 'imp_single_refresh', partNumbers: [1] },
      expect.objectContaining({ clientId: 'client-exp' }),
    );
    expect(provider.start).toHaveBeenCalledTimes(1);
  });

  it('maps server 410 during single-PUT URL refresh to session_import_expired', async () => {
    const provider = makeProvider({
      create: vi.fn().mockResolvedValue({
        importId: 'imp_single_exp_410',
        state: 'pending',
        phase: 'awaiting_upload',
        upload: {
          mode: 'single_put',
          partSizeBytes: 32,
          partCount: 1,
          urls: [
            {
              partNumber: 1,
              url: 'https://oss.example.test/expired',
              method: 'PUT',
              headers: {},
              expiresAt: Date.now() + 600_000,
            },
          ],
        },
      } satisfies ManagedSessionImport),
      refreshUploadUrls: vi
        .fn()
        .mockRejectedValue(
          new JavaManagedAgentHttpError(
            410,
            'session_import_expired',
            'Upload window expired',
          ),
        ),
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 403 }));

    const outcome = await runManagedSessionImport({
      sessionImports: provider,
      file: makeBlob(16),
      clientId: 'client-exp-410',
      agentId: 'qwen-code',
      signal: new AbortController().signal,
      fetchImpl,
      sleep: NO_SLEEP,
    });

    expect(outcome).toMatchObject({
      status: 'failed',
      importId: 'imp_single_exp_410',
      errorCode: 'session_import_expired',
      serverCode: 'session_import_expired',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(provider.start).not.toHaveBeenCalled();
  });
});
