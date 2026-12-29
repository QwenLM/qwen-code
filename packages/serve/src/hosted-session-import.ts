/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import express from 'express';
import type { Application, Request, Response } from 'express';
import {
  parseBridgeManagedSessionStore,
  type BridgeManagedSessionStore,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  createHttpManagedSessionStores,
  ManagedSessionStoreHttpError,
  type ManagedSessionLifecycleAuthority,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  createInitialHarnessCheckpoint,
  HARNESS_TURN_COMPLETE_BOUNDARY,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  DEFAULT_MAX_IMPORT_LINE_BYTES,
  DEFAULT_MAX_IMPORT_RECORDS,
  MAX_HOT_JOURNAL_BYTES_CAP,
  MAX_HOT_TOOL_RESULT_BYTES,
  ManagedSessionJsonlImportError,
  planManagedSessionJsonlImport,
  type ManagedSessionJsonlImportPlan,
  type SessionImportPriorCounts,
} from '@qwen-code/qwen-code-core/managed-runtime/jsonl-import/managed-session-jsonl-import.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { HOSTED_UUID } from './hosted-file-history.js';
import {
  HOSTED_SESSION_IMPORT_PREFIX,
  hostedHarnessContractMiddleware,
  type HostedHarnessContract,
} from './hosted-harness-contract.js';
import { DEFAULT_HOSTED_HARNESS_MAX_IMPORTS } from './hosted-harness-profile.js';
import { lifecycleAuthority } from './hosted-harness-session/session-http.js';
import {
  createHostedSessionImportByteSource,
  createHostedSessionImportControlClient,
  HostedSessionImportHttpError,
  ImportClaimSupersededError,
  resolveInternalSourceUrl,
  validateImportSourceUrl,
  type HostedSessionImportPhase,
} from './hosted-session-import-client.js';
import { isLoopbackBind } from './loopback-binds.js';
import { sanitizeDaemonLogLine } from './support/utils/stdioHelpers.js';

export { HOSTED_SESSION_IMPORT_PREFIX };

const debugLogger = createDebugLogger('HOSTED_SESSION_IMPORT');

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_DETERMINISTIC_FALLBACK_TIMESTAMP_MS = Date.UTC(2026, 0, 1);
const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;
const MAX_IMPORT_SOURCE_BYTES = 1024 * 1024 * 1024;
const MAX_IMPORT_HOT_TURNS_CAP = 2_000;
const MAX_IMPORT_PUBLIC_BATCH_TURNS_CAP = 500;
const MAX_IMPORT_PUBLIC_BATCH_BYTES_CAP = 16 * 1024 * 1024;
const MAX_IMPORT_TURN_DISPLAY_BYTES_CAP = 16 * 1024 * 1024;
const MAX_COMPLETED_TOMBSTONES = 256;
const MAX_DEFINITION_BYTES = 64 * 1024;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 512;
const MAX_PRIOR_DANGLING_TURNS = 500_000;
const STABLE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const IMPORT_TOKEN_PATTERN = /^[A-Za-z0-9._-]{32,512}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const CANONICAL_INDEX_KEY = /^(?:0|[1-9][0-9]{0,8})$/u;

const START_REQUEST_KEYS = new Set([
  'importId',
  'tenantId',
  'workspaceId',
  'sessionId',
  'claimGeneration',
  'importToken',
  'source',
  'sessionConfig',
  'store',
  'lifecycleAuthority',
  'checkpoint',
  'limits',
]);
const SOURCE_KEYS = new Set([
  'url',
  'internalSourcePath',
  'byteLength',
  'expectedSha256',
]);
const SESSION_CONFIG_KEYS = new Set([
  'cwd',
  'version',
  'overrideTitle',
  'createdAtMs',
  'definition',
]);
const CHECKPOINT_KEYS = new Set([
  'phase',
  'nextPublicBatchIndex',
  'lastPublicSequence',
  'nextHotRecordIndex',
  'journalRevision',
  'priorCounts',
]);
const PRIOR_COUNTS_KEYS = new Set([
  'truncatedDisplayItems',
  'truncatedDisplayTurns',
  'closedDanglingToolCalls',
  'closedDanglingToolCallsByTurn',
]);
const LIMITS_KEYS = new Set([
  'maxLineBytes',
  'maxRecords',
  'hotJournalMaxBytes',
  'hotJournalMaxTurns',
  'publicBatchTurns',
  'publicBatchMaxBytes',
  'maxTurnDisplayBytes',
  'maxHotToolResultBytes',
]);

interface ParsedImportStartRequest {
  readonly importId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly claimGeneration: number;
  readonly importToken?: string;
  readonly source: {
    readonly presignedUrl?: URL;
    readonly internalSourceUrl?: URL;
    readonly byteLength: number;
    readonly expectedSha256?: string;
  };
  readonly sessionConfig: {
    readonly cwd: string;
    readonly version: string;
    readonly overrideTitle?: string;
    readonly createdAtMs?: number;
    readonly definition?: Record<string, unknown>;
  };
  readonly store: BridgeManagedSessionStore;
  readonly lifecycleAuthority?: ManagedSessionLifecycleAuthority;
  readonly checkpoint: {
    readonly nextPublicBatchIndex: number;
    readonly nextHotRecordIndex: number;
    readonly priorCounts?: SessionImportPriorCounts;
  };
  readonly limits: {
    readonly maxLineBytes?: number;
    readonly maxRecords?: number;
    readonly hotJournalMaxBytes?: number;
    readonly hotJournalMaxTurns?: number;
    readonly publicBatchTurns?: number;
    readonly publicBatchMaxBytes?: number;
    readonly maxTurnDisplayBytes?: number;
    readonly maxHotToolResultBytes?: number;
  };
}

