/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import type { Attributes, Context, Link, SpanKind } from '@opentelemetry/api';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  ParentBasedSampler,
  SamplingDecision,
  TraceIdRatioBasedSampler,
  type ReadableSpan,
  type Sampler,
  type SamplingResult,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import { SPAN_LLM_REQUEST } from './constants.js';
import {
  managedModelTelemetryKey,
  type OtelLlmRequestOutcome,
  type OtelLlmRequestRecord,
  type OtelLlmRequestSource,
} from './request-telemetry-aggregation.js';
import {
  countLocalSessionLlmRecordLines,
  isSafeSessionTelemetryId,
  MAX_SESSION_RECORDS_ON_DISK,
  readLocalSessionLlmRecords,
  resolveSessionTelemetryFilePath,
} from './local-session-llm-store.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { openNoFollowWrite } from '../utils/no-follow-open.js';
import { getLocalLlmSpanIdentity } from './local-span-identity.js';

const debugLogger = createDebugLogger('LOCAL_SESSION_OTEL');

const COMPACTION_TRIGGER_RECORDS = 1_200;
const COMPACTION_TRIGGER_BYTES_RATIO = 1.25;
const MAX_SESSION_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PERSISTED_STRING_LENGTH = 512;
const MAX_PERSISTED_MODEL_LENGTH = 1024;
const COMPACTION_TEMP_MARKER = '.jsonl.tmp.';
const COMPACTION_TEMP_SUFFIX_PATTERN = /^\d+\.\d+\.\d+$/;
const ORPHAN_TEMP_MIN_AGE_MS = 60 * 60 * 1_000;
const MAX_TRACKED_SESSIONS = 256;

function buildCompactionTempFileName(
  sessionId: string,
  pid: number,
  timestampMs: number,
  seq: number,
): string {
  return `${sessionId}${COMPACTION_TEMP_MARKER}${pid}.${timestampMs}.${seq}`;
}

function isOrphanCompactionTempFile(entryName: string): boolean {
  const markerIndex = entryName.lastIndexOf(COMPACTION_TEMP_MARKER);
  if (markerIndex <= 0) return false;
  const sessionId = entryName.slice(0, markerIndex);
  const suffix = entryName.slice(markerIndex + COMPACTION_TEMP_MARKER.length);
  return (
    isSafeSessionTelemetryId(sessionId) &&
    COMPACTION_TEMP_SUFFIX_PATTERN.test(suffix)
  );
}

function hrTimeToMs(hrTime: [number, number]): number {
  return Math.round(hrTime[0] * 1_000 + hrTime[1] / 1_000_000);
}

