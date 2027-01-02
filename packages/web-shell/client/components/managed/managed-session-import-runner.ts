/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedSessionImport,
  ManagedSessionImportDiagnostic,
  ManagedSessionImportPhase,
  ManagedSessionImportReportSummary,
  ManagedSessionImportsProvider,
  ManagedSessionImportStartPart,
  ManagedSessionImportUploadUrl,
} from './managed-session-import-types';
import {
  parseSessionImportDiagnostics,
  parseSessionImportReport,
} from './managed-session-import-types';
import { managedRequestId } from './managed-session-storage';

export const SESSION_IMPORT_MAX_BYTES = 1024 * 1024 * 1024;
export const SESSION_IMPORT_SINGLE_PUT_THRESHOLD_BYTES = 64 * 1024 * 1024;
export const SESSION_IMPORT_SOURCE_FORMAT = 'qwen-chat-record-jsonl/1' as const;
export const SESSION_IMPORT_HOT_CONTEXT_MODE =
  'auto_compaction_cutoff' as const;

const DEFAULT_UPLOAD_CONCURRENCY = 3;
const MAX_REFRESH_PART_COUNT = 64;
const MAX_PART_UPLOAD_ATTEMPTS = 3;
const MAX_TRANSIENT_POLL_ERRORS = 3;
const URL_REFRESH_MARGIN_MS = 60_000;
const INITIAL_POLL_MS = 500;
const MAX_POLL_MS = 1_500;
const CANCEL_TIMEOUT_MS = 5_000;

export type SessionImportErrorCode =
  | 'empty_file'
  | 'file_too_large'
  | 'import_file_too_large'
  | 'session_import_disabled'
  | 'session_import_unavailable'
  | 'session_import_concurrency_limit'
  | 'session_import_expired'
  | 'workspace_not_found'
  | 'workspace_forbidden'
  | 'workspace_unavailable'
  | 'workspace_execution_unavailable'
  | 'missing_etag'
  | 'upload_failed'
  | 'unauthorized'
  | 'invalid_request'
  | 'import_failed';

export class ManagedSessionImportRunnerError extends Error {
  readonly code: SessionImportErrorCode;
  readonly status?: number;

  constructor(code: SessionImportErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'ManagedSessionImportRunnerError';
    this.code = code;
    this.status = status;
  }
}

export type SessionImportStage =
  | 'initiating'
  | 'uploading'
  | 'starting'
  | 'processing';

export interface SessionImportProgressSnapshot {
  readonly stage: SessionImportStage;
  readonly importId?: string;
  readonly uploadMode?: 'single_put' | 'multipart';
  readonly uploadedBytes: number;
  readonly totalBytes: number;
  readonly completedParts: number;
  readonly totalParts: number;
  readonly phase?: ManagedSessionImportPhase;
  readonly processedBytes?: number;
  readonly importedTurns?: number;
  readonly totalTurns?: number;
}

export type SessionImportOutcome =
  | {
      readonly status: 'succeeded';
      readonly importId: string;
      readonly sessionId: string;
      readonly report?: ManagedSessionImportReportSummary;
      readonly diagnostics: readonly ManagedSessionImportDiagnostic[];
      readonly raw: ManagedSessionImport;
    }
  | {
      readonly status: 'failed';
      readonly importId?: string;
      readonly errorCode: SessionImportErrorCode;
      readonly serverCode?: string;
      readonly message?: string;
      readonly diagnostics: readonly ManagedSessionImportDiagnostic[];
      readonly raw?: ManagedSessionImport;
    }
  | {
      readonly status: 'cancelled';
      readonly importId?: string;
    };

export interface RunSessionImportOptions {
  readonly sessionImports: ManagedSessionImportsProvider;
  readonly file: Blob & { readonly name?: string; readonly size: number };
  readonly clientId: string;
  readonly agentId: string;
  readonly workspace?: { workspaceId: string; cwdRelative?: string };
  readonly title?: string;
  readonly modelId?: string;
  readonly approvalMode?: 'default' | 'auto-edit' | 'yolo';
  readonly idempotencyKey?: string;
  readonly signal: AbortSignal;
  readonly onProgress?: (snapshot: SessionImportProgressSnapshot) => void;
  readonly fetchImpl?: typeof fetch;
  readonly concurrency?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly pollIntervalMs?: number;
}

