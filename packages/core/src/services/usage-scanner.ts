/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  MAX_EMPTY_STDOUT_LINES,
  createSessionScanInactivityWatchdog,
  isRustSessionScanDisabled,
  recordSessionScannerOutcome,
  resolveSessionScanner,
} from './session-scanner.js';
import type { TokenUsageRecord } from './tokenUsageService.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

const RUST_USAGE_REPLAY_DEFAULT_MIN_FILES = 16;
const RUST_USAGE_REPLAY_DEFAULT_MIN_BYTES = 1024 * 1024;
const RUST_TOKEN_LEDGER_DEFAULT_MIN_BYTES = 256 * 1024;

const MAX_LEDGER_STDOUT_BYTES = 64 * 1024 * 1024;
const PERMANENT_SPAWN_ERROR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'ENOEXEC',
  'EPERM',
]);

const debugLogger = createDebugLogger('USAGE_SCANNER');

const failedUsageBinaryPaths = new Set<string>();

function retireUsageBinary(binary: string, reason: string): void {
  if (failedUsageBinaryPaths.has(binary)) return;
  failedUsageBinaryPaths.add(binary);
  debugLogger.warn(
    `Retiring Rust usage-scanner helper ${binary} (${reason}); falling back to JS.`,
  );
}

export type UsageScannerSpawn = typeof spawn;
let spawnImpl: UsageScannerSpawn = spawn;
let resolveBinaryImpl: () => string | undefined = resolveSessionScanner;

export function setUsageScannerSpawnForTesting(
  fn: UsageScannerSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
}

export function setUsageScannerBinaryResolverForTesting(
  fn: (() => string | undefined) | undefined,
): void {
  resolveBinaryImpl = fn ?? resolveSessionScanner;
}

export function resetUsageScannerForTesting(): void {
  failedUsageBinaryPaths.clear();
  spawnImpl = spawn;
  resolveBinaryImpl = resolveSessionScanner;
}