class StartRequestValidationError extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'StartRequestValidationError';
  }
}

function asPlainObject(
  value: unknown,
  label: string,
  allowedKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      `${label} must be an object.`,
    );
  }
  const record = value as Record<string, unknown>;
  if (
    allowedKeys !== undefined &&
    Object.keys(record).some((key) => !allowedKeys.has(key))
  ) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      `${label} contains an unsupported field.`,
    );
  }
  return record;
}

function requireBoundedString(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    [...value].some((ch) => ch.charCodeAt(0) < 32)
  ) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      `${label} is invalid.`,
    );
  }
  return value;
}

function optionalNonNegativeInt(
  value: unknown,
  label: string,
  max?: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    (max !== undefined && value > max)
  ) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      max === undefined
        ? `${label} must be a non-negative safe integer.`
        : `${label} must be a non-negative safe integer at most ${max}.`,
    );
  }
  return value;
}

function optionalPositiveInt(
  value: unknown,
  label: string,
  max?: number,
): number | undefined {
  const parsed = optionalNonNegativeInt(value, label, max);
  if (parsed !== undefined && parsed < 1) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      `${label} must be a positive safe integer.`,
    );
  }
  return parsed;
}

function parsePriorCounts(value: unknown): SessionImportPriorCounts {
  const raw = asPlainObject(value, 'checkpoint.priorCounts', PRIOR_COUNTS_KEYS);
  const truncatedDisplayItems = optionalNonNegativeInt(
    raw['truncatedDisplayItems'],
    'checkpoint.priorCounts.truncatedDisplayItems',
  );
  const truncatedDisplayTurns = optionalNonNegativeInt(
    raw['truncatedDisplayTurns'],
    'checkpoint.priorCounts.truncatedDisplayTurns',
  );
  const closedDanglingToolCalls = optionalNonNegativeInt(
    raw['closedDanglingToolCalls'],
    'checkpoint.priorCounts.closedDanglingToolCalls',
  );
  let closedDanglingToolCallsByTurn: Record<number, number> | undefined;
  if (raw['closedDanglingToolCallsByTurn'] !== undefined) {
    const byTurn = asPlainObject(
      raw['closedDanglingToolCallsByTurn'],
      'checkpoint.priorCounts.closedDanglingToolCallsByTurn',
    );
    const keys = Object.keys(byTurn);
    if (keys.length > MAX_PRIOR_DANGLING_TURNS) {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        'checkpoint.priorCounts.closedDanglingToolCallsByTurn exceeds limit.',
      );
    }
    closedDanglingToolCallsByTurn = {};
    for (const key of keys) {
      if (!CANONICAL_INDEX_KEY.test(key)) {
        throw new StartRequestValidationError(
          400,
          'invalid_hosted_session_import',
          'checkpoint.priorCounts.closedDanglingToolCallsByTurn key is invalid.',
        );
      }
      const count = optionalNonNegativeInt(
        byTurn[key],
        `checkpoint.priorCounts.closedDanglingToolCallsByTurn.${key}`,
      );
      if (count !== undefined && count > 0) {
        closedDanglingToolCallsByTurn[Number(key)] = count;
      }
    }
  }
  return {
    ...(truncatedDisplayItems === undefined ? {} : { truncatedDisplayItems }),
    ...(truncatedDisplayTurns === undefined ? {} : { truncatedDisplayTurns }),
    ...(closedDanglingToolCalls === undefined
      ? {}
      : { closedDanglingToolCalls }),
    ...(closedDanglingToolCallsByTurn === undefined
      ? {}
      : { closedDanglingToolCallsByTurn }),
  };
}