export function validateSessionImportFile(
  file: Pick<Blob, 'size'>,
): SessionImportErrorCode | undefined {
  if (!Number.isFinite(file.size) || file.size < 1) return 'empty_file';
  if (file.size > SESSION_IMPORT_MAX_BYTES) return 'file_too_large';
  return undefined;
}

function classifyServerErrorCode(
  rawCode?: string,
  status?: number,
): SessionImportErrorCode {
  const serverCode = rawCode?.trim().toLowerCase();
  if (
    status === 401 ||
    serverCode === 'actor_required' ||
    serverCode === 'actor_scope_mismatch'
  ) {
    return 'unauthorized';
  }
  if (status === 413 || serverCode === 'import_file_too_large') {
    return 'import_file_too_large';
  }
  if (status === 429 || serverCode === 'session_import_concurrency_limit') {
    return 'session_import_concurrency_limit';
  }
  if (status === 410 || serverCode === 'session_import_expired') {
    return 'session_import_expired';
  }
  if (serverCode === 'session_import_disabled') {
    return 'session_import_disabled';
  }
  if (
    status === 503 ||
    serverCode === 'session_import_unavailable' ||
    serverCode === 'import_storage_unavailable'
  ) {
    return 'session_import_unavailable';
  }
  if (serverCode === 'workspace_not_found') {
    return 'workspace_not_found';
  }
  if (status === 403 || serverCode === 'workspace_forbidden') {
    return 'workspace_forbidden';
  }
  if (serverCode === 'workspace_execution_unavailable') {
    return 'workspace_execution_unavailable';
  }
  if (serverCode === 'workspace_unavailable') {
    return 'workspace_unavailable';
  }
  if (status === 400) {
    return 'invalid_request';
  }
  return 'import_failed';
}