export function isRustUsageScanDisabled(): boolean {
  if (isRustSessionScanDisabled()) return true;
  const value = process.env['QWEN_DISABLE_RUST_USAGE_SCAN']?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

function getRustUsageReplayMinFiles(): number {
  const raw = process.env['QWEN_USAGE_REPLAY_MIN_FILES']?.trim();
  if (!raw) return RUST_USAGE_REPLAY_DEFAULT_MIN_FILES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_USAGE_REPLAY_DEFAULT_MIN_FILES;
}

function getRustUsageReplayMinBytes(): number {
  const raw = process.env['QWEN_USAGE_REPLAY_MIN_BYTES']?.trim();
  if (!raw) return RUST_USAGE_REPLAY_DEFAULT_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_USAGE_REPLAY_DEFAULT_MIN_BYTES;
}

export function getRustTokenLedgerMinBytes(): number {
  const raw = process.env['QWEN_TOKEN_LEDGER_MIN_BYTES']?.trim();
  if (!raw) return RUST_TOKEN_LEDGER_DEFAULT_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : RUST_TOKEN_LEDGER_DEFAULT_MIN_BYTES;
}

function resolveUsageScannerBinary(): string | null {
  if (isRustUsageScanDisabled()) return null;
  const binary = resolveBinaryImpl();
  if (!binary || failedUsageBinaryPaths.has(binary)) return null;
  return binary;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isOptionalString(v: unknown): v is string | null {
  return v === null || typeof v === 'string';
}

function isOptionalFiniteNumber(v: unknown): v is number | null {
  return v === null || isFiniteNumber(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

export interface RustUsageModelTuple {
  readonly name: string;
  readonly requests: number;
  readonly errors: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
  readonly totalTokens: number;
  readonly totalLatencyMs: number;
  readonly errorLatencyMs: number;
}

export interface RustUsageToolTuple {
  readonly name: string;
  readonly count: number;
  readonly success: number;
  readonly fail: number;
  readonly totalDurationMs: number;
}

export interface RustPostRunApiEvent {
  readonly isError: boolean;
  readonly executionId: string;
  readonly effectiveTime: number;
  readonly model: string;
  readonly durationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
  readonly totalTokens: number;
}

export interface RustUsageTranscriptData {
  readonly sessionId: string;
  readonly cwd: string;
  readonly headerTimestamp: string | null;
  readonly endTimestamp: string | null;
  readonly lastTsFallback: string | null;
  readonly hasEvents: boolean;
  readonly hasUnreadableTime: boolean;
  readonly maxObservedTime: number | null;
  readonly firstEventTime: number | null;
  readonly latestEventTime: number | null;
  readonly models: readonly RustUsageModelTuple[];
  readonly toolTotalCalls: number;
  readonly toolTotalSuccess: number;
  readonly toolTotalFail: number;
  readonly toolsByName: readonly RustUsageToolTuple[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly requestExecutionIds?: readonly string[];
  readonly successfulRequestExecutionIds?: readonly string[];
  readonly postRunApiEvents?: readonly RustPostRunApiEvent[];
}

export type RustUsageFileOutcome =
  | { readonly status: 'ok'; readonly data: RustUsageTranscriptData }
  | { readonly status: 'empty' }
  | { readonly status: 'skip' }
  | { readonly status: 'fallback' };

function parseRustUsageOkPayload(
  obj: Record<string, unknown>,
): RustUsageTranscriptData | null {
  if (
    typeof obj['sessionId'] !== 'string' ||
    typeof obj['cwd'] !== 'string' ||
    !isOptionalString(obj['headerTimestamp']) ||
    !isOptionalString(obj['endTimestamp']) ||
    !isOptionalString(obj['lastTsFallback']) ||
    typeof obj['hasEvents'] !== 'boolean' ||
    typeof obj['hasUnreadableTime'] !== 'boolean' ||
    !isOptionalFiniteNumber(obj['maxObservedTime']) ||
    !isOptionalFiniteNumber(obj['firstEventTime']) ||
    !isOptionalFiniteNumber(obj['latestEventTime']) ||
    !Array.isArray(obj['models']) ||
    !Array.isArray(obj['tools']) ||
    obj['tools'].length !== 4 ||
    !Array.isArray(obj['files']) ||
    obj['files'].length !== 2
  ) {
    return null;
  }

  const models: RustUsageModelTuple[] = [];
  for (const entry of obj['models']) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !Array.isArray(entry[1]) ||
      entry[1].length !== 9 ||
      !entry[1].every(isFiniteNumber)
    ) {
      return null;
    }
    const c = entry[1] as number[];
    models.push({
      name: entry[0],
      requests: c[0]!,
      errors: c[1]!,
      inputTokens: c[2]!,
      outputTokens: c[3]!,
      cachedTokens: c[4]!,
      thoughtsTokens: c[5]!,
      totalTokens: c[6]!,
      totalLatencyMs: c[7]!,
      errorLatencyMs: c[8]!,
    });
  }

  const toolsRaw = obj['tools'];
  if (
    !isFiniteNumber(toolsRaw[0]) ||
    !isFiniteNumber(toolsRaw[1]) ||
    !isFiniteNumber(toolsRaw[2]) ||
    !Array.isArray(toolsRaw[3])
  ) {
    return null;
  }
  const toolsByName: RustUsageToolTuple[] = [];
  for (const entry of toolsRaw[3]) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !Array.isArray(entry[1]) ||
      entry[1].length !== 4 ||
      !entry[1].every(isFiniteNumber)
    ) {
      return null;
    }
    const c = entry[1] as number[];
    toolsByName.push({
      name: entry[0],
      count: c[0]!,
      success: c[1]!,
      fail: c[2]!,
      totalDurationMs: c[3]!,
    });
  }

  const filesRaw = obj['files'];
  if (!isFiniteNumber(filesRaw[0]) || !isFiniteNumber(filesRaw[1])) {
    return null;
  }

  let requestExecutionIds: string[] | undefined;
  if (obj['requestExecutionIds'] !== undefined) {
    if (!isStringArray(obj['requestExecutionIds'])) return null;
    requestExecutionIds = obj['requestExecutionIds'];
  }
  let successfulRequestExecutionIds: string[] | undefined;
  if (obj['successfulRequestExecutionIds'] !== undefined) {
    if (!isStringArray(obj['successfulRequestExecutionIds'])) return null;
    successfulRequestExecutionIds = obj['successfulRequestExecutionIds'];
  }
  let postRunApiEvents: RustPostRunApiEvent[] | undefined;
  if (obj['postRunApiEvents'] !== undefined) {
    if (!Array.isArray(obj['postRunApiEvents'])) return null;
    postRunApiEvents = [];
    for (const rawEv of obj['postRunApiEvents']) {
      if (
        !Array.isArray(rawEv) ||
        rawEv.length !== 10 ||
        (rawEv[0] !== 0 && rawEv[0] !== 1) ||
        typeof rawEv[1] !== 'string' ||
        !isFiniteNumber(rawEv[2]) ||
        typeof rawEv[3] !== 'string' ||
        !isFiniteNumber(rawEv[4]) ||
        !isFiniteNumber(rawEv[5]) ||
        !isFiniteNumber(rawEv[6]) ||
        !isFiniteNumber(rawEv[7]) ||
        !isFiniteNumber(rawEv[8]) ||
        !isFiniteNumber(rawEv[9])
      ) {
        return null;
      }
      postRunApiEvents.push({
        isError: rawEv[0] === 1,
        executionId: rawEv[1],
        effectiveTime: rawEv[2],
        model: rawEv[3],
        durationMs: rawEv[4],
        inputTokens: rawEv[5],
        outputTokens: rawEv[6],
        cachedTokens: rawEv[7],
        thoughtsTokens: rawEv[8],
        totalTokens: rawEv[9],
      });
    }
  }

  return {
    sessionId: obj['sessionId'],
    cwd: obj['cwd'],
    headerTimestamp: obj['headerTimestamp'],
    endTimestamp: obj['endTimestamp'],
    lastTsFallback: obj['lastTsFallback'],
    hasEvents: obj['hasEvents'],
    hasUnreadableTime: obj['hasUnreadableTime'],
    maxObservedTime: obj['maxObservedTime'],
    firstEventTime: obj['firstEventTime'],
    latestEventTime: obj['latestEventTime'],
    models,
    toolTotalCalls: toolsRaw[0],
    toolTotalSuccess: toolsRaw[1],
    toolTotalFail: toolsRaw[2],
    toolsByName,
    linesAdded: filesRaw[0],
    linesRemoved: filesRaw[1],
    ...(requestExecutionIds ? { requestExecutionIds } : {}),
    ...(successfulRequestExecutionIds ? { successfulRequestExecutionIds } : {}),
    ...(postRunApiEvents ? { postRunApiEvents } : {}),
  };
}

interface ModelAccumulatorFields {
  readonly requests: number;
  readonly errors: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
  readonly totalTokens: number;
  readonly totalLatencyMs: number;
  readonly errorLatencyMs: number;
}

function toUsageSummaryModelRecord(
  m: ModelAccumulatorFields,
): UsageSummaryRecord['models'][string] {
  return {
    requests: m.requests,
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    cachedTokens: m.cachedTokens,
    thoughtsTokens: m.thoughtsTokens,
    totalTokens:
      m.totalTokens || m.inputTokens + m.outputTokens + m.thoughtsTokens,
    totalLatencyMs: m.totalLatencyMs,
    ...(m.errors > 0
      ? { errors: m.errors, errorLatencyMs: m.errorLatencyMs }
      : {}),
  };
}

function buildSupplementsFromPostRunEvents(
  sessionId: string,
  cwd: string,
  events: readonly RustPostRunApiEvent[] | undefined,
  excludedRequestIds: ReadonlySet<string> | undefined,
): UsageSummaryRecord[] {
  if (!events || events.length === 0) return [];
  const grouped = new Map<
    string,
    {
      events: RustPostRunApiEvent[];
      startTime: number;
      endTime: number;
    }
  >();
  for (const ev of events) {
    if (excludedRequestIds?.has(ev.executionId)) continue;
    const entry = grouped.get(ev.executionId);
    if (entry) {
      entry.events.push(ev);
      entry.startTime = Math.min(entry.startTime, ev.effectiveTime);
      entry.endTime = Math.max(entry.endTime, ev.effectiveTime);
    } else {
      grouped.set(ev.executionId, {
        events: [ev],
        startTime: ev.effectiveTime,
        endTime: ev.effectiveTime,
      });
    }
  }

  const supplements: UsageSummaryRecord[] = [];
  for (const [
    executionId,
    { events: groupEvents, startTime, endTime },
  ] of grouped) {
    const rawModels = new Map<
      string,
      {
        requests: number;
        errors: number;
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        thoughtsTokens: number;
        totalTokens: number;
        totalLatencyMs: number;
        errorLatencyMs: number;
      }
    >();
    let hasSuccess = false;
    let totalLatencyMs = 0;
    for (const ev of groupEvents) {
      totalLatencyMs += ev.durationMs;
      let m = rawModels.get(ev.model);
      if (!m) {
        m = {
          requests: 0,
          errors: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 0,
          totalLatencyMs: 0,
          errorLatencyMs: 0,
        };
        rawModels.set(ev.model, m);
      }
      m.requests += 1;
      m.totalLatencyMs += ev.durationMs;
      if (ev.isError) {
        m.errors += 1;
        m.errorLatencyMs += ev.durationMs;
      } else {
        hasSuccess = true;
        m.inputTokens += ev.inputTokens;
        m.outputTokens += ev.outputTokens;
        m.cachedTokens += ev.cachedTokens;
        m.thoughtsTokens += ev.thoughtsTokens;
        m.totalTokens += ev.totalTokens;
      }
    }
    const models = Object.create(null) as UsageSummaryRecord['models'];
    for (const [name, m] of rawModels) {
      models[name] = toUsageSummaryModelRecord(m);
    }
    supplements.push({
      version: 1,
      sessionId,
      timestamp: endTime,
      startTime,
      project: cwd,
      durationMs: endTime - startTime,
      totalLatencyMs,
      models,
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        byName: {},
      },
      files: {
        linesAdded: 0,
        linesRemoved: 0,
      },
      requestExecutionIds: [executionId],
      ...(hasSuccess ? { successfulRequestExecutionIds: [executionId] } : {}),
      skills: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        byName: {},
      },
      transcriptRebuild: true,
      transcriptSupplement: true,
    });
  }
  return supplements;
}