function readStringAttr(attrs: Attributes, key: string): string | undefined {
  const value = attrs[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readIdentityString(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function capPersistedString(
  value: string | undefined,
  maxLength: number,
): string | undefined {
  if (!value) return undefined;
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function readNonNegativeNumberAttr(
  attrs: Attributes,
  key: string,
): number | undefined {
  const value = attrs[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function readPositiveSafeIntAttr(
  attrs: Attributes,
  key: string,
): number | undefined {
  const value = attrs[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function resolveRequestSource(
  attrs: Attributes,
  identitySource?: string,
  subagentName?: string,
): OtelLlmRequestSource {
  const explicit =
    readIdentityString(identitySource) ??
    readStringAttr(attrs, 'llm_request.source');
  if (explicit === 'compression' || explicit === 'hook') {
    return explicit;
  }
  if (
    subagentName !== undefined ||
    readStringAttr(attrs, 'llm_request.context') === 'subagent'
  ) {
    return 'subagent';
  }
  if (explicit === 'main' || explicit === 'subagent' || explicit === 'other') {
    return explicit;
  }
  const context = readStringAttr(attrs, 'llm_request.context');
  if (context === 'interaction') return 'main';
  return 'other';
}

function resolveRequestOutcome(
  attrs: Attributes,
  identityCancelled?: boolean,
  interrupted?: boolean,
): OtelLlmRequestOutcome {
  if (identityCancelled === true) return 'cancelled';
  if (interrupted ?? attrs['stream.interrupted'] === true) return 'interrupted';
  if (attrs['success'] === true) return 'success';
  if (identityCancelled === false) return 'error';
  if (readStringAttr(attrs, 'failure_reason') === 'cancelled') {
    return 'cancelled';
  }
  return 'error';
}

export function spanToOtelLlmRequestRecord(
  span: ReadableSpan,
): OtelLlmRequestRecord | undefined {
  if (span.name !== SPAN_LLM_REQUEST) {
    return undefined;
  }
  const attrs = span.attributes;
  if (attrs['qwen-code.side_query'] === true) {
    return undefined;
  }
  const identity = getLocalLlmSpanIdentity(span);
  const sessionId =
    readIdentityString(identity?.sessionId) ??
    readStringAttr(attrs, 'session.id') ??
    readStringAttr(attrs, 'gen_ai.conversation.id');
  if (!sessionId || !isSafeSessionTelemetryId(sessionId)) {
    return undefined;
  }

  const spanCtx = span.spanContext();
  const executionId = (
    readIdentityString(identity?.executionId) ??
    readStringAttr(attrs, 'execution_id') ??
    `${spanCtx.traceId}:${spanCtx.spanId}`
  ).slice(0, MAX_PERSISTED_STRING_LENGTH);
  const requestModel =
    readIdentityString(identity?.model) ??
    readStringAttr(attrs, 'gen_ai.request.model');
  const model =
    capPersistedString(
      readIdentityString(identity?.responseModel) ??
        readStringAttr(attrs, 'gen_ai.response.model') ??
        requestModel,
      MAX_PERSISTED_MODEL_LENGTH,
    ) ?? 'unknown';
  const startedAt = hrTimeToMs(span.startTime);
  const endedAt = Math.max(startedAt, hrTimeToMs(span.endTime));
  const durationMs =
    readNonNegativeNumberAttr(attrs, 'duration_ms') ??
    Math.max(0, endedAt - startedAt);
  const promptId = capPersistedString(
    readIdentityString(identity?.promptId) ??
      readStringAttr(attrs, 'qwen-code.prompt_id'),
    MAX_PERSISTED_STRING_LENGTH,
  );
  const subagentName = capPersistedString(
    readIdentityString(identity?.subagentName) ??
      readStringAttr(attrs, 'subagent_name'),
    MAX_PERSISTED_STRING_LENGTH,
  );
  const ttftMs = readNonNegativeNumberAttr(attrs, 'ttft_ms');
  const generationMs = readNonNegativeNumberAttr(attrs, 'generation_ms');
  const firstVisibleOffsetMs = readNonNegativeNumberAttr(
    attrs,
    'first_visible_offset_ms',
  );
  const attempt = readPositiveSafeIntAttr(attrs, 'attempt');
  const inputTokens = readNonNegativeNumberAttr(
    attrs,
    'gen_ai.usage.input_tokens',
  );
  const outputTokens = readNonNegativeNumberAttr(
    attrs,
    'gen_ai.usage.output_tokens',
  );
  const candidatesTokens = readNonNegativeNumberAttr(
    attrs,
    'candidates_token_count',
  );
  const cachedTokens = readNonNegativeNumberAttr(
    attrs,
    'gen_ai.usage.cache_read.input_tokens',
  );
  const thoughtsTokens = readNonNegativeNumberAttr(
    attrs,
    'thoughts_token_count',
  );
  const errorStatusCode = readPositiveSafeIntAttr(attrs, 'error_status_code');
  const outcome = resolveRequestOutcome(
    attrs,
    identity?.cancelled,
    identity?.interrupted,
  );
  const isInterrupted = outcome === 'interrupted';
  const rawErrorType = isInterrupted
    ? undefined
    : readIdentityString(identity?.errorType)?.trim();
  const attributeErrorType = isInterrupted
    ? undefined
    : (readStringAttr(attrs, 'error_type') ??
      readStringAttr(attrs, 'error.type'));
  const errorType = capPersistedString(
    rawErrorType ?? attributeErrorType,
    MAX_PERSISTED_STRING_LENGTH,
  );
  const failureReason = capPersistedString(
    isInterrupted
      ? undefined
      : (readIdentityString(identity?.failureReason) ??
          readStringAttr(attrs, 'failure_reason')),
    MAX_PERSISTED_STRING_LENGTH,
  );

  return {
    v: 1,
    executionId,
    sessionId,
    ...(promptId ? { promptId } : {}),
    source: resolveRequestSource(attrs, identity?.source, subagentName),
    ...(subagentName ? { subagentName } : {}),
    model,
    ...(requestModel && requestModel !== model
      ? { modelKey: managedModelTelemetryKey(requestModel) }
      : {}),
    startedAt,
    at: endedAt,
    durationMs,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(generationMs !== undefined ? { generationMs } : {}),
    ...(firstVisibleOffsetMs !== undefined ? { firstVisibleOffsetMs } : {}),
    ...(attrs['timing_excluded'] === true ? { timingExcluded: true } : {}),
    outcome,
    ...(attempt !== undefined ? { attempt } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(candidatesTokens !== undefined ? { candidatesTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(thoughtsTokens !== undefined ? { thoughtsTokens } : {}),
    ...(errorStatusCode !== undefined ? { errorStatusCode } : {}),
    ...(errorType ? { errorType } : {}),
    ...(failureReason ? { failureReason } : {}),
  };
}

/**
 * Resolves the standard OTel trace sampler from `OTEL_TRACES_SAMPLER` and
 * `OTEL_TRACES_SAMPLER_ARG` so wrapping with {@link LocalLlmRecordingSampler}
 * preserves remote OTLP sampling semantics.
 */
export function createEnvConfiguredOtelSampler(
  env: NodeJS.ProcessEnv = process.env,
): Sampler {
  const name = env['OTEL_TRACES_SAMPLER']?.trim().toLowerCase() ?? '';
  const argRaw = env['OTEL_TRACES_SAMPLER_ARG']?.trim();
  const ratio = argRaw !== undefined && argRaw.length > 0 ? Number(argRaw) : 1;
  const boundedRatio =
    Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : 1;

  switch (name) {
    case 'always_on':
      return new AlwaysOnSampler();
    case 'always_off':
      return new AlwaysOffSampler();
    case 'traceidratio':
      return new TraceIdRatioBasedSampler(boundedRatio);
    case 'parentbased_always_off':
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case 'parentbased_traceidratio':
      return new ParentBasedSampler({
        root: new TraceIdRatioBasedSampler(boundedRatio),
      });
    case 'parentbased_always_on':
    default:
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }
}

/**
 * Ensures `qwen-code.llm_request` spans are always recorded locally even when
 * remote OTLP sampling drops them, without setting `TraceFlags.SAMPLED` so
 * remote `BatchSpanProcessor` still honors the configured remote sample rate.
 */
export class LocalLlmRecordingSampler implements Sampler {
  constructor(private readonly delegate: Sampler) {}

  shouldSample(
    context: Context,
    traceId: string,
    spanName: string,
    spanKind: SpanKind,
    attributes: Attributes,
    links: Link[],
  ): SamplingResult {
    const result = this.delegate.shouldSample(
      context,
      traceId,
      spanName,
      spanKind,
      attributes,
      links,
    );
    if (
      spanName === SPAN_LLM_REQUEST &&
      result.decision === SamplingDecision.NOT_RECORD
    ) {
      return {
        ...result,
        decision: SamplingDecision.RECORD,
      };
    }
    return result;
  }

  toString(): string {
    return `LocalLlmRecordingSampler{${this.delegate.toString()}}`;
  }
}

export interface LocalSessionLlmSpanProcessorOptions {
  readonly maxRecordsPerSession?: number;
  readonly compactionTriggerRecords?: number;
  readonly maxFileBytes?: number;
  readonly compactionTriggerBytes?: number;
}

/**
 * Lightweight local OTel `SpanProcessor` for `managed-local`.
 * Writes only `qwen-code.llm_request` spans sharded by `session.id` to
 * `<dir>/<sessionId>.jsonl`, ignoring `TraceFlags.SAMPLED` so local capture
 * stays 100% sampled even when remote OTLP uses ratio sampling.
 */
export class LocalSessionLlmSpanProcessor implements SpanProcessor {
  private readonly maxRecordsPerSession: number;
  private readonly compactionTriggerRecords: number;
  private readonly maxFileBytes: number;
  private readonly compactionTriggerBytes: number;
  private readonly pendingBySession = new Map<string, Promise<void>>();
  private readonly writesSinceCompaction = new Map<string, number>();
  private dirReady: Promise<void> | undefined;
  private closed = false;
  private compactSeq = 0;

  constructor(
    private readonly dir: string,
    options: LocalSessionLlmSpanProcessorOptions = {},
  ) {
    this.maxRecordsPerSession =
      options.maxRecordsPerSession ?? MAX_SESSION_RECORDS_ON_DISK;
    this.compactionTriggerRecords =
      options.compactionTriggerRecords ?? COMPACTION_TRIGGER_RECORDS;
    this.maxFileBytes = options.maxFileBytes ?? MAX_SESSION_FILE_BYTES;
    this.compactionTriggerBytes =
      options.compactionTriggerBytes ??
      Math.ceil(this.maxFileBytes * COMPACTION_TRIGGER_BYTES_RATIO);
  }

  onStart(): void {
    // Only completed spans are persisted.
  }

  onEnd(span: ReadableSpan): void {
    if (this.closed) return;
    const record = spanToOtelLlmRequestRecord(span);
    if (!record) return;
    const filePath = resolveSessionTelemetryFilePath(
      this.dir,
      record.sessionId,
    );
    if (!filePath) return;

    const line = `${JSON.stringify(record)}\n`;
    const previous =
      this.pendingBySession.get(record.sessionId) ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(() => this.appendRecord(record.sessionId, filePath, line))
      .catch((error) => {
        debugLogger.warn(
          `Failed to persist local LLM span for session ${record.sessionId}:`,
          error,
        );
      });

    this.pendingBySession.set(record.sessionId, task);
    void task.finally(() => {
      if (this.pendingBySession.get(record.sessionId) === task) {
        this.pendingBySession.delete(record.sessionId);
      }
    });
  }

  async forceFlush(): Promise<void> {
    const pending = Array.from(this.pendingBySession.values());
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await this.forceFlush();
  }

  private async ensureDir(): Promise<void> {
    this.dirReady ??= mkdir(this.dir, { recursive: true, mode: 0o700 }).then(
      async () => {
        await this.sweepOrphanTempFiles();
      },
      (error) => {
        this.dirReady = undefined;
        throw error;
      },
    );
    await this.dirReady;
  }

  private async sweepOrphanTempFiles(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isFile() || !isOrphanCompactionTempFile(entry.name)) {
          return;
        }
        const filePath = path.join(this.dir, entry.name);
        // Never sweep a temp file another writer is actively writing.
        const info = await stat(filePath).catch(() => undefined);
        if (!info || Date.now() - info.mtimeMs < ORPHAN_TEMP_MIN_AGE_MS) {
          return;
        }
        await unlink(filePath).catch(() => undefined);
      }),
    );
  }

  private async openAppendHandle(filePath: string): Promise<FileHandle> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await openNoFollowWrite(filePath, {
          access: 'append',
          createExclusive: false,
          nonBlocking: true,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      try {
        return await openNoFollowWrite(filePath, {
          access: 'append',
          createExclusive: true,
          mode: 0o600,
          nonBlocking: true,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 2) {
          continue;
        }
        throw error;
      }
    }
  }

  private rememberWriteCount(sessionId: string, count: number): void {
    this.writesSinceCompaction.delete(sessionId);
    this.writesSinceCompaction.set(sessionId, count);
    if (this.writesSinceCompaction.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.writesSinceCompaction.keys().next().value;
      if (oldest !== undefined) {
        this.writesSinceCompaction.delete(oldest);
      }
    }
  }

  private async appendRecord(
    sessionId: string,
    filePath: string,
    line: string,
  ): Promise<void> {
    await this.ensureDir();
    let lineCount = this.writesSinceCompaction.get(sessionId);
    if (lineCount === undefined) {
      lineCount = await countLocalSessionLlmRecordLines(this.dir, sessionId, {
        maxBytes: this.compactionTriggerBytes,
        maxRecords: this.compactionTriggerRecords,
      });
    }
    let fileSize = 0;
    let handle: FileHandle;
    try {
      handle = await this.openAppendHandle(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.dirReady = undefined;
      this.writesSinceCompaction.clear();
      lineCount = 0;
      await this.ensureDir();
      handle = await this.openAppendHandle(filePath);
    }
    try {
      if (!(await handle.stat()).isFile()) {
        throw Object.assign(
          new Error(`Refusing to append to non-regular file: ${filePath}`),
          { code: 'EINVAL' },
        );
      }
      await handle.writeFile(line, 'utf8');
      fileSize = (await handle.stat()).size;
    } finally {
      await handle.close();
    }

    const nextLineCount = lineCount + 1;
    if (
      nextLineCount >= this.compactionTriggerRecords ||
      fileSize > this.compactionTriggerBytes
    ) {
      const keptCount = await this.compactSessionFile(sessionId, filePath);
      this.rememberWriteCount(sessionId, keptCount);
    } else {
      this.rememberWriteCount(sessionId, nextLineCount);
    }
  }

  private async compactSessionFile(
    sessionId: string,
    filePath: string,
  ): Promise<number> {
    const { records } = await readLocalSessionLlmRecords(this.dir, sessionId, {
      maxRecords: this.maxRecordsPerSession,
      maxBytes: Math.max(4 * 1024 * 1024, this.maxFileBytes + 64 * 1024),
    });
    const lines: string[] = [];
    let totalBytes = 0;
    for (
      let i = records.length - 1;
      i >= 0 && lines.length < this.maxRecordsPerSession;
      i -= 1
    ) {
      const line = `${JSON.stringify(records[i])}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (lineBytes > this.maxFileBytes) continue;
      if (totalBytes + lineBytes > this.maxFileBytes) break;
      lines.push(line);
      totalBytes += lineBytes;
    }
    lines.reverse();
    const content = lines.join('');
    const tempPath = path.join(
      this.dir,
      buildCompactionTempFileName(
        sessionId,
        process.pid,
        Date.now(),
        ++this.compactSeq,
      ),
    );
    const handle = await openNoFollowWrite(tempPath, {
      access: 'write',
      createExclusive: true,
      mode: 0o600,
    });
    try {
      await handle.writeFile(content, 'utf8');
      await handle.datasync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
    try {
      await handle.close();
      await rename(tempPath, filePath);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
    return lines.length;
  }
}