export function classifySessionImportError(error: unknown): {
  readonly code: SessionImportErrorCode;
  readonly serverCode?: string;
  readonly message?: string;
} {
  if (error instanceof ManagedSessionImportRunnerError) {
    return {
      code: error.code,
      message: error.message,
    };
  }
  if (error instanceof JavaManagedAgentHttpError) {
    const serverCode = error.code;
    return {
      code: classifyServerErrorCode(serverCode, error.status),
      serverCode,
      message: error.message,
    };
  }
  return {
    code: 'import_failed',
    message: error instanceof Error ? error.message : String(error),
  };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createAbortError(): Error {
  const error = new Error('Session import cancelled.');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function isRetryableUploadStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isTransientPollError(error: unknown): boolean {
  if (error instanceof JavaManagedAgentHttpError) {
    return error.status === 429 || (error.status >= 500 && error.status <= 599);
  }
  return error instanceof TypeError;
}

async function cancelQuietly(
  sessionImports: ManagedSessionImportsProvider,
  importId: string | undefined,
  clientId: string,
): Promise<void> {
  if (!importId) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANCEL_TIMEOUT_MS);
  try {
    await sessionImports.cancel(importId, {
      clientId,
      signal: controller.signal,
    });
  } catch {
    // Best-effort cleanup: server upload TTL and staging GC also reclaim abandoned imports.
  } finally {
    clearTimeout(timer);
  }
}

export async function runManagedSessionImport(
  options: RunSessionImportOptions,
): Promise<SessionImportOutcome> {
  const {
    sessionImports,
    file,
    clientId,
    agentId,
    workspace,
    title,
    modelId,
    approvalMode,
    signal,
    onProgress,
    fetchImpl = (input, init) => globalThis.fetch(input, init),
    concurrency = DEFAULT_UPLOAD_CONCURRENCY,
    now = Date.now,
    sleep = defaultSleep,
    pollIntervalMs,
  } = options;

  const fileError = validateSessionImportFile(file);
  if (fileError) {
    return { status: 'failed', errorCode: fileError, diagnostics: [] };
  }

  let importId: string | undefined;
  let uploadSubmitted = false;
  const totalBytes = file.size;

  try {
    if (signal.aborted) return { status: 'cancelled' };

    onProgress?.({
      stage: 'initiating',
      uploadedBytes: 0,
      totalBytes,
      completedParts: 0,
      totalParts: 1,
    });

    const trimmedTitle = title?.trim();
    const created = await sessionImports.create(
      {
        agentId,
        sourceFormat: SESSION_IMPORT_SOURCE_FORMAT,
        expectedBytes: totalBytes,
        hotContextMode: SESSION_IMPORT_HOT_CONTEXT_MODE,
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        ...(workspace ? { workspace } : {}),
        ...(modelId ? { modelId } : {}),
        ...(approvalMode ? { approvalMode } : {}),
      },
      {
        clientId,
        idempotencyKey: options.idempotencyKey ?? managedRequestId(),
        signal,
      },
    );
    importId = created.importId;

    if (signal.aborted) {
      await cancelQuietly(sessionImports, importId, clientId);
      return { status: 'cancelled', importId };
    }

    let current: ManagedSessionImport = created;

    if (current.phase === 'awaiting_upload') {
      const plan = current.upload;
      if (!plan || plan.partCount < 1) {
        throw new ManagedSessionImportRunnerError(
          'upload_failed',
          'Server did not return an upload plan.',
        );
      }

      const uploadMode = plan.mode;
      const partCount = plan.partCount;
      const partSizeBytes = plan.partSizeBytes;

      onProgress?.({
        stage: 'uploading',
        importId,
        uploadMode,
        uploadedBytes: 0,
        totalBytes,
        completedParts: 0,
        totalParts: partCount,
      });

      const uploadedParts: ManagedSessionImportStartPart[] = [];
      let uploadedBytes = 0;
      let completedParts = 0;

      const refreshUploadUrlsWithRetry = async (
        activeImportId: string,
        partNumbers: number[],
        activeSignal: AbortSignal,
      ) => {
        let lastError: unknown;
        for (
          let attempt = 1;
          attempt <= MAX_PART_UPLOAD_ATTEMPTS;
          attempt += 1
        ) {
          if (activeSignal.aborted) throw createAbortError();
          try {
            return await sessionImports.refreshUploadUrls(
              { importId: activeImportId, partNumbers },
              { clientId, signal: activeSignal },
            );
          } catch (refreshError) {
            if (isAbortError(refreshError, activeSignal)) throw refreshError;
            lastError = refreshError;
            if (
              !isTransientPollError(refreshError) ||
              attempt === MAX_PART_UPLOAD_ATTEMPTS
            ) {
              throw refreshError;
            }
            await sleep(250 * attempt, activeSignal);
          }
        }
        throw lastError;
      };

      if (uploadMode === 'single_put') {
        const entry = plan.urls[0];
        if (!entry) {
          throw new ManagedSessionImportRunnerError(
            'upload_failed',
            'Server did not return a presigned single-PUT upload URL.',
          );
        }
        const activeImportId = importId;
        await uploadSinglePut(
          entry,
          file,
          async () => {
            const refreshed = await refreshUploadUrlsWithRetry(
              activeImportId,
              [1],
              signal,
            );
            const nextEntry = refreshed.urls[0];
            if (!nextEntry) {
              throw new ManagedSessionImportRunnerError(
                'upload_failed',
                'Server did not return a refreshed single-PUT upload URL.',
              );
            }
            return nextEntry;
          },
          fetchImpl,
          sleep,
          signal,
        );
        uploadedBytes = totalBytes;
        completedParts = 1;
        onProgress?.({
          stage: 'uploading',
          importId,
          uploadMode,
          uploadedBytes,
          totalBytes,
          completedParts,
          totalParts: 1,
        });
      } else {
        const urlMap = new Map<number, ManagedSessionImportUploadUrl>();
        for (const entry of plan.urls) {
          urlMap.set(entry.partNumber, entry);
        }

        const uploadAbort = new AbortController();
        const forwardCallerAbort = () => uploadAbort.abort();
        if (signal.aborted) {
          uploadAbort.abort();
        } else {
          signal.addEventListener('abort', forwardCallerAbort, { once: true });
        }
        const uploadSignal = uploadAbort.signal;

        let nextPart = 1;
        let refreshInFlight: Promise<void> | null = null;
        const completedSet = new Set<number>();

        const refreshPartBatchWithRetry = async (
          activeImportId: string,
          batch: number[],
        ): Promise<void> => {
          const refreshed = await refreshUploadUrlsWithRetry(
            activeImportId,
            batch,
            uploadSignal,
          );
          for (const item of refreshed.urls) {
            urlMap.set(item.partNumber, item);
          }
        };

        const ensurePartUrl = async (
          partNumber: number,
          forceRefresh: boolean,
        ): Promise<ManagedSessionImportUploadUrl> => {
          if (forceRefresh) {
            urlMap.delete(partNumber);
          }
          for (let round = 0; round < 2; round += 1) {
            if (uploadSignal.aborted) throw createAbortError();
            const existing = urlMap.get(partNumber);
            if (
              existing &&
              existing.expiresAt - now() > URL_REFRESH_MARGIN_MS
            ) {
              return existing;
            }
            let startedRefresh = false;
            if (!refreshInFlight) {
              startedRefresh = true;
              const batch: number[] = [partNumber];
              for (
                let candidate = partNumber + 1;
                candidate <= partCount && batch.length < MAX_REFRESH_PART_COUNT;
                candidate += 1
              ) {
                if (completedSet.has(candidate)) continue;
                const cached = urlMap.get(candidate);
                if (
                  !cached ||
                  cached.expiresAt - now() <= URL_REFRESH_MARGIN_MS
                ) {
                  batch.push(candidate);
                }
              }
              const activeImportId = importId!;
              refreshInFlight = refreshPartBatchWithRetry(
                activeImportId,
                batch,
              ).finally(() => {
                refreshInFlight = null;
              });
            }
            await refreshInFlight;
            const updated = urlMap.get(partNumber);
            if (updated && updated.expiresAt - now() > URL_REFRESH_MARGIN_MS) {
              return updated;
            }
            if (startedRefresh) {
              break;
            }
          }
          const finalEntry = urlMap.get(partNumber);
          if (finalEntry) return finalEntry;
          throw new ManagedSessionImportRunnerError(
            'upload_failed',
            `Missing presigned URL for part ${partNumber}.`,
          );
        };

        let firstWorkerError: unknown = null;
        let workerFailed = false;
        const workerCount = Math.max(1, Math.min(concurrency, partCount));
        const runWorker = async (): Promise<void> => {
          try {
            while (!uploadSignal.aborted) {
              const partNumber = nextPart;
              if (partNumber > partCount) return;
              nextPart += 1;

              const start = (partNumber - 1) * partSizeBytes;
              const end = Math.min(totalBytes, start + partSizeBytes);
              const chunk = file.slice(start, end);
              const etag = await uploadMultipartChunk(
                partNumber,
                chunk,
                ensurePartUrl,
                fetchImpl,
                sleep,
                uploadSignal,
              );
              if (uploadSignal.aborted) return;
              completedSet.add(partNumber);
              uploadedParts.push({ partNumber, etag });
              uploadedBytes += end - start;
              completedParts += 1;
              onProgress?.({
                stage: 'uploading',
                importId,
                uploadMode,
                uploadedBytes,
                totalBytes,
                completedParts,
                totalParts: partCount,
              });
            }
          } catch (workerError) {
            if (!signal.aborted && !workerFailed) {
              workerFailed = true;
              firstWorkerError = workerError;
              uploadAbort.abort();
            }
          }
        };

        try {
          await Promise.allSettled(
            Array.from({ length: workerCount }, () => runWorker()),
          );
        } finally {
          signal.removeEventListener('abort', forwardCallerAbort);
        }

        if (signal.aborted) {
          await cancelQuietly(sessionImports, importId, clientId);
          return { status: 'cancelled', importId };
        }
        if (workerFailed) {
          throw firstWorkerError;
        }
        uploadedParts.sort((left, right) => left.partNumber - right.partNumber);
      }

      onProgress?.({
        stage: 'starting',
        importId,
        uploadMode,
        uploadedBytes: totalBytes,
        totalBytes,
        completedParts: partCount,
        totalParts: partCount,
      });

      current = await sessionImports.start(
        {
          importId,
          ...(uploadMode === 'multipart' ? { parts: uploadedParts } : {}),
        },
        { clientId, signal },
      );
      uploadSubmitted = true;
    } else {
      uploadSubmitted = true;
    }

    let pollStep = 0;
    let consecutivePollErrors = 0;
    while (current.state === 'pending' || current.state === 'running') {
      onProgress?.({
        stage: 'processing',
        importId,
        uploadedBytes: totalBytes,
        totalBytes,
        completedParts: 1,
        totalParts: 1,
        phase: current.phase,
        processedBytes: current.progress?.processedBytes ?? 0,
        importedTurns: current.progress?.importedTurns,
        totalTurns: current.progress?.totalTurns,
      });

      if (signal.aborted) {
        await cancelQuietly(sessionImports, importId, clientId);
        return { status: 'cancelled', importId };
      }

      const delay =
        pollIntervalMs ??
        Math.min(MAX_POLL_MS, INITIAL_POLL_MS + pollStep * 250);
      pollStep += 1;
      await sleep(delay, signal);

      try {
        current = await sessionImports.get(importId, { clientId, signal });
        consecutivePollErrors = 0;
      } catch (pollError) {
        if (isAbortError(pollError, signal)) {
          await cancelQuietly(sessionImports, importId, clientId);
          return { status: 'cancelled', importId };
        }
        consecutivePollErrors += 1;
        if (
          !isTransientPollError(pollError) ||
          consecutivePollErrors > MAX_TRANSIENT_POLL_ERRORS
        ) {
          throw pollError;
        }
      }
    }

    const reportDiagnostics = Array.isArray(current.report?.['diagnostics'])
      ? (current.report['diagnostics'] as readonly Record<string, unknown>[])
      : [];
    const diagnostics = parseSessionImportDiagnostics([
      ...(current.diagnostics ?? []),
      ...reportDiagnostics,
    ]);
    if (current.state === 'succeeded') {
      if (!current.sessionId) {
        return {
          status: 'failed',
          importId,
          errorCode: 'import_failed',
          message: 'Import succeeded without a session identifier.',
          diagnostics,
          raw: current,
        };
      }
      return {
        status: 'succeeded',
        importId,
        sessionId: current.sessionId,
        report: parseSessionImportReport(current.report, current.progress),
        diagnostics,
        raw: current,
      };
    }

    if (current.state === 'cancelled') {
      return { status: 'cancelled', importId };
    }

    if (current.state === 'expired') {
      return {
        status: 'failed',
        importId,
        errorCode: 'session_import_expired',
        serverCode: current.failureCode ?? 'session_import_expired',
        message: current.failureMessage,
        diagnostics,
        raw: current,
      };
    }

    return {
      status: 'failed',
      importId,
      errorCode: classifyServerErrorCode(current.failureCode),
      serverCode: current.failureCode,
      message: current.failureMessage,
      diagnostics,
      raw: current,
    };
  } catch (error) {
    if (isAbortError(error, signal)) {
      await cancelQuietly(sessionImports, importId, clientId);
      return { status: 'cancelled', importId };
    }
    if (!uploadSubmitted) {
      await cancelQuietly(sessionImports, importId, clientId);
    }
    const classified = classifySessionImportError(error);
    return {
      status: 'failed',
      importId,
      errorCode: classified.code,
      serverCode: classified.serverCode,
      message: classified.message,
      diagnostics: [],
    };
  }
}

async function uploadSinglePut(
  initialEntry: ManagedSessionImportUploadUrl,
  body: Blob,
  refreshSinglePutUrl: () => Promise<ManagedSessionImportUploadUrl>,
  fetchImpl: typeof fetch,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  let entry = initialEntry;
  let forceRefresh = false;
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_PART_UPLOAD_ATTEMPTS; attempt += 1) {
    if (signal.aborted) throw createAbortError();
    if (forceRefresh) {
      entry = await refreshSinglePutUrl();
      forceRefresh = false;
      if (signal.aborted) throw createAbortError();
    }
    try {
      const response = await fetchImpl(entry.url, {
        method: entry.method,
        headers: entry.headers,
        body,
        signal,
      });
      if (response.ok) return;
      if (response.status === 403 && attempt < MAX_PART_UPLOAD_ATTEMPTS) {
        forceRefresh = true;
        await sleep(200 * attempt, signal);
        continue;
      }
      lastError = new ManagedSessionImportRunnerError(
        'upload_failed',
        `Upload failed with HTTP ${response.status}.`,
        response.status,
      );
      if (
        !isRetryableUploadStatus(response.status) ||
        attempt === MAX_PART_UPLOAD_ATTEMPTS
      ) {
        throw lastError;
      }
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      if (
        error instanceof ManagedSessionImportRunnerError &&
        error.status !== undefined &&
        !isRetryableUploadStatus(error.status)
      ) {
        throw error;
      }
      lastError =
        error instanceof ManagedSessionImportRunnerError
          ? error
          : new ManagedSessionImportRunnerError(
              'upload_failed',
              error instanceof Error ? error.message : String(error),
            );
      if (attempt === MAX_PART_UPLOAD_ATTEMPTS) throw lastError;
    }
    await sleep(250 * attempt, signal);
  }
  throw lastError;
}