/**
 * Reconstructs the exact `UsageSummaryRecord` + replay timing metadata that
 * `summarizeTranscriptFile` produces for an unbounded or `afterMs`-scoped
 * transcript.
 */
export function buildTranscriptSummaryFromRustData(
  data: RustUsageTranscriptData,
  projectKey: string | undefined,
  afterMs?: number,
  excludedRequestIds?: ReadonlySet<string>,
): {
  sessionId: string;
  projectKey?: string;
  afterMs?: number;
  excludedRequestIdsKey?: string;
  maxObservedTime?: number;
  hasUnreadableTime?: boolean;
  record: UsageSummaryRecord | null;
  supplements?: UsageSummaryRecord[];
} {
  const excludedRequestIdsKey = excludedRequestIds
    ? JSON.stringify([...excludedRequestIds].sort())
    : undefined;
  const supplements = buildSupplementsFromPostRunEvents(
    data.sessionId,
    data.cwd,
    data.postRunApiEvents,
    excludedRequestIds,
  );
  if (!data.hasEvents) {
    return {
      sessionId: data.sessionId,
      projectKey,
      afterMs,
      excludedRequestIdsKey,
      record: null,
      ...(supplements.length > 0 ? { supplements } : {}),
    };
  }

  const endTs = data.endTimestamp ?? data.lastTsFallback ?? undefined;
  const headerStart =
    data.headerTimestamp !== null
      ? new Date(data.headerTimestamp).getTime()
      : NaN;
  const parsedEnd = endTs ? Date.parse(endTs) : NaN;
  const parsedFallback = data.lastTsFallback
    ? Date.parse(data.lastTsFallback)
    : NaN;
  const fallbackEnd = Number.isFinite(parsedFallback)
    ? parsedFallback
    : Number.isFinite(headerStart)
      ? headerStart
      : (data.latestEventTime ?? NaN);
  const endTime = Number.isFinite(parsedEnd)
    ? parsedEnd
    : Number.isFinite(fallbackEnd)
      ? fallbackEnd
      : (data.latestEventTime ?? NaN);
  const startTime = Number.isFinite(headerStart)
    ? Math.min(headerStart, endTime)
    : data.firstEventTime !== null && Number.isFinite(endTime)
      ? Math.min(data.firstEventTime, endTime)
      : NaN;

  if (Number.isNaN(startTime) || Number.isNaN(endTime)) {
    return {
      sessionId: data.sessionId,
      projectKey,
      afterMs,
      excludedRequestIdsKey,
      record: null,
      ...(supplements.length > 0 ? { supplements } : {}),
    };
  }

  const models = Object.create(null) as UsageSummaryRecord['models'];
  let totalLatencyMs = 0;
  for (const m of data.models) {
    totalLatencyMs += m.totalLatencyMs;
    models[m.name] = toUsageSummaryModelRecord(m);
  }

  const toolsByName: UsageSummaryRecord['tools']['byName'] = {};
  for (const t of data.toolsByName) {
    toolsByName[t.name] = {
      count: t.count,
      success: t.success,
      fail: t.fail,
      totalDurationMs: t.totalDurationMs,
    };
  }

  const record: UsageSummaryRecord = {
    version: 1,
    sessionId: data.sessionId,
    timestamp: endTime,
    startTime,
    project: data.cwd,
    durationMs: endTime - startTime,
    totalLatencyMs,
    models,
    tools: {
      totalCalls: data.toolTotalCalls,
      totalSuccess: data.toolTotalSuccess,
      totalFail: data.toolTotalFail,
      byName: toolsByName,
    },
    files: {
      linesAdded: data.linesAdded,
      linesRemoved: data.linesRemoved,
    },
    ...(data.requestExecutionIds
      ? { requestExecutionIds: [...data.requestExecutionIds] }
      : {}),
    ...(data.successfulRequestExecutionIds
      ? {
          successfulRequestExecutionIds: [
            ...data.successfulRequestExecutionIds,
          ],
        }
      : {}),
    skills: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    },
    transcriptRebuild: true,
  };

  return {
    sessionId: data.sessionId,
    projectKey,
    afterMs,
    excludedRequestIdsKey,
    maxObservedTime: data.maxObservedTime ?? undefined,
    hasUnreadableTime: data.hasUnreadableTime,
    record,
    ...(supplements.length > 0 ? { supplements } : {}),
  };
}