function parseStartRequest(
  body: unknown,
  contract: HostedHarnessContract,
  insecureOrigin?: string,
): ParsedImportStartRequest {
  const raw = asPlainObject(body, 'request', START_REQUEST_KEYS);
  const importId = requireBoundedString(raw['importId'], 'importId', 128);
  const tenantId = requireBoundedString(raw['tenantId'], 'tenantId', 128);
  if (!STABLE_ID_PATTERN.test(importId) || !STABLE_ID_PATTERN.test(tenantId)) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      'importId or tenantId is invalid.',
    );
  }
  const workspaceId = requireBoundedString(
    raw['workspaceId'],
    'workspaceId',
    512,
  );
  const sessionId = raw['sessionId'];
  if (typeof sessionId !== 'string' || !HOSTED_UUID.test(sessionId)) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      'sessionId must be an RFC UUID.',
    );
  }
  const claimGeneration = optionalPositiveInt(
    raw['claimGeneration'],
    'claimGeneration',
  );
  if (claimGeneration === undefined) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      'claimGeneration is required.',
    );
  }
  let importToken: string | undefined;
  if (raw['importToken'] !== undefined) {
    if (
      typeof raw['importToken'] !== 'string' ||
      !IMPORT_TOKEN_PATTERN.test(raw['importToken'])
    ) {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        'importToken is invalid.',
      );
    }
    importToken = raw['importToken'];
  }

  let store: BridgeManagedSessionStore;
  try {
    store = parseBridgeManagedSessionStore(raw['store']);
  } catch (cause) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      cause instanceof Error ? cause.message : 'store is invalid.',
    );
  }
  if (store.tenantId !== tenantId || store.workspaceId !== workspaceId) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      'store scope must match tenantId and workspaceId.',
    );
  }
  if (store.writerId !== contract.bootId) {
    throw new StartRequestValidationError(
      409,
      'hosted_harness_generation_mismatch',
      'Hosted Harness process generation changed.',
    );
  }
  const storeUrl = new URL(store.baseUrl);
  if (
    store.allowInsecureHttp === true &&
    !isLoopbackBind(storeUrl.hostname) &&
    storeUrl.origin !== insecureOrigin
  ) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      'store.allowInsecureHttp is permitted only for the configured work origin.',
    );
  }

  let parsedLifecycle: ManagedSessionLifecycleAuthority | undefined;
  try {
    parsedLifecycle = lifecycleAuthority(raw['lifecycleAuthority']);
  } catch {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      'lifecycleAuthority is invalid.',
    );
  }

  const rawSource = asPlainObject(raw['source'], 'source', SOURCE_KEYS);
  const byteLength = optionalNonNegativeInt(
    rawSource['byteLength'],
    'source.byteLength',
    MAX_IMPORT_SOURCE_BYTES,
  );
  if (byteLength === undefined) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      'source.byteLength is required.',
    );
  }
  let presignedUrl: URL | undefined;
  if (rawSource['url'] !== undefined) {
    if (typeof rawSource['url'] !== 'string') {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        'source.url must be a string.',
      );
    }
    try {
      presignedUrl = validateImportSourceUrl(rawSource['url'], insecureOrigin);
    } catch (cause) {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        cause instanceof Error ? cause.message : 'source.url is invalid.',
      );
    }
  }
  let internalSourceUrl: URL | undefined;
  if (rawSource['internalSourcePath'] !== undefined) {
    if (typeof rawSource['internalSourcePath'] !== 'string') {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        'source.internalSourcePath must be a string.',
      );
    }
    try {
      internalSourceUrl = resolveInternalSourceUrl(
        store.baseUrl,
        rawSource['internalSourcePath'],
      );
    } catch (cause) {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        cause instanceof Error
          ? cause.message
          : 'source.internalSourcePath is invalid.',
      );
    }
  }
  if (!presignedUrl && !internalSourceUrl) {
    throw new StartRequestValidationError(
      400,
      'invalid_hosted_session_import',
      'source.url or source.internalSourcePath is required.',
    );
  }
  let expectedSha256: string | undefined;
  if (rawSource['expectedSha256'] !== undefined) {
    if (
      typeof rawSource['expectedSha256'] !== 'string' ||
      !SHA256_PATTERN.test(rawSource['expectedSha256'])
    ) {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        'source.expectedSha256 must be 64 lowercase hex characters.',
      );
    }
    expectedSha256 = rawSource['expectedSha256'];
  }

  const rawSessionConfig = asPlainObject(
    raw['sessionConfig'],
    'sessionConfig',
    SESSION_CONFIG_KEYS,
  );
  const cwd = requireBoundedString(
    rawSessionConfig['cwd'],
    'sessionConfig.cwd',
    4096,
  );
  const version =
    rawSessionConfig['version'] === undefined
      ? 'hosted-harness/1'
      : requireBoundedString(
          rawSessionConfig['version'],
          'sessionConfig.version',
          128,
        );
  const overrideTitle =
    rawSessionConfig['overrideTitle'] === undefined
      ? undefined
      : requireBoundedString(
          rawSessionConfig['overrideTitle'],
          'sessionConfig.overrideTitle',
          1024,
        );
  const createdAtMs = optionalNonNegativeInt(
    rawSessionConfig['createdAtMs'],
    'sessionConfig.createdAtMs',
    MAX_DATE_EPOCH_MS,
  );
  let definition: Record<string, unknown> | undefined;
  if (rawSessionConfig['definition'] !== undefined) {
    definition = asPlainObject(
      rawSessionConfig['definition'],
      'sessionConfig.definition',
    );
    if (
      Buffer.byteLength(JSON.stringify(definition), 'utf8') >
      MAX_DEFINITION_BYTES
    ) {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        'sessionConfig.definition exceeds 64 KiB.',
      );
    }
  }

  let nextPublicBatchIndex = 0;
  let nextHotRecordIndex = 0;
  let priorCounts: SessionImportPriorCounts | undefined;
  if (raw['checkpoint'] !== undefined) {
    const rawCheckpoint = asPlainObject(
      raw['checkpoint'],
      'checkpoint',
      CHECKPOINT_KEYS,
    );
    // phase, lastPublicSequence, and journalRevision are accepted and
    // type-checked for forward compatibility with Phase 3 control-plane
    // checkpoints; resume ordering is driven by nextPublicBatchIndex,
    // nextHotRecordIndex, and the acquired journal head.
    if (
      rawCheckpoint['phase'] !== undefined &&
      typeof rawCheckpoint['phase'] !== 'string'
    ) {
      throw new StartRequestValidationError(
        400,
        'invalid_hosted_session_import',
        'checkpoint.phase must be a string.',
      );
    }
    nextPublicBatchIndex =
      optionalNonNegativeInt(
        rawCheckpoint['nextPublicBatchIndex'],
        'checkpoint.nextPublicBatchIndex',
      ) ?? 0;
    optionalNonNegativeInt(
      rawCheckpoint['lastPublicSequence'],
      'checkpoint.lastPublicSequence',
    );
    nextHotRecordIndex =
      optionalNonNegativeInt(
        rawCheckpoint['nextHotRecordIndex'],
        'checkpoint.nextHotRecordIndex',
      ) ?? 0;
    optionalNonNegativeInt(
      rawCheckpoint['journalRevision'],
      'checkpoint.journalRevision',
    );
    if (rawCheckpoint['priorCounts'] !== undefined) {
      priorCounts = parsePriorCounts(rawCheckpoint['priorCounts']);
    }
  }

  let limits: ParsedImportStartRequest['limits'] = {};
  if (raw['limits'] !== undefined) {
    const rawLimits = asPlainObject(raw['limits'], 'limits', LIMITS_KEYS);
    limits = {
      maxLineBytes: optionalPositiveInt(
        rawLimits['maxLineBytes'],
        'limits.maxLineBytes',
        DEFAULT_MAX_IMPORT_LINE_BYTES,
      ),
      maxRecords: optionalPositiveInt(
        rawLimits['maxRecords'],
        'limits.maxRecords',
        DEFAULT_MAX_IMPORT_RECORDS,
      ),
      hotJournalMaxBytes: optionalPositiveInt(
        rawLimits['hotJournalMaxBytes'],
        'limits.hotJournalMaxBytes',
        MAX_HOT_JOURNAL_BYTES_CAP,
      ),
      hotJournalMaxTurns: optionalPositiveInt(
        rawLimits['hotJournalMaxTurns'],
        'limits.hotJournalMaxTurns',
        MAX_IMPORT_HOT_TURNS_CAP,
      ),
      publicBatchTurns: optionalPositiveInt(
        rawLimits['publicBatchTurns'],
        'limits.publicBatchTurns',
        MAX_IMPORT_PUBLIC_BATCH_TURNS_CAP,
      ),
      publicBatchMaxBytes: optionalPositiveInt(
        rawLimits['publicBatchMaxBytes'],
        'limits.publicBatchMaxBytes',
        MAX_IMPORT_PUBLIC_BATCH_BYTES_CAP,
      ),
      maxTurnDisplayBytes: optionalPositiveInt(
        rawLimits['maxTurnDisplayBytes'],
        'limits.maxTurnDisplayBytes',
        MAX_IMPORT_TURN_DISPLAY_BYTES_CAP,
      ),
      maxHotToolResultBytes: optionalPositiveInt(
        rawLimits['maxHotToolResultBytes'],
        'limits.maxHotToolResultBytes',
        MAX_HOT_TOOL_RESULT_BYTES,
      ),
    };
  }

  return {
    importId,
    tenantId,
    workspaceId,
    sessionId,
    claimGeneration,
    ...(importToken === undefined ? {} : { importToken }),
    source: {
      ...(presignedUrl === undefined ? {} : { presignedUrl }),
      ...(internalSourceUrl === undefined ? {} : { internalSourceUrl }),
      byteLength,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
    },
    sessionConfig: {
      cwd,
      version,
      ...(overrideTitle === undefined ? {} : { overrideTitle }),
      ...(createdAtMs === undefined ? {} : { createdAtMs }),
      ...(definition === undefined ? {} : { definition }),
    },
    store,
    ...(parsedLifecycle === undefined
      ? {}
      : { lifecycleAuthority: parsedLifecycle }),
    checkpoint: {
      nextPublicBatchIndex,
      nextHotRecordIndex,
      ...(priorCounts === undefined ? {} : { priorCounts }),
    },
    limits,
  };
}