async function uploadMultipartChunk(
  partNumber: number,
  chunk: Blob,
  ensurePartUrl: (
    partNumber: number,
    forceRefresh: boolean,
  ) => Promise<ManagedSessionImportUploadUrl>,
  fetchImpl: typeof fetch,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<string> {
  let forceRefresh = false;
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_PART_UPLOAD_ATTEMPTS; attempt += 1) {
    if (signal.aborted) throw createAbortError();
    const entry = await ensurePartUrl(partNumber, forceRefresh);
    forceRefresh = false;
    if (signal.aborted) throw createAbortError();
    try {
      const response = await fetchImpl(entry.url, {
        method: entry.method,
        headers: entry.headers,
        body: chunk,
        signal,
      });
      if (response.ok) {
        const etag = response.headers.get('etag')?.trim();
        if (!etag) {
          throw new ManagedSessionImportRunnerError(
            'missing_etag',
            'Object storage response did not expose the ETag header (check bucket CORS Access-Control-Expose-Headers).',
          );
        }
        return etag;
      }
      if (response.status === 403 && attempt < MAX_PART_UPLOAD_ATTEMPTS) {
        forceRefresh = true;
        await sleep(200 * attempt, signal);
        continue;
      }
      lastError = new ManagedSessionImportRunnerError(
        'upload_failed',
        `Part ${partNumber} upload failed with HTTP ${response.status}.`,
        response.status,
      );
      if (
        !isRetryableUploadStatus(response.status) ||
        attempt === MAX_PART_UPLOAD_ATTEMPTS
      ) {
        throw lastError;
      }
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      if (
        error instanceof ManagedSessionImportRunnerError &&
        error.code === 'missing_etag'
      ) {
        throw error;
      }
      if (
        error instanceof ManagedSessionImportRunnerError &&
        error.status !== undefined &&
        !isRetryableUploadStatus(error.status)
      ) {
        throw error;
      }
      lastError =
        error instanceof ManagedSessionImportRunnerError
          ? error
          : new ManagedSessionImportRunnerError(
              'upload_failed',
              error instanceof Error ? error.message : String(error),
            );
      if (attempt === MAX_PART_UPLOAD_ATTEMPTS) throw lastError;
    }
    await sleep(250 * attempt, signal);
  }
  throw lastError;
}