export interface RustUsageCandidate {
  readonly filePath: string;
  readonly size: number;
  readonly afterMs?: number;
}

export async function summarizeUsageTranscriptsWithRust(
  candidates: readonly RustUsageCandidate[],
): Promise<Map<string, RustUsageFileOutcome> | null> {
  if (candidates.length === 0) return null;
  const binary = resolveUsageScannerBinary();
  if (!binary) return null;

  let totalBytes = 0;
  for (const c of candidates) totalBytes += c.size;
  if (
    candidates.length < getRustUsageReplayMinFiles() &&
    totalBytes < getRustUsageReplayMinBytes()
  ) {
    return null;
  }

  const eligible: RustUsageCandidate[] = [];
  for (const c of candidates) {
    if (
      c.filePath.includes('\n') ||
      c.filePath.includes('\r') ||
      c.filePath.includes('\t')
    ) {
      continue;
    }
    if (c.afterMs !== undefined && !Number.isSafeInteger(c.afterMs)) {
      continue;
    }
    eligible.push(c);
  }
  if (eligible.length === 0) return null;

  return new Promise<Map<string, RustUsageFileOutcome> | null>((resolve) => {
    let settled = false;
    const results = new Map<string, RustUsageFileOutcome>();
    let sawHeader = false;
    let sawDone = false;
    let emptyLineCount = 0;
    let protocolError = false;
    let timedOut = false;

    const child = spawnImpl(binary, ['summarize-usage', '--files-stdin'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const rl = readline.createInterface({
      input: child.stdout!,
      crlfDelay: Infinity,
    });

    const watchdog = createSessionScanInactivityWatchdog(
      'summarize-usage',
      child,
      () => {
        timedOut = true;
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
      },
      debugLogger,
    );

    const finish = (value: Map<string, RustUsageFileOutcome> | null): void => {
      if (settled) return;
      settled = true;
      watchdog.clear();
      rl.close();
      resolve(value);
    };

    const failProtocol = (): void => {
      protocolError = true;
      recordSessionScannerOutcome(binary, 'healthy');
      child.kill('SIGKILL');
      finish(null);
    };

    const stderrChunks: string[] = [];
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderrChunks.length < 8) stderrChunks.push(chunk);
    });

    child.stdin?.on('error', () => {
      // Child may exit early before consuming stdin; close handler decides outcome.
    });
    const stdinPayload = eligible
      .map((c) =>
        c.afterMs !== undefined ? `${c.filePath}\t${c.afterMs}` : c.filePath,
      )
      .join('\n');
    child.stdin?.end(`${stdinPayload}\n`);

    let sawStdout = false;
    rl.on('line', (line) => {
      sawStdout = true;
      if (settled || protocolError) return;
      if (!line) {
        emptyLineCount += 1;
        if (emptyLineCount > MAX_EMPTY_STDOUT_LINES) {
          failProtocol();
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        failProtocol();
        return;
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        failProtocol();
        return;
      }
      const obj = parsed as Record<string, unknown>;
      const type = obj['type'];
      if (type === 'header') {
        if (sawHeader || sawDone || obj['version'] !== 1) {
          failProtocol();
          return;
        }
        sawHeader = true;
        watchdog.reset();
        return;
      }
      if (type === 'done') {
        if (!sawHeader || sawDone) {
          failProtocol();
          return;
        }
        sawDone = true;
        watchdog.reset();
        return;
      }
      if (type === 'file') {
        if (!sawHeader || sawDone) {
          failProtocol();
          return;
        }
        const idx = obj['idx'];
        if (
          typeof idx !== 'number' ||
          !Number.isInteger(idx) ||
          idx < 0 ||
          idx >= eligible.length
        ) {
          failProtocol();
          return;
        }
        const filePath = eligible[idx]!.filePath;
        if (results.has(filePath)) {
          failProtocol();
          return;
        }
        const status = obj['status'];
        if (status === 'empty' || status === 'skip' || status === 'fallback') {
          results.set(filePath, { status });
          watchdog.reset();
          return;
        }
        if (status === 'ok') {
          const data = parseRustUsageOkPayload(obj);
          if (!data) {
            failProtocol();
            return;
          }
          results.set(filePath, { status: 'ok', data });
          watchdog.reset();
          return;
        }
        failProtocol();
        return;
      }
      failProtocol();
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      rl.close();
      if (err.code && PERMANENT_SPAWN_ERROR_CODES.has(err.code)) {
        retireUsageBinary(binary, `spawn error ${err.code}`);
      } else {
        debugLogger.debug(`Rust summarize-usage spawn error: ${err.message}`);
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(null);
    });

    child.on('close', (code, signal) => {
      rl.close();
      if (settled || timedOut || protocolError) {
        finish(null);
        return;
      }
      if (code === 2 || code === 126 || code === 127) {
        retireUsageBinary(
          binary,
          `exit code ${code}${stderrChunks.length ? `: ${stderrChunks.join('').trim()}` : ''}`,
        );
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
        return;
      }
      if (
        code !== 0 ||
        signal !== null ||
        protocolError ||
        !sawHeader ||
        !sawDone
      ) {
        if (signal === 'SIGKILL' && !sawStdout) {
          recordSessionScannerOutcome(
            binary,
            'sigkill-empty',
            'summarize-usage',
          );
        } else {
          recordSessionScannerOutcome(binary, 'healthy');
        }
        debugLogger.debug(
          `Rust summarize-usage fallback (code=${code}, signal=${signal}, protocolError=${protocolError}, done=${sawDone})`,
        );
        finish(null);
        return;
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(results);
    });
  });
}

// ---------- Token usage monthly ledger aggregation ----------

export interface RustTokenLedgerModelBucket {
  readonly model: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly thoughtsTokens: number;
  readonly totalTokens: number;
  readonly apiDurationMs: number;
  readonly sessionIds: readonly string[];
  readonly unidentifiedSessionIds: readonly string[] | null;
}

export interface RustTokenLedgerDay {
  readonly day: string;
  readonly models: readonly RustTokenLedgerModelBucket[];
}

export interface RustTokenLedgerResult {
  readonly dropped: number;
  readonly validCount: number;
  readonly incompleteEvidence: boolean;
  readonly days: readonly RustTokenLedgerDay[];
  readonly executionRecords: readonly TokenUsageRecord[];
  readonly latestDay: string | null;
  readonly latestDayRecords: readonly TokenUsageRecord[] | null;
}

function parseLedgerRecord(v: unknown): TokenUsageRecord | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (
    !isFiniteNumber(o['schemaVersion']) ||
    !Number.isInteger(o['schemaVersion']) ||
    o['schemaVersion'] < 1 ||
    typeof o['id'] !== 'string' ||
    (o['executionId'] !== undefined && typeof o['executionId'] !== 'string') ||
    typeof o['timestamp'] !== 'string' ||
    typeof o['localDate'] !== 'string' ||
    typeof o['localMonth'] !== 'string' ||
    typeof o['sessionId'] !== 'string' ||
    typeof o['model'] !== 'string' ||
    typeof o['authType'] !== 'string' ||
    typeof o['source'] !== 'string' ||
    !isFiniteNumber(o['inputTokens']) ||
    !isFiniteNumber(o['outputTokens']) ||
    !isFiniteNumber(o['cachedTokens']) ||
    !isFiniteNumber(o['thoughtsTokens']) ||
    !isFiniteNumber(o['totalTokens']) ||
    !isFiniteNumber(o['apiDurationMs'])
  ) {
    return null;
  }
  // Return the parsed record object intact to preserve any unknown fields and
  // original key order identically to JS `jsonl.parseLineTolerant`.
  return v as TokenUsageRecord;
}

function parseRustTokenLedgerResponse(
  raw: string,
): RustTokenLedgerResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['version'] !== 1 || obj['status'] !== 'ok') {
    return null;
  }
  if (
    !isFiniteNumber(obj['dropped']) ||
    !isFiniteNumber(obj['validCount']) ||
    typeof obj['incompleteEvidence'] !== 'boolean' ||
    !Array.isArray(obj['days']) ||
    !Array.isArray(obj['executionRecords']) ||
    !isOptionalString(obj['latestDay']) ||
    (obj['latestDayRecords'] !== null &&
      !Array.isArray(obj['latestDayRecords']))
  ) {
    return null;
  }

  const days: RustTokenLedgerDay[] = [];
  for (const dayEntry of obj['days']) {
    if (
      !Array.isArray(dayEntry) ||
      dayEntry.length !== 2 ||
      typeof dayEntry[0] !== 'string' ||
      !Array.isArray(dayEntry[1])
    ) {
      return null;
    }
    const models: RustTokenLedgerModelBucket[] = [];
    for (const modelEntry of dayEntry[1]) {
      if (
        !Array.isArray(modelEntry) ||
        modelEntry.length !== 4 ||
        typeof modelEntry[0] !== 'string' ||
        !Array.isArray(modelEntry[1]) ||
        modelEntry[1].length !== 7 ||
        !modelEntry[1].every(isFiniteNumber) ||
        !isStringArray(modelEntry[2]) ||
        (modelEntry[3] !== null && !isStringArray(modelEntry[3]))
      ) {
        return null;
      }
      const c = modelEntry[1] as number[];
      models.push({
        model: modelEntry[0],
        requests: c[0]!,
        inputTokens: c[1]!,
        outputTokens: c[2]!,
        cachedTokens: c[3]!,
        thoughtsTokens: c[4]!,
        totalTokens: c[5]!,
        apiDurationMs: c[6]!,
        sessionIds: modelEntry[2],
        unidentifiedSessionIds: modelEntry[3] as string[] | null,
      });
    }
    days.push({ day: dayEntry[0], models });
  }

  const executionRecords: TokenUsageRecord[] = [];
  for (const rawRec of obj['executionRecords']) {
    const rec = parseLedgerRecord(rawRec);
    if (!rec) return null;
    executionRecords.push(rec);
  }

  let latestDayRecords: TokenUsageRecord[] | null = null;
  if (obj['latestDayRecords'] !== null) {
    latestDayRecords = [];
    for (const rawRec of obj['latestDayRecords'] as unknown[]) {
      const rec = parseLedgerRecord(rawRec);
      if (!rec) return null;
      latestDayRecords.push(rec);
    }
  }

  return {
    dropped: obj['dropped'],
    validCount: obj['validCount'],
    incompleteEvidence: obj['incompleteEvidence'],
    days,
    executionRecords,
    latestDay: obj['latestDay'],
    latestDayRecords,
  };
}