function sanitizeErrorMessage(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  return sanitizeDaemonLogLine(raw).slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS);
}

function isWriterFencedError(cause: unknown): boolean {
  if (!(cause instanceof ManagedSessionStoreHttpError)) return false;
  if (cause.status === 403) {
    return cause.remoteCode === 'writer_credential_invalid';
  }
  return (
    cause.status === 409 &&
    (cause.remoteCode === 'managed_session_writer_conflict' ||
      cause.remoteCode === 'harness_placement_changed' ||
      cause.remoteCode === 'harness_placement_released')
  );
}

function safeFailureCode(
  candidate: string | undefined,
  fallback: string,
): string {
  return candidate !== undefined && STABLE_ID_PATTERN.test(candidate)
    ? candidate
    : fallback;
}

function isRetryableHttpStatus(status: number): boolean {
  return (
    status < 400 ||
    status === 408 ||
    status === 409 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

function classifyFailureCode(cause: unknown): {
  readonly failureCode: string;
  readonly retryable: boolean;
} {
  if (cause instanceof ManagedSessionJsonlImportError) {
    return { failureCode: cause.code, retryable: false };
  }
  if (cause instanceof HostedSessionImportHttpError) {
    return {
      failureCode: safeFailureCode(
        cause.remoteCode,
        'hosted_session_import_http_error',
      ),
      retryable: isRetryableHttpStatus(cause.status),
    };
  }
  if (cause instanceof ManagedSessionStoreHttpError) {
    return {
      failureCode: safeFailureCode(
        cause.remoteCode,
        'managed_session_store_error',
      ),
      retryable: isRetryableHttpStatus(cause.status),
    };
  }
  return { failureCode: 'hosted_session_import_failed', retryable: true };
}

function recordEventId(record: ChatRecord): string | undefined {
  if (record.type === 'system') {
    if (record.subtype === 'turn_result') {
      const payload = record.systemPayload as
        | { promptId?: unknown }
        | undefined;
      return typeof payload?.promptId === 'string'
        ? `turn:${payload.promptId}`
        : undefined;
    }
    if (record.subtype === 'chat_compression') {
      return `compaction:${record.uuid}`;
    }
    if (record.subtype === 'custom_title') {
      return undefined;
    }
  }
  return `message:${record.uuid}`;
}

function extractRecordPromptId(record: ChatRecord): string | null {
  if (record.type === 'system' && record.subtype === 'turn_result') {
    const payload = record.systemPayload as { promptId?: unknown } | undefined;
    if (typeof payload?.promptId === 'string' && payload.promptId.length > 0) {
      return payload.promptId;
    }
  }
  return typeof record.daemonPromptId === 'string' &&
    record.daemonPromptId.length > 0
    ? record.daemonPromptId
    : null;
}

export interface HostedSessionImportOptions {
  readonly maxConcurrentImports?: number;
  readonly insecureOrigin?: string;
  readonly heartbeatIntervalMs?: number;
  readonly fetchFn?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly retryDelayMs?: number;
}

export interface HostedSessionImportController {
  readonly close: () => Promise<void>;
  /** How many more session imports this Harness would admit now. */
  readonly freeSlots: () => number;
  readonly activeCount: () => number;
}

interface ActiveImportJob {
  readonly scopeKey: string;
  readonly claimGeneration: number;
  readonly abort: AbortController;
  readonly markShutdown: () => void;
  readonly markSuperseded: () => void;
  readonly done: Promise<void>;
}

function importScopeKey(request: {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly importId: string;
}): string {
  return JSON.stringify([
    request.tenantId,
    request.workspaceId,
    request.sessionId,
    request.importId,
  ]);
}

export function registerHostedSessionImport(
  app: Application,
  contract: HostedHarnessContract,
  lifecycle: { accepting: () => boolean; beginOperation?: () => () => void },
  options: HostedSessionImportOptions = {},
): HostedSessionImportController {
  const maxConcurrentImports =
    options.maxConcurrentImports ?? DEFAULT_HOSTED_HARNESS_MAX_IMPORTS;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const activeJobs = new Map<string, ActiveImportJob>();
  const activeDistinctScopes = (): number =>
    new Set([...activeJobs.values()].map((job) => job.scopeKey)).size;
  // Bounded FIFO tombstones prevent a post-completion redelivery of the same
  // (scope, claimGeneration) from reopening the sealed session.
  const completedGenerations = new Map<string, number>();
  let closed = false;

  const recordCompletedGeneration = (
    scopeKey: string,
    claimGeneration: number,
  ): void => {
    const existing = completedGenerations.get(scopeKey);
    if (existing !== undefined && existing >= claimGeneration) return;
    completedGenerations.delete(scopeKey);
    completedGenerations.set(scopeKey, claimGeneration);
    while (completedGenerations.size > MAX_COMPLETED_TOMBSTONES) {
      const oldest = completedGenerations.keys().next().value;
      if (oldest === undefined) break;
      completedGenerations.delete(oldest);
    }
  };

  const runImportJob = async (
    request: ParsedImportStartRequest,
    abort: AbortController,
    getStopReason: () => 'cancelled' | 'superseded' | 'shutdown' | undefined,
    setStopReason: (reason: 'cancelled' | 'superseded' | 'shutdown') => void,
    waitForSuperseded?: Promise<void>,
  ): Promise<void> => {
    if (waitForSuperseded) {
      await waitForSuperseded.catch(() => undefined);
      if (abort.signal.aborted) return;
    }
    const controlClient = createHostedSessionImportControlClient({
      baseUrl: request.store.baseUrl,
      importId: request.importId,
      tenantId: request.tenantId,
      importToken: request.importToken,
      writerToken: request.store.writerToken,
      fetchFn: options.fetchFn,
      requestTimeoutMs: options.requestTimeoutMs,
      retryDelayMs: options.retryDelayMs,
    });

    const byteSource = createHostedSessionImportByteSource({
      presignedUrl: request.source.presignedUrl,
      internalSourceUrl: request.source.internalSourceUrl,
      byteLength: request.source.byteLength,
      tenantId: request.tenantId,
      claimGeneration: request.claimGeneration,
      importToken: request.importToken,
      writerToken: request.store.writerToken,
      signal: abort.signal,
      fetchFn: options.fetchFn,
      requestTimeoutMs: options.requestTimeoutMs,
      retryDelayMs: options.retryDelayMs,
    });

    let phase: HostedSessionImportPhase = 'INDEXING';
    let processedBytes = 0;
    let totalBytes = request.source.byteLength;
    let importedTurns = 0;
    let totalTurns: number | undefined;
    let nextHotRecordIndex = request.checkpoint.nextHotRecordIndex;

    let heartbeatInFlight: Promise<void> | undefined;
    let heartbeatStopped = false;

    const sendHeartbeat = (): Promise<void> => {
      if (heartbeatStopped || abort.signal.aborted) {
        return Promise.resolve();
      }
      if (heartbeatInFlight) {
        return heartbeatInFlight;
      }
      heartbeatInFlight = controlClient
        .heartbeat(
          {
            workspaceId: request.workspaceId,
            claimGeneration: request.claimGeneration,
            phase,
            processedBytes,
            totalBytes,
            ...(totalTurns === undefined ? {} : { importedTurns, totalTurns }),
            ...(phase === 'INGESTING_JOURNAL' || phase === 'FINALIZING'
              ? { nextHotRecordIndex }
              : {}),
          },
          abort.signal,
        )
        .then((reply) => {
          if (reply.cancelled) {
            setStopReason('cancelled');
            abort.abort(new Error('Session import cancelled.'));
          }
        })
        .catch((error: unknown) => {
          if (error instanceof ImportClaimSupersededError) {
            setStopReason('superseded');
            abort.abort(error);
            return;
          }
          if (!abort.signal.aborted) {
            debugLogger.warn(
              `Session import ${request.importId} heartbeat failed: ${sanitizeErrorMessage(error)}`,
            );
          }
        })
        .finally(() => {
          heartbeatInFlight = undefined;
        });
      return heartbeatInFlight;
    };

    const heartbeatTimer = setInterval(() => {
      void sendHeartbeat();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();

    const stopHeartbeat = async (): Promise<void> => {
      heartbeatStopped = true;
      clearInterval(heartbeatTimer);
      await heartbeatInFlight?.catch(() => undefined);
    };

    let plan: ManagedSessionJsonlImportPlan | undefined;
    let stores: ReturnType<typeof createHttpManagedSessionStores> | undefined;
    let managed: ManagedSession | undefined;
    let managedCloseAttempted = false;

    try {
      plan = await planManagedSessionJsonlImport(byteSource, {
        targetSessionId: request.sessionId,
        cwd: request.sessionConfig.cwd,
        version: request.sessionConfig.version,
        overrideTitle: request.sessionConfig.overrideTitle,
        expectedSha256: request.source.expectedSha256,
        fallbackTimestampMs:
          request.sessionConfig.createdAtMs ??
          DEFAULT_DETERMINISTIC_FALLBACK_TIMESTAMP_MS,
        ...request.limits,
        signal: abort.signal,
        onIndexProgress: ({ processedBytes: bytes }) => {
          processedBytes = bytes;
        },
      });
      abort.signal.throwIfAborted();

      processedBytes = plan.totalBytes;
      totalBytes = plan.totalBytes;
      totalTurns = plan.totalTurns;

      const startBatchIndex = Math.min(
        request.checkpoint.nextPublicBatchIndex,
        plan.publicBatchCount,
      );
      if (startBatchIndex < plan.publicBatchCount) {
        phase = 'INGESTING_PUBLIC';
        void sendHeartbeat();
        for await (const batch of plan.streamPublicBatches({
          startBatchIndex,
          signal: abort.signal,
        })) {
          abort.signal.throwIfAborted();
          await controlClient.submitPublicBatch(
            {
              workspaceId: request.workspaceId,
              claimGeneration: request.claimGeneration,
              ...batch,
            },
            abort.signal,
          );
          if (batch.turns.length > 0) {
            importedTurns = batch.turns[batch.turns.length - 1]!.turnIndex + 1;
          }
        }
      }
      importedTurns = plan.totalTurns;
      abort.signal.throwIfAborted();

      phase = 'INGESTING_JOURNAL';
      void sendHeartbeat();

      const sessionKey = {
        tenantId: request.tenantId,
        workspaceId: request.workspaceId,
        sessionId: request.sessionId,
      };
      stores = createHttpManagedSessionStores({
        baseUrl: request.store.baseUrl,
        sessionKey,
        writerId: request.store.writerId,
        leaseDurationMs: request.store.leaseDurationMs,
        ...(request.store.writerToken === undefined
          ? {}
          : { writerToken: request.store.writerToken }),
        ...(request.store.allowInsecureHttp === undefined
          ? {}
          : { allowInsecureHttp: request.store.allowInsecureHttp }),
        ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
        ...(options.requestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: options.requestTimeoutMs }),
      });
      if (request.lifecycleAuthority) {
        stores.setLifecycleAuthority(request.lifecycleAuthority);
      }

      const definitionPayload = {
        ...(request.sessionConfig.definition ?? {}),
        engine: 'managed',
        sessionId: request.sessionId,
      };
      const definitionRef = await stores.resourceStore.publish(
        'managed-definition',
        Buffer.from(JSON.stringify(definitionPayload), 'utf8'),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: request.sessionConfig.cwd }), 'utf8'),
      );
      abort.signal.throwIfAborted();

      managed = await openManagedSession({
        runtimeBaseDir: request.sessionConfig.cwd,
        transcriptPath: '',
        sessionId: request.sessionId,
        sessionKey,
        cwd: request.sessionConfig.cwd,
        version: request.sessionConfig.version,
        workerId: contract.bootId,
        activationLeaseDurationMs: request.store.leaseDurationMs,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: {
          definitionRef,
          rootSnapshotRef,
          createdBy: 'hosted-harness-session-import',
        },
      });
      abort.signal.throwIfAborted();

      const committedEventIds = new Set<string>();
      let hasCommittedTitle = false;
      let lastHotPromptId: string | null = null;
      let lastContentSequence = 0;

      if (managed.authority.committedSequence > 0) {
        const existingEvents = managed.authority.eventsInSequenceRange(
          1,
          managed.authority.committedSequence,
        );
        for (const event of existingEvents) {
          committedEventIds.add(event.eventId);
          if (
            event.kind === 'domain.committed' &&
            event.payload['domain'] === 'session_metadata'
          ) {
            hasCommittedTitle = true;
          }
          if (event.kind === 'turn.settled') {
            const turnId = event.payload['turnId'];
            if (typeof turnId === 'string' && turnId.length > 0) {
              lastHotPromptId = turnId;
            }
          }
          if (
            event.kind === 'message.committed' ||
            event.kind === 'context.compacted' ||
            event.kind === 'turn.settled' ||
            event.kind === 'domain.committed'
          ) {
            lastContentSequence = Math.max(lastContentSequence, event.sequence);
          }
        }
      }

      for await (const { recordIndex, record } of plan.streamHotJournalRecords({
        startRecordIndex: request.checkpoint.nextHotRecordIndex,
        signal: abort.signal,
      })) {
        abort.signal.throwIfAborted();
        const promptId = extractRecordPromptId(record);
        if (promptId !== null) {
          lastHotPromptId = promptId;
        }
        const alreadyCommitted =
          record.type === 'system' && record.subtype === 'custom_title'
            ? hasCommittedTitle
            : (() => {
                const eventId = recordEventId(record);
                return eventId !== undefined && committedEventIds.has(eventId);
              })();
        if (!alreadyCommitted) {
          await managed.sink.write(record);
          const eventId = recordEventId(record);
          if (eventId !== undefined) {
            committedEventIds.add(eventId);
          } else if (
            record.type === 'system' &&
            record.subtype === 'custom_title'
          ) {
            hasCommittedTitle = true;
          }
          lastContentSequence = Math.max(
            lastContentSequence,
            managed.authority.committedSequence,
          );
        }
        nextHotRecordIndex = recordIndex + 1;
      }

      abort.signal.throwIfAborted();
      const latestCheckpoint = managed.authority.latestCheckpoint;
      const needsTipCheckpoint =
        latestCheckpoint === undefined ||
        latestCheckpoint.coveredSequence < lastContentSequence;
      if (needsTipCheckpoint) {
        const header = managed.authority.sessionHeader;
        const coveredSequence = managed.authority.committedSequence;
        const checkpoint = createInitialHarnessCheckpoint({
          sessionKey: header.sessionKey,
          checkpointId: `ckpt-${coveredSequence + 1}`,
          coveredSequence,
          activationId: managed.activation.activationId,
          turnId: lastHotPromptId,
          promptId: lastHotPromptId,
          definitionRevision: header.definitionRef.resourceId,
          configRevision: header.rootSnapshotRef.resourceId,
          inputDigest: header.definitionRef.digest,
          previousCheckpointId: latestCheckpoint?.checkpointId ?? null,
        });
        await managed.authority.commitCheckpoint(
          (assignedState, assignedCovered) => ({
            operation: 'commitCheckpoint',
            commandId: `import:checkpoint:${request.sessionId}:${assignedCovered}`,
            sessionKey: header.sessionKey,
            contentDigest: createHash('sha256')
              .update(assignedState)
              .digest('hex'),
          }),
          {
            state: checkpoint,
            boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
          },
          { class: 'harness', activation: managed.activation },
        );
      }

      managedCloseAttempted = true;
      await managed.close();
      const { committedSequence } = managed.authority;
      const { committedPrefixHash } = managed.authority.commitProof;

      abort.signal.throwIfAborted();
      phase = 'FINALIZING';
      const report = plan.buildReport(
        startBatchIndex > 0 ? request.checkpoint.priorCounts : undefined,
      );
      await controlClient.complete(
        {
          workspaceId: request.workspaceId,
          claimGeneration: request.claimGeneration,
          sourceSha256: plan.sourceSha256,
          totalBytes: plan.totalBytes,
          resolvedTitle: plan.resolvedTitle,
          resolvedTitleSource: plan.resolvedTitleSource,
          totalTurns: plan.totalTurns,
          hotStartTurnIndex: plan.hotStartTurnIndex,
          hotBoundaryKind: plan.hotBoundaryKind,
          committedSequence,
          committedPrefixHash,
          report,
        },
        abort.signal,
      );
      recordCompletedGeneration(
        importScopeKey(request),
        request.claimGeneration,
      );
    } catch (error) {
      await stopHeartbeat();
      const stopReason = getStopReason();
      if (managed && !managedCloseAttempted) {
        managedCloseAttempted = true;
        if (
          stopReason === 'superseded' ||
          stopReason === 'shutdown' ||
          error instanceof ImportClaimSupersededError ||
          isWriterFencedError(error)
        ) {
          await managed.stopRenewal().catch(() => undefined);
          await stores?.stopLocal().catch(() => undefined);
        } else {
          await managed.close().catch(async () => {
            await managed?.stopRenewal().catch(() => undefined);
            await stores?.stopLocal().catch(() => undefined);
          });
        }
      } else if (managed) {
        await managed.stopRenewal().catch(() => undefined);
        await stores?.stopLocal().catch(() => undefined);
      } else if (stores) {
        await stores.stopLocal().catch(() => undefined);
      }

      if (
        error instanceof ImportClaimSupersededError ||
        stopReason === 'superseded' ||
        stopReason === 'cancelled' ||
        stopReason === 'shutdown' ||
        abort.signal.aborted
      ) {
        return;
      }

      const { failureCode, retryable } = classifyFailureCode(error);
      const message = sanitizeErrorMessage(error);
      debugLogger.warn(
        `Session import ${request.importId} failed (${failureCode}, retryable=${retryable}): ${message}`,
      );
      await controlClient
        .fail(
          {
            workspaceId: request.workspaceId,
            claimGeneration: request.claimGeneration,
            failureCode,
            message,
            retryable,
          },
          abort.signal,
        )
        .catch((reportError: unknown) => {
          if (!(reportError instanceof ImportClaimSupersededError)) {
            debugLogger.warn(
              `Session import ${request.importId} failure callback failed: ${sanitizeErrorMessage(reportError)}`,
            );
          }
        });
    } finally {
      await stopHeartbeat();
      await plan?.close().catch(() => undefined);
    }
  };

  app.use(
    HOSTED_SESSION_IMPORT_PREFIX,
    hostedHarnessContractMiddleware(contract),
  );
  app.post(
    `${HOSTED_SESSION_IMPORT_PREFIX}/start`,
    express.json({ limit: '128kb' }),
    (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      let parsed: ParsedImportStartRequest;
      try {
        parsed = parseStartRequest(req.body, contract, options.insecureOrigin);
      } catch (error) {
        if (error instanceof StartRequestValidationError) {
          res.status(error.status).json({
            code: error.code,
            error: error.message,
          });
          return;
        }
        res.status(400).json({ code: 'invalid_hosted_session_import' });
        return;
      }

      const scopeKey = importScopeKey(parsed);
      const jobKey = `${scopeKey}:${parsed.claimGeneration}`;
      const completedGeneration = completedGenerations.get(scopeKey);
      if (completedGeneration !== undefined) {
        if (parsed.claimGeneration < completedGeneration) {
          res.status(409).json({ code: 'import_claim_superseded' });
          return;
        }
        if (parsed.claimGeneration === completedGeneration) {
          res.status(202).json({
            accepted: true,
            importId: parsed.importId,
            claimGeneration: parsed.claimGeneration,
            deduplicated: true,
          });
          return;
        }
      }
      const sameImportJobs = [...activeJobs.values()].filter(
        (job) => job.scopeKey === scopeKey,
      );
      if (
        sameImportJobs.some(
          (job) => job.claimGeneration > parsed.claimGeneration,
        )
      ) {
        res.status(409).json({ code: 'import_claim_superseded' });
        return;
      }
      if (activeJobs.has(jobKey)) {
        res.status(202).json({
          accepted: true,
          importId: parsed.importId,
          claimGeneration: parsed.claimGeneration,
          deduplicated: true,
        });
        return;
      }
      if (closed || !lifecycle.accepting()) {
        res.status(409).json({ code: 'hosted_harness_quiescing' });
        return;
      }
      if (
        sameImportJobs.length === 0 &&
        activeDistinctScopes() >= maxConcurrentImports
      ) {
        res.status(503).json({ code: 'hosted_session_import_busy' });
        return;
      }
      for (const prior of sameImportJobs) {
        prior.markSuperseded();
        prior.abort.abort(new ImportClaimSupersededError());
      }
      const waitForSuperseded =
        sameImportJobs.length > 0
          ? Promise.allSettled(sameImportJobs.map((job) => job.done)).then(
              () => undefined,
            )
          : undefined;

      const abort = new AbortController();
      let stopReason: 'cancelled' | 'superseded' | 'shutdown' | undefined;
      const finishOperation = lifecycle.beginOperation?.();
      const done = runImportJob(
        parsed,
        abort,
        () => stopReason,
        (reason) => {
          stopReason ??= reason;
        },
        waitForSuperseded,
      ).finally(() => {
        activeJobs.delete(jobKey);
        finishOperation?.();
      });
      activeJobs.set(jobKey, {
        scopeKey,
        claimGeneration: parsed.claimGeneration,
        abort,
        markShutdown: () => {
          stopReason ??= 'shutdown';
        },
        markSuperseded: () => {
          stopReason ??= 'superseded';
        },
        done,
      });

      res.status(202).json({
        accepted: true,
        importId: parsed.importId,
        claimGeneration: parsed.claimGeneration,
      });
    },
  );

  const freeSlots = (): number =>
    closed || !lifecycle.accepting()
      ? 0
      : Math.max(0, maxConcurrentImports - activeDistinctScopes());

  const close = async (): Promise<void> => {
    closed = true;
    const jobs = [...activeJobs.values()];
    for (const job of jobs) {
      job.markShutdown();
      job.abort.abort(new Error('Hosted Harness shutting down.'));
    }
    await Promise.allSettled(jobs.map((job) => job.done));
  };

  return {
    close,
    freeSlots,
    activeCount: () => activeJobs.size,
  };
}