export async function aggregateTokenUsageMonthWithRust(
  filePath: string,
  sinceLocalDate: string,
  fileSize: number,
): Promise<RustTokenLedgerResult | null> {
  const binary = resolveUsageScannerBinary();
  if (!binary) return null;
  if (fileSize < getRustTokenLedgerMinBytes()) return null;
  // Non-ASCII sinceLocalDate falls back to JS string comparison.
  for (let i = 0; i < sinceLocalDate.length; i++) {
    if (sinceLocalDate.charCodeAt(i) > 0x7f) return null;
  }

  const args = ['aggregate-token-ledger', filePath];
  if (sinceLocalDate.length > 0) {
    args.push('--since', sinceLocalDate);
  }

  return new Promise<RustTokenLedgerResult | null>((resolve) => {
    let settled = false;
    let timedOut = false;
    let overflowedStdout = false;
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: string[] = [];

    const child = spawnImpl(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const watchdog = createSessionScanInactivityWatchdog(
      'aggregate-token-ledger',
      child,
      () => {
        timedOut = true;
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
      },
      debugLogger,
    );

    const finish = (value: RustTokenLedgerResult | null): void => {
      if (settled) return;
      settled = true;
      watchdog.clear();
      resolve(value);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || overflowedStdout || chunk.length === 0) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_LEDGER_STDOUT_BYTES) {
        overflowedStdout = true;
        recordSessionScannerOutcome(binary, 'healthy');
        child.kill('SIGKILL');
        finish(null);
        return;
      }
      watchdog.reset();
      stdoutChunks.push(chunk);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderrChunks.length < 8) stderrChunks.push(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code && PERMANENT_SPAWN_ERROR_CODES.has(err.code)) {
        retireUsageBinary(binary, `spawn error ${err.code}`);
      } else {
        debugLogger.debug(
          `Rust aggregate-token-ledger spawn error: ${err.message}`,
        );
      }
      recordSessionScannerOutcome(binary, 'healthy');
      finish(null);
    });

    child.on('close', (code, signal) => {
      if (settled || timedOut || overflowedStdout) {
        finish(null);
        return;
      }
      if (code === 2 || code === 126 || code === 127) {
        retireUsageBinary(
          binary,
          `exit code ${code}${stderrChunks.length ? `: ${stderrChunks.join('').trim()}` : ''}`,
        );
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
        return;
      }
      if (code !== 0 || signal !== null) {
        if (signal === 'SIGKILL' && stdoutBytes === 0) {
          recordSessionScannerOutcome(
            binary,
            'sigkill-empty',
            'aggregate-token-ledger',
          );
        } else {
          recordSessionScannerOutcome(binary, 'healthy');
        }
        debugLogger.debug(
          `Rust aggregate-token-ledger fallback (code=${code}, signal=${signal})`,
        );
        finish(null);
        return;
      }
      recordSessionScannerOutcome(binary, 'healthy');
      const raw = Buffer.concat(stdoutChunks).toString('utf8');
      finish(parseRustTokenLedgerResponse(raw));
    });
  });
}
