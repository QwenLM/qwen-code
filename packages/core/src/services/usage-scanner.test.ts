/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { AuthType } from '../utils/auth-type.js';
import {
  getTokenUsageExecutionRecords,
  getTokenUsageFilePath,
  getTokenUsageSessionIds,
  getTokenUsageUnidentifiedSessionIds,
  isCompleteLedgerExecutionEvidence,
  loadTokenUsageDailyByModel,
  MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
  type TokenUsageCompletedMonthCache,
  type TokenUsageDailyByModel,
  type TokenUsageRecord,
} from './tokenUsageService.js';
import {
  _resetReplayCacheForTest,
  loadUsageHistoryWithLive,
} from './usageHistoryService.js';
import {
  aggregateTokenUsageMonthWithRust,
  buildTranscriptSummaryFromRustData,
  discoverAndSummarizeUsageWithRust,
  resetUsageScannerForTesting,
  setUsageScannerBinaryResolverForTesting,
  setUsageScannerSpawnForTesting,
  summarizeUsageTranscriptsWithRust,
} from './usage-scanner.js';
import {
  buildUsageDashboard,
  loadUsageDashboardSources,
} from './usage-dashboard-service.js';
import { resolveSessionScanner } from './session-scanner.js';

const HAS_RUST_BINARY = resolveSessionScanner() !== undefined;
const describeWithBinary = HAS_RUST_BINARY ? describe : describe.skip;

function makeTranscriptHeader(
  sessionId: string,
  cwd: string,
  timestamp: string,
): string {
  return JSON.stringify({
    uuid: `${sessionId}-head`,
    parentUuid: null,
    sessionId,
    timestamp,
    type: 'user',
    cwd,
    message: { role: 'user', parts: [{ text: 'hello' }] },
  });
}

function makeApiResponseLine(opts: {
  sessionId: string;
  cwd: string;
  timestamp: string;
  eventTimestamp?: string;
  executionId?: string;
  model: string;
  durationMs: number;
  input: number;
  output: number;
  cached?: number;
  thoughts?: number;
  total?: number;
}): string {
  return JSON.stringify({
    uuid: `${opts.sessionId}-resp-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: opts.sessionId,
    timestamp: opts.timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: opts.cwd,
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.api_response',
        ...(opts.eventTimestamp !== undefined
          ? { 'event.timestamp': opts.eventTimestamp }
          : { 'event.timestamp': opts.timestamp }),
        ...(opts.executionId !== undefined
          ? { execution_id: opts.executionId }
          : {}),
        model: opts.model,
        duration_ms: opts.durationMs,
        input_token_count: opts.input,
        output_token_count: opts.output,
        cached_content_token_count: opts.cached ?? 0,
        thoughts_token_count: opts.thoughts ?? 0,
        total_token_count:
          opts.total ?? opts.input + opts.output + (opts.thoughts ?? 0),
      },
    },
  });
}

function makeApiErrorLine(opts: {
  sessionId: string;
  cwd: string;
  timestamp: string;
  eventTimestamp?: string;
  executionId?: string;
  model: string;
  durationMs: number;
}): string {
  return JSON.stringify({
    uuid: `${opts.sessionId}-err-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: opts.sessionId,
    timestamp: opts.timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: opts.cwd,
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.api_error',
        'event.timestamp': opts.eventTimestamp ?? opts.timestamp,
        ...(opts.executionId !== undefined
          ? { execution_id: opts.executionId }
          : {}),
        model: opts.model,
        duration_ms: opts.durationMs,
      },
    },
  });
}

function makeToolCallLine(opts: {
  sessionId: string;
  cwd: string;
  timestamp: string;
  eventTimestamp?: string;
  functionName: string;
  durationMs: number;
  success: boolean;
  added?: number;
  removed?: number;
}): string {
  return JSON.stringify({
    uuid: `${opts.sessionId}-tool-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: opts.sessionId,
    timestamp: opts.timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: opts.cwd,
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.tool_call',
        'event.timestamp': opts.eventTimestamp ?? opts.timestamp,
        function_name: opts.functionName,
        duration_ms: opts.durationMs,
        success: opts.success,
        ...(opts.added !== undefined || opts.removed !== undefined
          ? {
              metadata: {
                ...(opts.added !== undefined
                  ? { model_added_lines: opts.added }
                  : {}),
                ...(opts.removed !== undefined
                  ? { model_removed_lines: opts.removed }
                  : {}),
              },
            }
          : {}),
      },
    },
  });
}

function makeLifecycleLine(
  sessionId: string,
  cwd: string,
  timestamp: string,
  eventName: 'request_lifecycle' | 'tool_lifecycle' | 'hook_lifecycle',
): string {
  return JSON.stringify({
    uuid: `${sessionId}-lc`,
    sessionId,
    timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    cwd,
    systemPayload: {
      uiEvent: {
        'event.name': eventName,
        'event.timestamp': timestamp,
      },
    },
  });
}

function makeTokenLedgerRow(
  overrides: Partial<TokenUsageRecord> & {
    id: string;
    localDate: string;
    localMonth: string;
  },
): TokenUsageRecord {
  const { executionId, ...rest } = overrides;
  return {
    schemaVersion: 1,
    timestamp: `${overrides.localDate}T10:00:00.000Z`,
    sessionId: 'sess-1',
    model: 'qwen3-coder-plus',
    authType: AuthType.USE_OPENAI,
    source: 'main',
    inputTokens: 100,
    outputTokens: 40,
    cachedTokens: 20,
    thoughtsTokens: 10,
    totalTokens: 140,
    apiDurationMs: 250,
    ...rest,
    ...(executionId !== undefined ? { executionId } : {}),
  };
}

function serializeLedgerTable(table: TokenUsageDailyByModel) {
  return {
    complete: isCompleteLedgerExecutionEvidence(table),
    // Preserve Map insertion order for both days and per-day models so parity
    // tests catch any ordering drift (e.g., tied models in buildUsageDashboard).
    days: [...table.entries()].map(([day, byModel]) => [
      day,
      [...byModel.entries()].map(([model, totals]) => ({
        model,
        totals,
        sessionIds: [
          ...(getTokenUsageSessionIds(table, day, model) ?? []),
        ].sort(),
        unidentifiedSessionIds: getTokenUsageUnidentifiedSessionIds(
          table,
          day,
          model,
        )
          ? [...getTokenUsageUnidentifiedSessionIds(table, day, model)!].sort()
          : null,
        executionRecords:
          getTokenUsageExecutionRecords(table, day, model) ?? null,
      })),
    ]),
  };
}

function createFakeSpawn(
  behavior: (
    child: EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
    },
  ) => void,
) {
  const spy = vi.fn(() => {
    const emitter = new EventEmitter() as ChildProcess &
      EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
    emitter.stdin = new PassThrough();
    emitter.stdout = new PassThrough();
    emitter.stderr = new PassThrough();
    emitter.kill = vi.fn();
    queueMicrotask(() => behavior(emitter));
    return emitter;
  });
  return spy;
}

describeWithBinary('usage-scanner dual-track parity & resilience', () => {
  let tmpHome: string;
  let savedEnv: Record<string, string | undefined>;
  let globalDirSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-scanner-'));
    const qwenDir = path.join(tmpHome, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    globalDirSpy = vi
      .spyOn(Storage, 'getGlobalQwenDir')
      .mockReturnValue(qwenDir);
    savedEnv = {
      QWEN_DISABLE_RUST_USAGE_SCAN: process.env['QWEN_DISABLE_RUST_USAGE_SCAN'],
      QWEN_DISABLE_RUST_SESSION_SCAN:
        process.env['QWEN_DISABLE_RUST_SESSION_SCAN'],
      QWEN_USAGE_REPLAY_MIN_FILES: process.env['QWEN_USAGE_REPLAY_MIN_FILES'],
      QWEN_USAGE_REPLAY_MIN_BYTES: process.env['QWEN_USAGE_REPLAY_MIN_BYTES'],
      QWEN_USAGE_DISCOVERY_MIN_DIRS:
        process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'],
      QWEN_TOKEN_LEDGER_MIN_BYTES: process.env['QWEN_TOKEN_LEDGER_MIN_BYTES'],
    };
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    process.env['QWEN_USAGE_REPLAY_MIN_FILES'] = '0';
    process.env['QWEN_USAGE_REPLAY_MIN_BYTES'] = '0';
    process.env['QWEN_TOKEN_LEDGER_MIN_BYTES'] = '0';
    _resetReplayCacheForTest();
    resetUsageScannerForTesting();
  });

  afterEach(() => {
    globalDirSpy.mockRestore();
    resetUsageScannerForTesting();
    _resetReplayCacheForTest();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function writeSessionTranscript(
    projectDir: string,
    sessionId: string,
    lines: string[],
  ): string {
    const chatsDir = path.join(
      new Storage(projectDir).getProjectDir(),
      'chats',
    );
    fs.mkdirSync(chatsDir, { recursive: true });
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
    return filePath;
  }

  async function runUsageHistoryParity(opts?: {
    sinceMs?: number;
    readAt?: number;
    expectRustSpawn?: boolean;
  }) {
    _resetReplayCacheForTest();
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const spawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(spawnSpy as unknown as typeof spawn);
    let rustRecs: Awaited<ReturnType<typeof loadUsageHistoryWithLive>>;
    try {
      rustRecs = await loadUsageHistoryWithLive({
        sinceMs: opts?.sinceMs ?? 0,
        readAt: opts?.readAt,
      });
    } finally {
      setUsageScannerSpawnForTesting(undefined);
    }
    if (opts?.expectRustSpawn !== false) {
      expect(spawnSpy).toHaveBeenCalled();
    }

    _resetReplayCacheForTest();
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsRecs = await loadUsageHistoryWithLive({
      sinceMs: opts?.sinceMs ?? 0,
      readAt: opts?.readAt,
    });
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    expect(rustRecs).toEqual(jsRecs);
    return rustRecs;
  }

  it('matches JS bit-for-bit across multi-model responses, errors, tools, file lines, lifecycle events, and large payloads', async () => {
    const project = path.join(tmpHome, 'repo-main');
    const sid = '11111111-1111-4111-8111-111111111111';
    const bigToolPayload = 'X'.repeat(250_000);
    const filePath = writeSessionTranscript(project, sid, [
      makeTranscriptHeader(sid, project, '2026-12-01T08:00:00.000Z'),
      makeLifecycleLine(
        sid,
        project,
        '2026-12-01T08:00:01.000Z',
        'request_lifecycle',
      ),
      makeApiResponseLine({
        sessionId: sid,
        cwd: project,
        timestamp: '2026-12-01T08:00:05.000Z',
        executionId: 'exec-b',
        model: 'qwen3-coder-plus',
        durationMs: 1200,
        input: 500,
        output: 120,
        cached: 100,
        thoughts: 30,
        total: 0, // triggers input + output + thoughts fallback
      }),
      makeApiErrorLine({
        sessionId: sid,
        cwd: project,
        timestamp: '2026-12-01T08:00:10.500Z',
        executionId: 'exec-a',
        model: 'qwen3-coder-plus',
        durationMs: 450,
      }),
      makeApiErrorLine({
        sessionId: sid,
        cwd: project,
        timestamp: '2026-12-01T08:00:12.000+08:00',
        model: 'error-only-model',
        durationMs: 300,
      }),
      makeLifecycleLine(
        sid,
        project,
        '2026-12-01T08:00:13.000Z',
        'tool_lifecycle',
      ),
      makeToolCallLine({
        sessionId: sid,
        cwd: project,
        timestamp: '2026-12-01T08:00:15.000Z',
        functionName: 'edit',
        durationMs: 75,
        success: true,
        added: 42,
        removed: 13,
      }),
      makeToolCallLine({
        sessionId: sid,
        cwd: project,
        timestamp: '2026-12-01T08:00:16.000Z',
        functionName: 'run_shell_command',
        durationMs: 180,
        success: false,
      }),
      makeLifecycleLine(
        sid,
        project,
        '2026-12-01T08:00:17.000Z',
        'hook_lifecycle',
      ),
      // Large non-telemetry tool_result line
      JSON.stringify({
        uuid: 'big-tool-res',
        sessionId: sid,
        timestamp: '2026-12-01T08:01:00.000Z',
        type: 'tool_result',
        cwd: project,
        toolCallResult: { output: bigToolPayload },
      }),
    ]);

    const direct = await summarizeUsageTranscriptsWithRust([
      { filePath, size: fs.statSync(filePath).size },
    ]);
    expect(direct?.get(filePath)?.status).toBe('ok');

    const recs = await runUsageHistoryParity();
    expect(recs).toHaveLength(1);
    expect(recs[0]?.models['qwen3-coder-plus']).toEqual({
      requests: 2,
      inputTokens: 500,
      outputTokens: 120,
      cachedTokens: 100,
      thoughtsTokens: 30,
      totalTokens: 650,
      totalLatencyMs: 1650,
      errors: 1,
      errorLatencyMs: 450,
    });
    expect(recs[0]?.models['error-only-model']?.errors).toBe(1);
    expect(recs[0]?.files).toEqual({ linesAdded: 42, linesRemoved: 13 });
    expect(recs[0]?.requestExecutionIds).toEqual(['exec-a', 'exec-b']);
    expect(recs[0]?.successfulRequestExecutionIds).toEqual(['exec-b']);
  });

  it('handles pure error-only execution_id without emitting successfulRequestExecutionIds', async () => {
    const project = path.join(tmpHome, 'repo-err');
    const sid = '22222222-2222-4222-8222-222222222222';
    const errPath = writeSessionTranscript(project, sid, [
      makeTranscriptHeader(sid, project, '2026-12-01T09:00:00.000Z'),
      makeApiErrorLine({
        sessionId: sid,
        cwd: project,
        timestamp: '2026-12-01T09:00:02.000Z',
        executionId: 'only-err-id',
        model: 'qwen-max',
        durationMs: 200,
      }),
    ]);

    const direct = await summarizeUsageTranscriptsWithRust([
      { filePath: errPath, size: fs.statSync(errPath).size },
    ]);
    const directRes = direct?.get(errPath);
    expect(directRes?.status).toBe('ok');
    if (directRes?.status === 'ok') {
      expect(directRes.data.requestExecutionIds).toEqual(['only-err-id']);
      expect(directRes.data.successfulRequestExecutionIds).toBeUndefined();
    }

    const recs = await runUsageHistoryParity();
    expect(recs).toHaveLength(1);
    expect(recs[0]?.requestExecutionIds).toEqual(['only-err-id']);
    expect(recs[0]?.successfulRequestExecutionIds).toBeUndefined();
  });

  it('matches JS on all fail-closed fallback edge cases (glued lines, U+2028/U+2029, non-ISO date, lone surrogate, prototype tool name)', async () => {
    const project = path.join(tmpHome, 'repo-edge');

    // 1. Glued top-level objects `}{`
    const sGlued = '33333333-3333-4333-8333-333333333301';
    const gluedPath = writeSessionTranscript(project, sGlued, [
      makeTranscriptHeader(sGlued, project, '2026-12-01T10:00:00.000Z'),
      `${makeApiResponseLine({
        sessionId: sGlued,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 100,
        input: 10,
        output: 5,
      })}${makeApiResponseLine({
        sessionId: sGlued,
        cwd: project,
        timestamp: '2026-12-01T10:00:02.000Z',
        model: 'm1',
        durationMs: 200,
        input: 20,
        output: 10,
      })}`,
    ]);

    // 2. Literal UTF-8 U+2028 inside tool_call line (Node 26 readline splits raw U+2028/U+2029 while Node 22 does not; fallback guarantees cross-Node parity)
    const sU2028 = '33333333-3333-4333-8333-333333333303';
    const u2028Line = makeToolCallLine({
      sessionId: sU2028,
      cwd: project,
      timestamp: '2026-12-01T10:00:03.000Z',
      functionName: 'run_shell_command',
      durationMs: 247,
      success: false,
    }).replace('"run_shell_command"', '"run_shell_command","error":"a\u2028b"');
    const u2028Path = writeSessionTranscript(project, sU2028, [
      makeTranscriptHeader(sU2028, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sU2028,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
      u2028Line,
    ]);

    // 4. Non-strict RFC2822 timestamp
    const sRfc = '33333333-3333-4333-8333-333333333304';
    const rfcPath = writeSessionTranscript(project, sRfc, [
      makeTranscriptHeader(sRfc, project, 'Tue, 01 Dec 2026 10:00:00 GMT'),
      makeApiResponseLine({
        sessionId: sRfc,
        cwd: project,
        timestamp: 'Tue, 01 Dec 2026 10:00:05 GMT',
        eventTimestamp: 'Tue, 01 Dec 2026 10:00:05 GMT',
        model: 'm1',
        durationMs: 80,
        input: 15,
        output: 5,
      }),
    ]);

    // 5. Lone UTF-16 surrogate
    const sSurr = '33333333-3333-4333-8333-333333333305';
    const surrPath = writeSessionTranscript(project, sSurr, [
      makeTranscriptHeader(sSurr, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sSurr,
        cwd: project,
        timestamp: '2026-12-01T10:00:02.000Z',
        model: 'm1',
        durationMs: 80,
        input: 15,
        output: 5,
      }).replace('"m1"', '"m1-\\ud800"'),
    ]);

    // 6. Literal UTF-8 U+2029 (Paragraph Separator)
    const sU2029 = '33333333-3333-4333-8333-333333333306';
    const u2029Line = makeToolCallLine({
      sessionId: sU2029,
      cwd: project,
      timestamp: '2026-12-01T10:00:03.000Z',
      functionName: 'run_shell_command',
      durationMs: 120,
      success: false,
    }).replace('"run_shell_command"', '"run_shell_command","error":"a\u2029b"');
    const u2029Path = writeSessionTranscript(project, sU2029, [
      makeTranscriptHeader(sU2029, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sU2029,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
      u2029Line,
    ]);

    // 7. Object.prototype tool name (`toString`)
    const sProto = '33333333-3333-4333-8333-333333333307';
    const protoPath = writeSessionTranscript(project, sProto, [
      makeTranscriptHeader(sProto, project, '2026-12-01T10:00:00.000Z'),
      makeToolCallLine({
        sessionId: sProto,
        cwd: project,
        timestamp: '2026-12-01T10:00:02.000Z',
        functionName: 'toString',
        durationMs: 15,
        success: true,
      }),
      makeApiResponseLine({
        sessionId: sProto,
        cwd: project,
        timestamp: '2026-12-01T10:00:03.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
    ]);

    const direct = await summarizeUsageTranscriptsWithRust(
      [gluedPath, u2028Path, rfcPath, surrPath, u2029Path, protoPath].map(
        (p) => ({
          filePath: p,
          size: fs.statSync(p).size,
        }),
      ),
    );
    expect(direct?.get(gluedPath)?.status).toBe('fallback');
    expect(direct?.get(u2028Path)?.status).toBe('fallback');
    expect(direct?.get(rfcPath)?.status).toBe('fallback');
    expect(direct?.get(surrPath)?.status).toBe('fallback');
    expect(direct?.get(u2029Path)?.status).toBe('fallback');
    expect(direct?.get(protoPath)?.status).toBe('fallback');

    const recs = await runUsageHistoryParity();
    expect(recs).toHaveLength(6);
  });

  it('filters top-level forkedFrom rows and accepts nested payload timestamps with JS parity', async () => {
    const project = path.join(tmpHome, 'repo-fork-multits');

    // Top-level forkedFrom: the inherited telemetry row is dropped, the native
    // row is kept. Previously the whole file fell back to JS.
    const sFork = '33333333-3333-4333-8333-333333333302';
    const forkPath = writeSessionTranscript(project, sFork, [
      makeTranscriptHeader(sFork, project, '2026-12-01T10:00:00.000Z'),
      JSON.stringify({
        uuid: 'inherited',
        sessionId: sFork,
        timestamp: '2026-12-01T10:00:01.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        forkedFrom: { sessionId: 'parent' },
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-12-01T10:00:01.000Z',
            model: 'm1',
            duration_ms: 999,
            input_token_count: 999,
            output_token_count: 999,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: 1998,
          },
        },
      }),
      makeApiResponseLine({
        sessionId: sFork,
        cwd: project,
        timestamp: '2026-12-01T10:00:05.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
    ]);

    // forkedFrom as the FIRST line: the header must come from a later native
    // row, exactly like JS retainTranscriptRows dropping the inherited head.
    const sForkHead = '33333333-3333-4333-8333-333333333308';
    const forkHeadPath = writeSessionTranscript(project, sForkHead, [
      JSON.stringify({
        uuid: 'inherited-head',
        sessionId: sForkHead,
        cwd: project,
        timestamp: '2026-12-01T09:00:00.000Z',
        type: 'user',
        forkedFrom: 'parent',
        message: { role: 'user', parts: [{ text: 'inherited' }] },
      }),
      makeTranscriptHeader(sForkHead, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sForkHead,
        cwd: project,
        timestamp: '2026-12-01T10:00:05.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
    ]);

    // Nested-only forkedFrom (a payload key, not a top-level key): JS keeps and
    // re-stringifies the row, which the Rust scan cannot reproduce -> fallback.
    const sNestedFork = '33333333-3333-4333-8333-333333333309';
    const nestedForkPath = writeSessionTranscript(project, sNestedFork, [
      makeTranscriptHeader(sNestedFork, project, '2026-12-01T10:00:00.000Z'),
      JSON.stringify({
        uuid: 'nested-fork',
        sessionId: sNestedFork,
        timestamp: '2026-12-01T10:00:01.000Z',
        type: 'user',
        cwd: project,
        message: { role: 'user', parts: [{ text: 'hi' }] },
        payload: { forkedFrom: 'parent' },
      }),
      makeApiResponseLine({
        sessionId: sNestedFork,
        cwd: project,
        timestamp: '2026-12-01T10:00:05.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
    ]);

    // Non-telemetry line whose nested payload timestamp precedes its own
    // top-level timestamp: JS extractJsonStringField reads the first raw match
    // (the nested one) for the row time (`lastTsFallback` & `maxObservedTime`),
    // while `endTimestamp` stays the top-level value. Placing a LATER nested
    // timestamp pins both fields directly on the Rust payload.
    const sMultiTs = '33333333-3333-4333-8333-333333333310';
    const multiTsPath = writeSessionTranscript(project, sMultiTs, [
      makeTranscriptHeader(sMultiTs, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sMultiTs,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
      JSON.stringify({
        uuid: 'tool-result-multits',
        sessionId: sMultiTs,
        type: 'tool_result',
        cwd: project,
        toolCallResult: {
          output: { timestamp: '2026-12-01T10:09:00.000Z', data: 'x' },
        },
        timestamp: '2026-12-01T10:01:00.000Z',
      }),
    ]);

    // Tail line with ONLY a nested timestamp (no top-level timestamp): the
    // first-match `lastTsFallback` becomes `UsageSummaryRecord.timestamp`.
    const sNestedOnlyTs = '33333333-3333-4333-8333-333333333311';
    const nestedOnlyTsPath = writeSessionTranscript(project, sNestedOnlyTs, [
      makeTranscriptHeader(sNestedOnlyTs, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sNestedOnlyTs,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
      JSON.stringify({
        uuid: 'tail-nested-only',
        sessionId: sNestedOnlyTs,
        type: 'tool_result',
        cwd: project,
        toolCallResult: {
          output: { timestamp: '2026-12-01T10:07:00.000Z' },
        },
      }),
    ]);

    // Telemetry line with a nested timestamp BEFORE the top-level one and an
    // empty event.timestamp, so row_time (first raw match) drives effectiveTime.
    const sTeleMultiTs = '33333333-3333-4333-8333-333333333312';
    const teleMultiTsPath = writeSessionTranscript(project, sTeleMultiTs, [
      makeTranscriptHeader(sTeleMultiTs, project, '2026-12-01T10:00:00.000Z'),
      JSON.stringify({
        uuid: 'tele-multits',
        sessionId: sTeleMultiTs,
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: project,
        meta: { timestamp: '2026-12-01T10:04:00.000Z' },
        timestamp: '2026-12-01T10:02:00.000Z',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '',
            model: 'm1',
            duration_ms: 40,
            input_token_count: 10,
            output_token_count: 5,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: 15,
          },
        },
      }),
    ]);

    // Large (>64 KiB) tail line with nested timestamp before top-level: JS uses
    // extractLastTopLevelTimestamp (not JSON.parse) for endTs; must still match.
    const sLargeMultiTs = '33333333-3333-4333-8333-333333333313';
    const largeMultiTsPath = writeSessionTranscript(project, sLargeMultiTs, [
      makeTranscriptHeader(sLargeMultiTs, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sLargeMultiTs,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
      JSON.stringify({
        uuid: 'large-tail-multits',
        sessionId: sLargeMultiTs,
        type: 'tool_result',
        cwd: project,
        toolCallResult: {
          output: {
            timestamp: '2026-12-01T10:08:00.000Z',
            pad: 'P'.repeat(70_000),
          },
        },
        timestamp: '2026-12-01T10:03:00.000Z',
      }),
    ]);

    // All-forkedFrom file -> empty; escaped top-level forkedFrom -> fallback.
    const sAllFork = '33333333-3333-4333-8333-333333333314';
    const allForkPath = writeSessionTranscript(project, sAllFork, [
      JSON.stringify({
        uuid: 'only-fork',
        sessionId: sAllFork,
        cwd: project,
        timestamp: '2026-12-01T10:00:00.000Z',
        type: 'user',
        forkedFrom: 'parent',
      }),
    ]);
    const sEscFork = '33333333-3333-4333-8333-333333333315';
    const escForkPath = writeSessionTranscript(project, sEscFork, [
      makeTranscriptHeader(sEscFork, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sEscFork,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }).replace('"uuid":', '"forked\\u0046rom":"parent","uuid":'),
    ]);

    // Glued forked + native record on the LAST line (both orders): line_fork_check
    // must NOT drop the physical line — it returns Fallback so JS recovers the
    // native record and sets endTimestamp to the trailing native record's ts.
    const sGluedForkFirst = '33333333-3333-4333-8333-333333333316';
    const gluedForkFirstPath = writeSessionTranscript(
      project,
      sGluedForkFirst,
      [
        makeTranscriptHeader(
          sGluedForkFirst,
          project,
          '2026-12-01T10:00:00.000Z',
        ),
        `${JSON.stringify({
          uuid: 'forked-part',
          sessionId: sGluedForkFirst,
          cwd: project,
          timestamp: '2026-12-01T10:00:02.000Z',
          type: 'user',
          forkedFrom: 'parent',
        })}${makeApiResponseLine({
          sessionId: sGluedForkFirst,
          cwd: project,
          timestamp: '2026-12-01T10:05:00.000Z',
          model: 'm1',
          durationMs: 60,
          input: 12,
          output: 6,
        })}`,
      ],
    );
    const sGluedForkSecond = '33333333-3333-4333-8333-333333333317';
    const gluedForkSecondPath = writeSessionTranscript(
      project,
      sGluedForkSecond,
      [
        makeTranscriptHeader(
          sGluedForkSecond,
          project,
          '2026-12-01T10:00:00.000Z',
        ),
        `${makeApiResponseLine({
          sessionId: sGluedForkSecond,
          cwd: project,
          timestamp: '2026-12-01T10:06:00.000Z',
          model: 'm1',
          durationMs: 70,
          input: 14,
          output: 7,
        })}${JSON.stringify({
          uuid: 'forked-tail',
          sessionId: sGluedForkSecond,
          cwd: project,
          timestamp: '2026-12-01T10:00:03.000Z',
          type: 'user',
          forkedFrom: 'parent',
        })}`,
      ],
    );

    // Invalid JSON escape inside the FIRST raw `"timestamp"` match on a
    // row_ts_differs line: first_timestamp_field must return Err (whole-file
    // fallback) rather than advancing to the later top-level timestamp.
    const sBadEscTs = '33333333-3333-4333-8333-333333333318';
    const badEscTsPath = writeSessionTranscript(project, sBadEscTs, [
      makeTranscriptHeader(sBadEscTs, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sBadEscTs,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
      `{"uuid":"bad-esc","sessionId":"${sBadEscTs}","type":"tool_result","cwd":${JSON.stringify(project)},"payload":{"timestamp":"\\qbad"},"timestamp":"2026-12-01T10:08:00.000Z"}`,
    ]);

    // Corrupt <=64 KiB UTF-16 trailing line (including a 90 KiB UTF-8 CJK
    // line whose UTF-16 length is <= 65536) with nested-before-top timestamp:
    // Rust must fail closed so JS parseLineTolerant falls back to lastTsFallback.
    const sCorruptNested = '33333333-3333-4333-8333-333333333319';
    const corruptNestedPath = writeSessionTranscript(project, sCorruptNested, [
      makeTranscriptHeader(sCorruptNested, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sCorruptNested,
        cwd: project,
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'm1',
        durationMs: 50,
        input: 10,
        output: 5,
      }),
      `{"uuid":"corrupt-cjk","sessionId":"${sCorruptNested}","type":"tool_result","cwd":${JSON.stringify(project)},"payload":{"timestamp":"2026-12-01T10:09:00.000Z","cjk":"${'中'.repeat(30_000)}"},"timestamp":"2026-12-01T10:02:00.000Z",}`,
    ]);

    // Missing comma before depth-1 `"timestamp":` on a >64 KiB trailing line:
    // JS extractLastTopLevelTimestamp still extracts the depth-1 timestamp, so
    // Rust must fall back instead of ignoring it and returning the nested ts.
    const sMissingCommaLarge = '33333333-3333-4333-8333-333333333320';
    const missingCommaLargePath = writeSessionTranscript(
      project,
      sMissingCommaLarge,
      [
        makeTranscriptHeader(
          sMissingCommaLarge,
          project,
          '2026-12-01T10:00:00.000Z',
        ),
        makeApiResponseLine({
          sessionId: sMissingCommaLarge,
          cwd: project,
          timestamp: '2026-12-01T10:00:01.000Z',
          model: 'm1',
          durationMs: 50,
          input: 10,
          output: 5,
        }),
        `{"uuid":"missing-comma","sessionId":"${sMissingCommaLarge}","type":"tool_result","cwd":${JSON.stringify(project)},"payload":{"timestamp":"2026-12-01T10:03:00.000Z"} "timestamp":"2026-12-01T10:09:00.000Z","pad":"${'P'.repeat(70_000)}"}`,
      ],
    );

    // Corrupt `"subtype":"timestamp":"..."` on a >64 KiB trailing line: the
    // `"subtype"` branch must verify `,` or `}` after its value so it does not
    // swallow `"timestamp"` and bypass the depth-1 guard.
    const sSubtypeTsColon = '33333333-3333-4333-8333-333333333321';
    const subtypeTsColonPath = writeSessionTranscript(
      project,
      sSubtypeTsColon,
      [
        makeTranscriptHeader(
          sSubtypeTsColon,
          project,
          '2026-12-01T10:00:00.000Z',
        ),
        makeApiResponseLine({
          sessionId: sSubtypeTsColon,
          cwd: project,
          timestamp: '2026-12-01T10:00:01.000Z',
          model: 'm1',
          durationMs: 50,
          input: 10,
          output: 5,
        }),
        `{"uuid":"subtype-ts-colon","sessionId":"${sSubtypeTsColon}","type":"tool_result","cwd":${JSON.stringify(project)},"payload":{"timestamp":"2026-12-01T10:03:00.000Z"},"subtype":"timestamp":"2026-12-01T10:09:00.000Z","pad":"${'P'.repeat(70_000)}"}`,
      ],
    );

    const direct = await summarizeUsageTranscriptsWithRust(
      [
        forkPath,
        forkHeadPath,
        nestedForkPath,
        multiTsPath,
        nestedOnlyTsPath,
        teleMultiTsPath,
        largeMultiTsPath,
        allForkPath,
        escForkPath,
        gluedForkFirstPath,
        gluedForkSecondPath,
        badEscTsPath,
        corruptNestedPath,
        missingCommaLargePath,
        subtypeTsColonPath,
      ].map((p) => ({
        filePath: p,
        size: fs.statSync(p).size,
      })),
    );
    expect(direct?.get(forkPath)?.status).toBe('ok');
    expect(direct?.get(forkHeadPath)?.status).toBe('ok');
    expect(direct?.get(nestedForkPath)?.status).toBe('fallback');
    expect(direct?.get(allForkPath)?.status).toBe('empty');
    expect(direct?.get(escForkPath)?.status).toBe('fallback');
    expect(direct?.get(gluedForkFirstPath)?.status).toBe('fallback');
    expect(direct?.get(gluedForkSecondPath)?.status).toBe('fallback');
    expect(direct?.get(badEscTsPath)?.status).toBe('fallback');
    expect(direct?.get(corruptNestedPath)?.status).toBe('fallback');
    expect(direct?.get(missingCommaLargePath)?.status).toBe('fallback');
    expect(direct?.get(subtypeTsColonPath)?.status).toBe('fallback');

    // Pin the exact row_ts_differs -> first_timestamp_field wiring directly on
    // the Rust payload: endTimestamp is structural top-level, while
    // lastTsFallback and maxObservedTime reflect the earlier-in-line nested ts.
    const multiTsRes = direct?.get(multiTsPath);
    expect(multiTsRes?.status).toBe('ok');
    if (multiTsRes?.status === 'ok') {
      expect(multiTsRes.data.endTimestamp).toBe('2026-12-01T10:01:00.000Z');
      expect(multiTsRes.data.lastTsFallback).toBe('2026-12-01T10:09:00.000Z');
      expect(multiTsRes.data.maxObservedTime).toBe(
        Date.parse('2026-12-01T10:09:00.000Z'),
      );
    }
    const nestedOnlyRes = direct?.get(nestedOnlyTsPath);
    expect(nestedOnlyRes?.status).toBe('ok');
    if (nestedOnlyRes?.status === 'ok') {
      expect(nestedOnlyRes.data.endTimestamp).toBeNull();
      expect(nestedOnlyRes.data.lastTsFallback).toBe(
        '2026-12-01T10:07:00.000Z',
      );
    }
    const teleMultiRes = direct?.get(teleMultiTsPath);
    expect(teleMultiRes?.status).toBe('ok');
    if (teleMultiRes?.status === 'ok') {
      expect(teleMultiRes.data.endTimestamp).toBe('2026-12-01T10:02:00.000Z');
      expect(teleMultiRes.data.lastTsFallback).toBe('2026-12-01T10:04:00.000Z');
      expect(teleMultiRes.data.firstEventTime).toBe(
        Date.parse('2026-12-01T10:04:00.000Z'),
      );
    }
    expect(direct?.get(largeMultiTsPath)?.status).toBe('ok');

    const recs = await runUsageHistoryParity();
    // allForkPath is empty (no retained rows). escForkPath has an escaped
    // `"forked\u0046rom"` key: JS retainTranscriptRows gates on the raw
    // `'"forkedFrom"'` substring so it KEEPS the row; Rust falls back so both
    // arms retain it. Plus the 6 glued-fork (2) / bad-escape / corrupt-nested /
    // missing-comma / subtype-ts-colon fallback sessions -> 14 records.
    expect(recs).toHaveLength(14);
    const gluedFirstRec = recs.find((r) => r.sessionId === sGluedForkFirst);
    expect(gluedFirstRec?.timestamp).toBe(
      Date.parse('2026-12-01T10:05:00.000Z'),
    );
    expect(gluedFirstRec?.models['m1']?.requests).toBe(1);
    const gluedSecondRec = recs.find((r) => r.sessionId === sGluedForkSecond);
    expect(gluedSecondRec?.timestamp).toBe(
      Date.parse('2026-12-01T10:06:00.000Z'),
    );
    expect(gluedSecondRec?.models['m1']?.requests).toBe(1);
    // The inherited 999-token row must NOT be counted; only the native row.
    const forkRec = recs.find((r) => r.sessionId === sFork);
    expect(forkRec?.models['m1']).toMatchObject({
      requests: 1,
      inputTokens: 10,
      outputTokens: 5,
      totalLatencyMs: 50,
    });
    const forkHeadRec = recs.find((r) => r.sessionId === sForkHead);
    expect(forkHeadRec?.models['m1']?.requests).toBe(1);
    expect(forkHeadRec?.startTime).toBe(
      new Date('2026-12-01T10:00:00.000Z').getTime(),
    );
    const nestedOnlyRec = recs.find((r) => r.sessionId === sNestedOnlyTs);
    expect(nestedOnlyRec?.timestamp).toBe(
      Date.parse('2026-12-01T10:07:00.000Z'),
    );
    const largeMultiRec = recs.find((r) => r.sessionId === sLargeMultiTs);
    expect(largeMultiRec?.timestamp).toBe(
      Date.parse('2026-12-01T10:03:00.000Z'),
    );
  });

  it('matches JS at the exact MAX_TRACKED_EXECUTION_IDS = 10_000 overflow boundary', async () => {
    const project = path.join(tmpHome, 'repo-exec-cap');
    const sAtCap = '44444444-4444-4444-8444-444444444401';
    const sOverCap = '44444444-4444-4444-8444-444444444402';

    const buildLines = (sid: string, count: number): string[] => {
      const lines = [
        makeTranscriptHeader(sid, project, '2026-12-01T10:00:00.000Z'),
      ];
      for (let i = 0; i < count; i++) {
        lines.push(
          makeApiResponseLine({
            sessionId: sid,
            cwd: project,
            timestamp: '2026-12-01T10:00:01.000Z',
            executionId: `id-${i}`,
            model: 'm1',
            durationMs: 1,
            input: 1,
            output: 1,
          }),
        );
      }
      return lines;
    };

    const atCapPath = writeSessionTranscript(
      project,
      sAtCap,
      buildLines(sAtCap, 10_000),
    );
    const overCapPath = writeSessionTranscript(
      project,
      sOverCap,
      buildLines(sOverCap, 10_001),
    );

    const direct = await summarizeUsageTranscriptsWithRust([
      { filePath: atCapPath, size: fs.statSync(atCapPath).size },
      { filePath: overCapPath, size: fs.statSync(overCapPath).size },
    ]);
    const directAtCap = direct?.get(atCapPath);
    const directOverCap = direct?.get(overCapPath);
    expect(directAtCap?.status).toBe('ok');
    expect(directOverCap?.status).toBe('ok');
    if (directAtCap?.status === 'ok') {
      expect(directAtCap.data.requestExecutionIds).toHaveLength(10_000);
      expect(directAtCap.data.successfulRequestExecutionIds).toHaveLength(
        10_000,
      );
    }
    if (directOverCap?.status === 'ok') {
      expect(directOverCap.data.requestExecutionIds).toBeUndefined();
      expect(directOverCap.data.successfulRequestExecutionIds).toBeUndefined();
    }

    const recs = await runUsageHistoryParity();
    const atCap = recs.find((r) => r.sessionId === sAtCap);
    const overCap = recs.find((r) => r.sessionId === sOverCap);
    expect(atCap?.requestExecutionIds).toHaveLength(10_000);
    expect(atCap?.successfulRequestExecutionIds).toHaveLength(10_000);
    expect(overCap?.requestExecutionIds).toBeUndefined();
    expect(overCap?.successfulRequestExecutionIds).toBeUndefined();
  });

  it('matches JS for afterMs run-scoped supplements, post-run tool filtering (incl. unreadable timestamps), and worktree /cd path separation', async () => {
    const mainProject = path.join(tmpHome, 'repo-main-cd');
    const worktreeProject = path.join(tmpHome, 'repo-worktree-cd');
    const qwenDir = path.join(tmpHome, '.qwen');

    // Case A: Same-project runScoped record WITH requestExecutionIds so the
    // transcript actually stays on the Rust batch track (not hard-bounded to beforeMs).
    const sidSame = '55555555-5555-4555-8555-555555555501';
    const runStart = Date.parse('2026-12-01T10:00:00.000Z');
    const runEnd = Date.parse('2026-12-01T10:05:00.000Z');
    const sameFile = writeSessionTranscript(mainProject, sidSame, [
      makeTranscriptHeader(sidSame, mainProject, '2026-12-01T09:50:00.000Z'),
      makeApiResponseLine({
        sessionId: sidSame,
        cwd: mainProject,
        timestamp: '2026-12-01T09:55:00.000Z',
        executionId: 'pre-exec-0',
        model: 'qwen-max',
        durationMs: 200,
        input: 80,
        output: 40,
      }),
      makeApiResponseLine({
        sessionId: sidSame,
        cwd: mainProject,
        timestamp: '2026-12-01T10:02:00.000Z',
        executionId: 'known-exec-1',
        model: 'qwen-max',
        durationMs: 300,
        input: 100,
        output: 50,
      }),
      makeToolCallLine({
        sessionId: sidSame,
        cwd: mainProject,
        timestamp: '2026-12-01T10:03:00.000Z',
        functionName: 'read_file',
        durationMs: 10,
        success: true,
      }),
      // Post-run tool at >= afterMs must be skipped
      makeToolCallLine({
        sessionId: sidSame,
        cwd: mainProject,
        timestamp: '2026-12-01T10:05:00.000Z',
        functionName: 'run_shell_command',
        durationMs: 99,
        success: true,
      }),
      // Tool with missing row timestamp & event.timestamp is preserved (matches JS Number.isFinite(effectiveTime) && effectiveTime >= effectiveAfterMs)
      JSON.stringify({
        uuid: 'unreadable-tool',
        sessionId: sidSame,
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: mainProject,
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.tool_call',
            function_name: 'edit',
            duration_ms: 55,
            success: true,
          },
        },
      }),
      // Post-run supplemental API error + response sharing executionId (non-zero durationMs kills M4)
      makeApiErrorLine({
        sessionId: sidSame,
        cwd: mainProject,
        timestamp: '2026-12-01T10:06:00.000Z',
        executionId: 'post-exec-2',
        model: 'qwen-max',
        durationMs: 120,
      }),
      makeApiResponseLine({
        sessionId: sidSame,
        cwd: mainProject,
        timestamp: '2026-12-01T10:06:10.000Z',
        executionId: 'post-exec-2',
        model: 'qwen-max',
        durationMs: 400,
        input: 200,
        output: 80,
      }),
    ]);

    const writeRunScoped = (rec: Record<string, unknown>) => {
      fs.appendFileSync(
        path.join(qwenDir, 'usage_record.jsonl'),
        `${JSON.stringify(rec)}\n`,
      );
    };

    writeRunScoped({
      version: 1,
      sessionId: sidSame,
      startTime: runStart,
      timestamp: runEnd,
      project: mainProject,
      durationMs: runEnd - runStart,
      totalLatencyMs: 300,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 150,
          totalLatencyMs: 300,
        },
      },
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
      requestExecutionIds: ['known-exec-1'],
      successfulRequestExecutionIds: ['known-exec-1'],
      skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      runScoped: true,
    });

    // Direct helper check: post-run tool at >= afterMs skipped, unreadable-time tool preserved, postRunApiEvents emitted
    const directAfter = await summarizeUsageTranscriptsWithRust([
      {
        filePath: sameFile,
        size: fs.statSync(sameFile).size,
        afterMs: runEnd,
      },
    ]);
    const sameOutcome = directAfter?.get(sameFile);
    expect(sameOutcome?.status).toBe('ok');
    if (sameOutcome?.status === 'ok') {
      expect(sameOutcome.data.toolTotalCalls).toBe(2);
      expect(sameOutcome.data.postRunApiEvents).toHaveLength(2);
      const rebuilt = buildTranscriptSummaryFromRustData(
        sameOutcome.data,
        `${sidSame}\0${mainProject}`,
        runEnd,
        new Set(['known-exec-1']),
      );
      expect(rebuilt.supplements).toHaveLength(1);
      expect(rebuilt.supplements?.[0]?.durationMs).toBe(10_000);
      expect(rebuilt.supplements?.[0]?.transcriptSupplement).toBe(true);
      expect(rebuilt.supplements?.[0]?.requestExecutionIds).toEqual([
        'post-exec-2',
      ]);
      expect(rebuilt.supplements?.[0]?.successfulRequestExecutionIds).toEqual([
        'post-exec-2',
      ]);
    }

    // Case B: Main-repo transcript whose persisted runScoped record was saved after /cd into a worktree
    const sidCd = '55555555-5555-4555-8555-555555555502';
    const cdFile = writeSessionTranscript(mainProject, sidCd, [
      makeTranscriptHeader(sidCd, mainProject, '2026-12-01T11:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sidCd,
        cwd: mainProject,
        timestamp: '2026-12-01T11:01:00.000Z',
        executionId: 'cd-exec-1',
        model: 'qwen-max',
        durationMs: 150,
        input: 80,
        output: 20,
      }),
      // Tool call AFTER worktreeProject's 11:02 endTime: must stay intact on
      // the mainProject transcript and NOT trigger a JS fallback re-scan.
      makeToolCallLine({
        sessionId: sidCd,
        cwd: mainProject,
        timestamp: '2026-12-01T11:03:00.000Z',
        functionName: 'read_file',
        durationMs: 15,
        success: true,
      }),
    ]);
    writeRunScoped({
      version: 1,
      sessionId: sidCd,
      startTime: Date.parse('2026-12-01T11:00:00.000Z'),
      timestamp: Date.parse('2026-12-01T11:02:00.000Z'),
      project: worktreeProject,
      durationMs: 120_000,
      totalLatencyMs: 150,
      models: {
        'qwen-max': {
          requests: 1,
          inputTokens: 80,
          outputTokens: 20,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 100,
          totalLatencyMs: 150,
        },
      },
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
      requestExecutionIds: ['cd-exec-1'],
      successfulRequestExecutionIds: ['cd-exec-1'],
      skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      runScoped: true,
    });

    // Verify the Rust helper actually spawns once AND handles the /cd main-repo
    // transcript on the first pass without falling back to fs.promises.open.
    const spawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(spawnSpy as unknown as typeof spawn);
    const openedPaths: string[] = [];
    const realOpen = fs.promises.open.bind(fs.promises);
    const trackedOpenSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation((...args: Parameters<typeof fs.promises.open>) => {
        openedPaths.push(String(args[0]));
        return realOpen(...args);
      });
    const readAt = Date.parse('2026-12-02T00:00:00.000Z');
    try {
      _resetReplayCacheForTest();
      delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
      const rustRecs = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      // Keying afterMs by expected path means the main-repo transcript is not
      // sent the worktree's afterMs and therefore never re-scanned via JS open().
      expect(openedPaths).not.toContain(cdFile);

      const mainCdRec = rustRecs.find(
        (r) => r.sessionId === sidCd && r.project === mainProject,
      );
      expect(mainCdRec?.models['qwen-max']).toMatchObject({
        requests: 1,
        totalTokens: 100,
      });
      expect(mainCdRec?.tools.totalCalls).toBe(1);
      const wtCdRec = rustRecs.find(
        (r) => r.sessionId === sidCd && r.project === worktreeProject,
      );
      expect(wtCdRec?.runScoped).toBe(true);
      expect(wtCdRec?.tools.totalCalls).toBe(0);

      _resetReplayCacheForTest();
      process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
      const jsRecs = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
      delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
      expect(rustRecs).toEqual(jsRecs);
    } finally {
      trackedOpenSpy.mockRestore();
      setUsageScannerSpawnForTesting(undefined);
    }
  });

  it('skips symlinks and FIFOs without hanging and returns empty for headerless transcripts', async () => {
    const project = path.join(tmpHome, 'repo-safety');
    const chatsDir = path.join(new Storage(project).getProjectDir(), 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });

    const realOutside = path.join(tmpHome, 'secret-outside.jsonl');
    fs.writeFileSync(
      realOutside,
      `${makeTranscriptHeader('outside', project, '2026-12-01T10:00:00.000Z')}\n`,
    );
    const symlinkPath = path.join(
      chatsDir,
      '66666666-6666-4666-8666-666666666601.jsonl',
    );
    fs.symlinkSync(realOutside, symlinkPath);

    const emptyPath = path.join(
      chatsDir,
      '66666666-6666-4666-8666-666666666602.jsonl',
    );
    fs.writeFileSync(emptyPath, '{}\n', 'utf8');

    const candidates = [
      { filePath: symlinkPath, size: 128 },
      { filePath: emptyPath, size: 3 },
    ];

    let fifoPath: string | undefined;
    if (process.platform !== 'win32') {
      fifoPath = path.join(
        chatsDir,
        '66666666-6666-4666-8666-666666666603.jsonl',
      );
      execFileSync('mkfifo', [fifoPath]);
      candidates.push({ filePath: fifoPath, size: 0 });
    }

    const res = await summarizeUsageTranscriptsWithRust(candidates);
    expect(res?.get(symlinkPath)?.status).toBe('skip');
    expect(res?.get(emptyPath)?.status).toBe('empty');
    if (fifoPath) {
      expect(res?.get(fifoPath)?.status).toBe('skip');
    }
  });

  it('matches JS token ledger bit-for-bit across all AuthTypes, executionId shapes, corrupt lines, and multi-month merges', async () => {
    const octFile = getTokenUsageFilePath('2026-10');
    const novFile = getTokenUsageFilePath('2026-11');
    fs.mkdirSync(path.dirname(octFile), { recursive: true });

    const octLines = [
      // Pre-upgrade openai: output=200, thoughts=50, total=1250 -> normalized output=200, total=1200
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'r1',
          localDate: '2026-10-28',
          localMonth: '2026-10',
          authType: AuthType.USE_OPENAI,
          executionId: 'e1',
          inputTokens: 1000,
          outputTokens: 200,
          thoughtsTokens: 50,
          totalTokens: 1250,
        }),
      ),
      // qwen-subscription: outputIncludesThoughts = true
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'r2',
          localDate: '2026-10-28',
          localMonth: '2026-10',
          authType: AuthType.QWEN_SUBSCRIPTION,
          executionId: 'e2',
          inputTokens: 500,
          outputTokens: 100,
          thoughtsTokens: 25,
          totalTokens: 625,
        }),
      ),
      // anthropic: outputIncludesThoughts = false -> normalized output = 100 + 40 = 140
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'r3',
          localDate: '2026-10-29',
          localMonth: '2026-10',
          authType: AuthType.USE_ANTHROPIC,
          model: 'claude-sonnet',
          executionId: '', // empty string -> valid record, unidentified
          sessionId: '', // empty sessionId -> creates empty Set
          inputTokens: 300,
          outputTokens: 100,
          thoughtsTokens: 40,
          totalTokens: 440,
        }),
      ),
      // Missing executionId -> valid record, unidentified
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'r4',
          localDate: '2026-10-30',
          localMonth: '2026-10',
          authType: AuthType.USE_GEMINI,
          model: 'gemini-pro',
          sessionId: 'sess-unid',
          inputTokens: 0,
          outputTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 999, // componentTotal === 0 -> falls back to totalTokens
        }),
      ),
      // Null executionId -> invalid object record (dropped++)
      JSON.stringify({
        ...makeTokenLedgerRow({
          id: 'r-bad-null',
          localDate: '2026-10-30',
          localMonth: '2026-10',
        }),
        executionId: null,
      }),
      // Empty object -> invalid object record (dropped++)
      '{}',
      // Non-object valid JSON -> filtered by parseLineTolerant before dropped count (dropped += 0)
      '12345',
      'null',
      '[1,2]',
      // Truncated syntax-corrupt line -> skipped silently (not dropped)
      '{"schemaVersion":1,"id":"truncated-mid-line',
    ];
    fs.writeFileSync(octFile, `${octLines.join('\n')}\n`, 'utf8');

    const novLines = [
      JSON.stringify({
        ...makeTokenLedgerRow({
          id: 'n1',
          localDate: '2026-11-01',
          localMonth: '2026-11',
          authType: AuthType.QWEN_OAUTH,
          executionId: 'en1',
          sessionId: 'sess-nov',
        }),
        // Verify unknown extra fields and key order are preserved identically to JS
        extraField: { nested: [1, null], tag: 'keep-me' },
      }),
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'n2',
          localDate: '2026-11-02',
          localMonth: '2026-11',
          authType: AuthType.USE_VERTEX_AI,
          executionId: 'en2',
          sessionId: 'sess-nov',
          inputTokens: 200,
          outputTokens: 50,
          thoughtsTokens: 30,
          totalTokens: 280,
        }),
      ),
    ];
    fs.writeFileSync(novFile, `${novLines.join('\n')}\n`, 'utf8');

    const directOct = await aggregateTokenUsageMonthWithRust(
      octFile,
      '2026-10-01',
      fs.statSync(octFile).size,
    );
    expect(directOct).not.toBeNull();
    expect(directOct?.dropped).toBe(2);
    expect(directOct?.validCount).toBe(4);

    for (const since of ['2026-10-01', '2026-10-29', '2026-11-02']) {
      const rustCache: TokenUsageCompletedMonthCache = new Map();
      delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
      const rustTable = await loadTokenUsageDailyByModel(since, rustCache);

      const jsCache: TokenUsageCompletedMonthCache = new Map();
      process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
      const jsTable = await loadTokenUsageDailyByModel(since, jsCache);
      delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

      expect(serializeLedgerTable(rustTable)).toEqual(
        serializeLedgerTable(jsTable),
      );
      const rsDash = buildUsageDashboard([], { range: 'all' }, rustTable);
      const jsDash = buildUsageDashboard([], { range: 'all' }, jsTable);
      rsDash.generatedAt = jsDash.generatedAt;
      expect(rsDash.summary.totalTokens).toBeGreaterThan(0);
      expect(rsDash).toEqual(jsDash);
    }
  });

  it('matches JS across parallel >1 MiB ledger chunking and exact 10_000 / 10_001 evidence cap', async () => {
    const capFile = getTokenUsageFilePath('2026-08');
    const overFile = getTokenUsageFilePath('2026-09');
    fs.mkdirSync(path.dirname(capFile), { recursive: true });

    const writeRows = (
      filePath: string,
      month: string,
      day: string,
      count: number,
    ) => {
      const rows: string[] = [];
      for (let i = 0; i < count; i++) {
        rows.push(
          JSON.stringify(
            makeTokenLedgerRow({
              id: `row-${i}`,
              localDate: day,
              localMonth: month,
              executionId: `exec-${i}`,
              sessionId: `sess-${i % 25}`,
              model: i % 2 === 0 ? 'model-a' : 'model-b',
              inputTokens: 100,
              outputTokens: 20,
              thoughtsTokens: 5,
              totalTokens: 120,
              apiDurationMs: 10,
            }),
          ),
        );
      }
      fs.writeFileSync(filePath, `${rows.join('\n')}\n`, 'utf8');
    };

    // 10_000 rows is >2.5 MiB so it exercises Unix parallel byte-range chunking!
    writeRows(
      capFile,
      '2026-08',
      '2026-08-15',
      MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
    );
    const capSize = fs.statSync(capFile).size;
    expect(capSize).toBeGreaterThan(1024 * 1024);

    // Explicitly prove both direct and end-to-end loader hit the Rust parallel helper
    const directCap = await aggregateTokenUsageMonthWithRust(
      capFile,
      '2026-08-01',
      capSize,
    );
    expect(directCap).not.toBeNull();
    expect(directCap?.validCount).toBe(MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS);
    expect(directCap?.incompleteEvidence).toBe(false);

    const loaderSpawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(loaderSpawnSpy as unknown as typeof spawn);
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsCap = await loadTokenUsageDailyByModel('2026-08-01');
    expect(loaderSpawnSpy).toHaveBeenCalledTimes(1);
    setUsageScannerSpawnForTesting(undefined);
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsCap = await loadTokenUsageDailyByModel('2026-08-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(isCompleteLedgerExecutionEvidence(rsCap)).toBe(true);
    expect(serializeLedgerTable(rsCap)).toEqual(serializeLedgerTable(jsCap));

    // Adding 1 row in 2026-09 crosses the 10_000 cap when querying both months!
    writeRows(overFile, '2026-09', '2026-09-01', 1);
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsOver = await loadTokenUsageDailyByModel('2026-08-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsOver = await loadTokenUsageDailyByModel('2026-08-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(isCompleteLedgerExecutionEvidence(rsOver)).toBe(false);
    expect(serializeLedgerTable(rsOver)).toEqual(serializeLedgerTable(jsOver));
  });

  it('falls back cleanly for glued ledger lines and U+2028 lines', async () => {
    const decFile = getTokenUsageFilePath('2026-12');
    fs.mkdirSync(path.dirname(decFile), { recursive: true });
    const row1 = JSON.stringify(
      makeTokenLedgerRow({
        id: 'g1',
        localDate: '2026-12-01',
        localMonth: '2026-12',
        executionId: 'eg1',
      }),
    );
    const row2 = JSON.stringify(
      makeTokenLedgerRow({
        id: 'g2',
        localDate: '2026-12-01',
        localMonth: '2026-12',
        executionId: 'eg2',
      }),
    );
    fs.writeFileSync(decFile, `${row1}${row2}\n`, 'utf8');

    const direct = await aggregateTokenUsageMonthWithRust(
      decFile,
      '2026-12-01',
      fs.statSync(decFile).size,
    );
    expect(direct).toBeNull(); // Rust signals fallback -> JS splits glued line

    const rsTable = await loadTokenUsageDailyByModel('2026-12-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsTable = await loadTokenUsageDailyByModel('2026-12-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(serializeLedgerTable(rsTable)).toEqual(
      serializeLedgerTable(jsTable),
    );
    expect(rsTable.get('2026-12-01')?.get('qwen3-coder-plus')?.requests).toBe(
      2,
    );
  });

  it('matches JS warm-cache transition when a rewritten transcript changes its header cwd', async () => {
    const oldProject = path.join(tmpHome, 'repo-old-hdr');
    const newProject = path.join(tmpHome, 'repo-new-hdr');
    const sid = '88888888-8888-4888-8888-888888888888';
    const initialLines = [
      makeTranscriptHeader(sid, oldProject, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sid,
        cwd: oldProject,
        timestamp: '2026-12-01T10:01:00.000Z',
        executionId: 'old-exec',
        model: 'qwen-max',
        durationMs: 100,
        input: 50,
        output: 20,
      }),
    ];
    const rewrittenLines = [
      makeTranscriptHeader(sid, newProject, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sid,
        cwd: newProject,
        timestamp: '2026-12-01T10:03:00.000Z',
        executionId: 'new-exec',
        model: 'qwen-max',
        durationMs: 200,
        input: 80,
        output: 30,
      }),
      makeToolCallLine({
        sessionId: sid,
        cwd: newProject,
        timestamp: '2026-12-01T10:04:00.000Z',
        functionName: 'edit',
        durationMs: 25,
        success: true,
      }),
    ];

    // Persist a runScoped record WITH requestExecutionIds so the session uses
    // the Rust afterMs batch track (not hard-bounded beforeMsBySession) on both
    // the initial cold scan and the post-rewrite header-cwd transition.
    fs.writeFileSync(
      path.join(tmpHome, '.qwen', 'usage_record.jsonl'),
      `${JSON.stringify({
        version: 1,
        sessionId: sid,
        timestamp: Date.parse('2026-12-01T10:02:00.000Z'),
        startTime: Date.parse('2026-12-01T10:00:00.000Z'),
        project: oldProject,
        durationMs: 120_000,
        totalLatencyMs: 100,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 50,
            outputTokens: 20,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 70,
            totalLatencyMs: 100,
          },
        },
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        requestExecutionIds: ['old-exec'],
        successfulRequestExecutionIds: ['old-exec'],
        runScoped: true,
      })}\n`,
      'utf8',
    );

    const readAt = Date.parse('2026-12-02T00:00:00.000Z');
    let rewrittenFilePath = '';
    const runWarmRewrite = async (disableRust: boolean) => {
      _resetReplayCacheForTest();
      if (disableRust) process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
      else delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
      const filePath = writeSessionTranscript(oldProject, sid, initialLines);
      rewrittenFilePath = filePath;
      const spawnSpy = vi.fn(spawn);
      if (!disableRust) {
        setUsageScannerSpawnForTesting(spawnSpy as unknown as typeof spawn);
      }
      try {
        await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
        fs.writeFileSync(filePath, `${rewrittenLines.join('\n')}\n`, 'utf8');
        const futureMtime = new Date(Date.now() + 5000);
        fs.utimesSync(filePath, futureMtime, futureMtime);
        const after = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
        if (!disableRust) {
          expect(spawnSpy).toHaveBeenCalledTimes(2);
        }
        return after;
      } finally {
        setUsageScannerSpawnForTesting(undefined);
      }
    };

    const rustAfterRewrite = await runWarmRewrite(false);
    const directRewritten = await summarizeUsageTranscriptsWithRust([
      {
        filePath: rewrittenFilePath,
        size: fs.statSync(rewrittenFilePath).size,
      },
    ]);
    const directRewrittenRes = directRewritten?.get(rewrittenFilePath);
    expect(directRewrittenRes?.status).toBe('ok');
    if (directRewrittenRes?.status === 'ok') {
      expect(directRewrittenRes.data.cwd).toBe(newProject);
    }

    const jsAfterRewrite = await runWarmRewrite(true);
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    expect(rustAfterRewrite).toEqual(jsAfterRewrite);
    expect(
      rustAfterRewrite.some(
        (r) =>
          r.project === newProject && r.models['qwen-max']?.totalTokens === 110,
      ),
    ).toBe(true);
  });

  it('covers review & verification edge cases (escaped timestamp key, first-seen model order, null metadata lines, fractional parallel ledger, unparseable-head glue, future schemaVersion, ledger FIFO)', async () => {
    const project = path.join(tmpHome, 'repo-verify-edges');

    // 1. V1: Escaped top-level `"timest\u0061mp"` key on telemetry line must fall back so daily bucket matches JS
    const sEscTs = '99999999-9999-4999-8999-999999999901';
    const escLine = makeApiResponseLine({
      sessionId: sEscTs,
      cwd: project,
      timestamp: '2026-12-01T00:01:00.000Z',
      model: 'm1',
      durationMs: 100,
      input: 100,
      output: 50,
    }).replace('"timestamp":', '"timest\\u0061mp":');
    const escPath = writeSessionTranscript(project, sEscTs, [
      makeTranscriptHeader(sEscTs, project, '2026-11-30T23:59:00.000Z'),
      escLine,
      JSON.stringify({ uuid: 'tail-no-ts', type: 'assistant' }),
    ]);

    // 2. V2: First-seen model insertion order preserved in UsageSummaryRecord & buildUsageDashboard
    const sOrder = '99999999-9999-4999-8999-999999999902';
    const orderPath = writeSessionTranscript(project, sOrder, [
      makeTranscriptHeader(sOrder, project, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sOrder,
        cwd: project,
        timestamp: '2026-12-01T10:01:00.000Z',
        model: 'zeta-model',
        durationMs: 100,
        input: 10,
        output: 5,
      }),
      makeApiResponseLine({
        sessionId: sOrder,
        cwd: project,
        timestamp: '2026-12-01T10:02:00.000Z',
        model: 'alpha-model',
        durationMs: 100,
        input: 10,
        output: 5,
      }),
      makeApiResponseLine({
        sessionId: sOrder,
        cwd: project,
        timestamp: '2026-12-01T10:03:00.000Z',
        model: 'middle-model',
        durationMs: 100,
        input: 10,
        output: 5,
      }),
      makeToolCallLine({
        sessionId: sOrder,
        cwd: project,
        timestamp: '2026-12-01T10:04:00.000Z',
        functionName: 'zed-tool',
        durationMs: 10,
        success: true,
      }),
      makeToolCallLine({
        sessionId: sOrder,
        cwd: project,
        timestamp: '2026-12-01T10:05:00.000Z',
        functionName: 'alpha-tool',
        durationMs: 10,
        success: true,
      }),
      makeToolCallLine({
        sessionId: sOrder,
        cwd: project,
        timestamp: '2026-12-01T10:06:00.000Z',
        functionName: 'mid-tool',
        durationMs: 10,
        success: true,
      }),
    ]);

    // 3. R1-18: Literal null in tool metadata line counts stays on Rust fast path (`status: 'ok'`, linesAdded: 0)
    const sNullMeta = '99999999-9999-4999-8999-999999999903';
    const nullMetaPath = writeSessionTranscript(project, sNullMeta, [
      makeTranscriptHeader(sNullMeta, project, '2026-12-01T11:00:00.000Z'),
      JSON.stringify({
        uuid: 'tool-null-meta',
        sessionId: sNullMeta,
        timestamp: '2026-12-01T11:01:00.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: project,
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.tool_call',
            'event.timestamp': '2026-12-01T11:01:00.000Z',
            function_name: 'edit',
            duration_ms: 15,
            success: true,
            metadata: { model_added_lines: null, model_removed_lines: null },
          },
        },
      }),
    ]);

    const directBatch = await summarizeUsageTranscriptsWithRust(
      [escPath, orderPath, nullMetaPath].map((p) => ({
        filePath: p,
        size: fs.statSync(p).size,
      })),
    );
    expect(directBatch?.get(escPath)?.status).toBe('fallback');
    expect(directBatch?.get(orderPath)?.status).toBe('ok');
    expect(directBatch?.get(nullMetaPath)?.status).toBe('ok');
    const nullMetaRes = directBatch?.get(nullMetaPath);
    if (nullMetaRes?.status === 'ok') {
      expect(nullMetaRes.data.linesAdded).toBe(0);
      expect(nullMetaRes.data.linesRemoved).toBe(0);
    }

    const recs = await runUsageHistoryParity();
    const orderRec = recs.find((r) => r.sessionId === sOrder);
    expect(Object.keys(orderRec?.models ?? {})).toEqual([
      'zeta-model',
      'alpha-model',
      'middle-model',
    ]);
    expect(Object.keys(orderRec?.tools.byName ?? {})).toEqual([
      'zed-tool',
      'alpha-tool',
      'mid-tool',
    ]);
    const rsDash = buildUsageDashboard(recs, { range: 'all' });
    expect(
      rsDash.models.map((m) => m.model).filter((m) => m.endsWith('-model')),
    ).toEqual(['zeta-model', 'alpha-model', 'middle-model']);

    // 4. R1-26 & R2-1: Unparseable-but-closed head fragment glued to valid row AND
    // non-`{` prefixed line containing a recoverable `{...}` row must both fall back to JS.
    const glueFile = getTokenUsageFilePath('2026-07');
    fs.mkdirSync(path.dirname(glueFile), { recursive: true });
    const validRow = JSON.stringify(
      makeTokenLedgerRow({
        id: 'after-broken-head',
        localDate: '2026-07-10',
        localMonth: '2026-07',
        executionId: 'eb1',
      }),
    );
    fs.writeFileSync(
      glueFile,
      `{"schemaVersion":1,"id":}${validRow}\n`,
      'utf8',
    );
    expect(
      await aggregateTokenUsageMonthWithRust(
        glueFile,
        '2026-07-01',
        fs.statSync(glueFile).size,
      ),
    ).toBeNull();
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsGlue = await loadTokenUsageDailyByModel('2026-07-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsGlue = await loadTokenUsageDailyByModel('2026-07-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(serializeLedgerTable(rsGlue)).toEqual(serializeLedgerTable(jsGlue));
    expect(rsGlue.get('2026-07-10')?.get('qwen3-coder-plus')?.requests).toBe(1);

    const prefixedFile = getTokenUsageFilePath('2026-04');
    const prefixedRow = JSON.stringify(
      makeTokenLedgerRow({
        id: 'after-x-prefix',
        localDate: '2026-04-12',
        localMonth: '2026-04',
        executionId: 'ep1',
      }),
    );
    fs.writeFileSync(prefixedFile, `x${prefixedRow}\n`, 'utf8');
    expect(
      await aggregateTokenUsageMonthWithRust(
        prefixedFile,
        '2026-04-01',
        fs.statSync(prefixedFile).size,
      ),
    ).toBeNull();
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsPrefixed = await loadTokenUsageDailyByModel('2026-04-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsPrefixed = await loadTokenUsageDailyByModel('2026-04-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(serializeLedgerTable(rsPrefixed)).toEqual(
      serializeLedgerTable(jsPrefixed),
    );
    expect(
      rsPrefixed.get('2026-04-12')?.get('qwen3-coder-plus')?.requests,
    ).toBe(1);

    // 5. R1-25: Future schemaVersion (> LEDGER_SCHEMA_VERSION) triggers fallback rather than silent drop
    const futureSchemaFile = getTokenUsageFilePath('2026-06');
    fs.writeFileSync(
      futureSchemaFile,
      `${JSON.stringify({ ...makeTokenLedgerRow({ id: 'v2', localDate: '2026-06-01', localMonth: '2026-06' }), schemaVersion: 2 })}\n`,
      'utf8',
    );
    expect(
      await aggregateTokenUsageMonthWithRust(
        futureSchemaFile,
        '2026-06-01',
        fs.statSync(futureSchemaFile).size,
      ),
    ).toBeNull();

    // 6. V3: >1 MiB fractional f64 ledger matches JS bit-for-bit across multi-threaded chunks
    const fracFile = getTokenUsageFilePath('2026-05');
    const fracRows: string[] = [];
    for (let i = 0; i < 4500; i++) {
      fracRows.push(
        JSON.stringify(
          makeTokenLedgerRow({
            id: `frac-${i}`,
            localDate: '2026-05-15',
            localMonth: '2026-05',
            executionId: `ef-${i}`,
            inputTokens: 0.1,
            outputTokens: 0.2,
            cachedTokens: 0.3,
            thoughtsTokens: 0,
            totalTokens: 0.3,
            apiDurationMs: 0.1,
          }),
        ),
      );
    }
    fs.writeFileSync(fracFile, `${fracRows.join('\n')}\n`, 'utf8');
    expect(fs.statSync(fracFile).size).toBeGreaterThan(1024 * 1024);
    const directFrac = await aggregateTokenUsageMonthWithRust(
      fracFile,
      '2026-05-01',
      fs.statSync(fracFile).size,
    );
    expect(directFrac).not.toBeNull();
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsFrac = await loadTokenUsageDailyByModel('2026-05-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsFrac = await loadTokenUsageDailyByModel('2026-05-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(serializeLedgerTable(rsFrac)).toEqual(serializeLedgerTable(jsFrac));

    // 7. R1-6: aggregate-token-ledger on FIFO must fall back immediately without blocking
    if (process.platform !== 'win32') {
      const fifoLedger = path.join(tmpHome, 'fifo-ledger.jsonl');
      execFileSync('mkfifo', [fifoLedger]);
      const t0 = Date.now();
      const fifoRes = await aggregateTokenUsageMonthWithRust(
        fifoLedger,
        '2026-12-01',
        0,
      );
      expect(fifoRes).toBeNull();
      expect(Date.now() - t0).toBeLessThan(5000);
    }
  });

  it('re-sums >1 MiB parallel ledgers sequentially when all-non-negative safe integers leave 2^53', async () => {
    // Every row is an exact non-negative safe integer (<= 2^53 - 1), so
    // needs_sequential_resum stays false and ONLY bucket_left_safe_int triggers
    // sequential re-summing:
    //   left-to-right (JS / 1T): (2^52 + 2^52) + 0*N + 1 + 1 + 1 === 9007199254740992
    //   parallel chunk merge without guard: 2^53 + (1 + 1 + 1) === 9007199254740996
    const nonNegFile = getTokenUsageFilePath('2026-04');
    fs.mkdirSync(path.dirname(nonNegFile), { recursive: true });
    const two52 = 4_503_599_627_370_496;
    const rows: string[] = [
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'nn-0',
          localDate: '2026-04-15',
          localMonth: '2026-04',
          executionId: 'enn-0',
          inputTokens: two52,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: two52,
          apiDurationMs: 1,
        }),
      ),
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'nn-1',
          localDate: '2026-04-15',
          localMonth: '2026-04',
          executionId: 'enn-1',
          inputTokens: two52,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: two52,
          apiDurationMs: 1,
        }),
      ),
    ];
    for (let i = 1; i <= 4500; i++) {
      rows.push(
        JSON.stringify(
          makeTokenLedgerRow({
            id: `nn-pad-${i}`,
            localDate: '2026-04-15',
            localMonth: '2026-04',
            executionId: `enn-p-${i}`,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 0,
            apiDurationMs: 0,
          }),
        ),
      );
    }
    for (let j = 1; j <= 3; j++) {
      rows.push(
        JSON.stringify(
          makeTokenLedgerRow({
            id: `nn-one-${j}`,
            localDate: '2026-04-15',
            localMonth: '2026-04',
            executionId: `enn-one-${j}`,
            inputTokens: 1,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1,
            apiDurationMs: 0,
          }),
        ),
      );
    }
    fs.writeFileSync(nonNegFile, `${rows.join('\n')}\n`, 'utf8');
    expect(fs.statSync(nonNegFile).size).toBeGreaterThan(1024 * 1024);
    const binPath = resolveSessionScanner()!;
    const out1 = execFileSync(
      binPath,
      [
        'aggregate-token-ledger',
        nonNegFile,
        '--since',
        '2026-04-01',
        '--threads',
        '1',
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    const out4 = execFileSync(
      binPath,
      [
        'aggregate-token-ledger',
        nonNegFile,
        '--since',
        '2026-04-01',
        '--threads',
        '4',
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    expect(JSON.parse(out4).days).toEqual(JSON.parse(out1).days);
    expect(out4 === out1).toBe(true);
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsTable = await loadTokenUsageDailyByModel('2026-04-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsTable = await loadTokenUsageDailyByModel('2026-04-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(
      rsTable.get('2026-04-15')?.get('qwen3-coder-plus')?.inputTokens,
    ).toBe(9_007_199_254_740_992);
    expect(serializeLedgerTable(rsTable)).toEqual(
      serializeLedgerTable(jsTable),
    );
  });

  it('re-sums >1 MiB parallel ledgers sequentially for negative near-2^53 intermediate partial sums', async () => {
    // 9007199254740991 + 0*N + 2 + (-2) === 9007199254740990 in left-to-right f64
    const negSafeFile = getTokenUsageFilePath('2026-03');
    fs.mkdirSync(path.dirname(negSafeFile), { recursive: true });
    const negSafeRows: string[] = [
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'near-max-0',
          localDate: '2026-03-15',
          localMonth: '2026-03',
          executionId: 'en-0',
          inputTokens: 9_007_199_254_740_991,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 9_007_199_254_740_991,
          apiDurationMs: 1,
        }),
      ),
    ];
    for (let i = 1; i <= 4500; i++) {
      negSafeRows.push(
        JSON.stringify(
          makeTokenLedgerRow({
            id: `pad-${i}`,
            localDate: '2026-03-15',
            localMonth: '2026-03',
            executionId: `en-p-${i}`,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 0,
            apiDurationMs: 0,
          }),
        ),
      );
    }
    negSafeRows.push(
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'plus-2',
          localDate: '2026-03-15',
          localMonth: '2026-03',
          executionId: 'en-plus',
          inputTokens: 2,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 2,
          apiDurationMs: 0,
        }),
      ),
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'minus-2',
          localDate: '2026-03-15',
          localMonth: '2026-03',
          executionId: 'en-minus',
          inputTokens: -2,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: -2,
          apiDurationMs: 0,
        }),
      ),
    );
    fs.writeFileSync(negSafeFile, `${negSafeRows.join('\n')}\n`, 'utf8');
    expect(fs.statSync(negSafeFile).size).toBeGreaterThan(1024 * 1024);
    const binPath = resolveSessionScanner()!;
    const out1 = execFileSync(
      binPath,
      [
        'aggregate-token-ledger',
        negSafeFile,
        '--since',
        '2026-03-01',
        '--threads',
        '1',
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    const out4 = execFileSync(
      binPath,
      [
        'aggregate-token-ledger',
        negSafeFile,
        '--since',
        '2026-03-01',
        '--threads',
        '4',
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    expect(JSON.parse(out4).days).toEqual(JSON.parse(out1).days);
    expect(out4 === out1).toBe(true);
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsNeg = await loadTokenUsageDailyByModel('2026-03-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsNeg = await loadTokenUsageDailyByModel('2026-03-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(rsNeg.get('2026-03-15')?.get('qwen3-coder-plus')?.inputTokens).toBe(
      9_007_199_254_740_990,
    );
    expect(serializeLedgerTable(rsNeg)).toEqual(serializeLedgerTable(jsNeg));
  });

  it('emits valid fallback JSON for non-finite 1e308 accumulation overflow without tainting sibling transcripts', async () => {
    const binPath = resolveSessionScanner()!;
    const infLedger = getTokenUsageFilePath('2026-02');
    fs.mkdirSync(path.dirname(infLedger), { recursive: true });
    fs.writeFileSync(
      infLedger,
      `${[
        JSON.stringify(
          makeTokenLedgerRow({
            id: 'inf-1',
            localDate: '2026-02-10',
            localMonth: '2026-02',
            inputTokens: 1e308,
            outputTokens: 0,
            totalTokens: 1e308,
          }),
        ),
        JSON.stringify(
          makeTokenLedgerRow({
            id: 'inf-2',
            localDate: '2026-02-10',
            localMonth: '2026-02',
            inputTokens: 1e308,
            outputTokens: 0,
            totalTokens: 1e308,
          }),
        ),
      ].join('\n')}\n`,
      'utf8',
    );
    const rawInfOut = execFileSync(
      binPath,
      ['aggregate-token-ledger', infLedger, '--since', '2026-02-01'],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(rawInfOut)).toEqual({ version: 1, status: 'fallback' });
    expect(
      await aggregateTokenUsageMonthWithRust(
        infLedger,
        '2026-02-01',
        fs.statSync(infLedger).size,
      ),
    ).toBeNull();

    const project = path.join(tmpHome, 'repo-overflow');
    const sInf = '99999999-9999-4999-8999-999999999904';
    const sOk = '99999999-9999-4999-8999-999999999905';
    const infTranscript = writeSessionTranscript(project, sInf, [
      makeTranscriptHeader(sInf, project, '2026-12-01T12:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sInf,
        cwd: project,
        timestamp: '2026-12-01T12:01:00.000Z',
        model: 'm1',
        durationMs: 10,
        input: 1e308,
        output: 0,
        total: 1e308,
      }),
      makeApiResponseLine({
        sessionId: sInf,
        cwd: project,
        timestamp: '2026-12-01T12:02:00.000Z',
        model: 'm1',
        durationMs: 10,
        input: 1e308,
        output: 0,
        total: 1e308,
      }),
    ]);
    const okTranscript = writeSessionTranscript(project, sOk, [
      makeTranscriptHeader(sOk, project, '2026-12-01T12:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sOk,
        cwd: project,
        timestamp: '2026-12-01T12:01:00.000Z',
        model: 'm1',
        durationMs: 10,
        input: 10,
        output: 5,
        total: 15,
      }),
    ]);
    const infBatch = await summarizeUsageTranscriptsWithRust([
      { filePath: infTranscript, size: fs.statSync(infTranscript).size },
      { filePath: okTranscript, size: fs.statSync(okTranscript).size },
    ]);
    expect(infBatch?.get(infTranscript)?.status).toBe('fallback');
    expect(infBatch?.get(okTranscript)?.status).toBe('ok');
  });

  it('falls back rather than silently dropping ledger rows with >256-deep nested fields or non-UTF-8 unknown keys', async () => {
    const binPath = resolveSessionScanner()!;

    // 1. 300-deep nested array in unknown extension field before any known key
    // (seen_mask === 0) plus a normal row, padded past the 256 KiB threshold.
    const deepArrFile = getTokenUsageFilePath('2026-07');
    fs.mkdirSync(path.dirname(deepArrFile), { recursive: true });
    const deepArray = `${'['.repeat(300)}0${']'.repeat(300)}`;
    const padStr = 'p'.repeat(263_000);
    const row1 = `{"ext":${deepArray},"pad":"${padStr}",${JSON.stringify(
      makeTokenLedgerRow({
        id: 'deep-1',
        localDate: '2026-07-10',
        localMonth: '2026-07',
        executionId: 'ed-1',
        inputTokens: 7,
        outputTokens: 4,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 11,
        apiDurationMs: 10,
      }),
    ).slice(1)}`;
    const row2 = JSON.stringify(
      makeTokenLedgerRow({
        id: 'deep-2',
        localDate: '2026-07-10',
        localMonth: '2026-07',
        executionId: 'ed-2',
        inputTokens: 7,
        outputTokens: 4,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 11,
        apiDurationMs: 10,
      }),
    );
    fs.writeFileSync(deepArrFile, `${row1}\n${row2}\n`, 'utf8');
    expect(fs.statSync(deepArrFile).size).toBeGreaterThan(256 * 1024);

    const rawDeepOut = execFileSync(
      binPath,
      ['aggregate-token-ledger', deepArrFile, '--since', '2026-07-01'],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(rawDeepOut)).toEqual({ version: 1, status: 'fallback' });

    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsDeep = await loadTokenUsageDailyByModel('2026-07-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsDeep = await loadTokenUsageDailyByModel('2026-07-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    expect(rsDeep.get('2026-07-10')?.get('qwen3-coder-plus')?.requests).toBe(2);
    expect(rsDeep.get('2026-07-10')?.get('qwen3-coder-plus')?.totalTokens).toBe(
      22,
    );
    expect(serializeLedgerTable(rsDeep)).toEqual(serializeLedgerTable(jsDeep));

    // 2. 300-deep nested object after a duplicate key (exercises depth-limit in
    // has_duplicate_or_valid_tail) + invalid UTF-8 byte in an unknown first key.
    const deepObjFile = path.join(tmpHome, 'deep-obj.jsonl');
    const deepObj = `${'{"a":'.repeat(300)}1${'}'.repeat(300)}`;
    fs.writeFileSync(
      deepObjFile,
      `{"schemaVersion":1,"schemaVersion":1,"obj":${deepObj}}\n`,
      'utf8',
    );
    expect(
      JSON.parse(
        execFileSync(
          binPath,
          ['aggregate-token-ledger', deepObjFile, '--since', '2026-07-01'],
          { encoding: 'utf8' },
        ),
      ),
    ).toEqual({ version: 1, status: 'fallback' });

    const badUtf8File = path.join(tmpHome, 'bad-utf8-key.jsonl');
    const prefix = Buffer.from('{"', 'utf8');
    const invalidByte = Buffer.from([0xff]);
    const suffix = Buffer.from(
      `":1,${JSON.stringify(
        makeTokenLedgerRow({
          id: 'utf8-1',
          localDate: '2026-07-11',
          localMonth: '2026-07',
          executionId: 'eu-1',
          inputTokens: 5,
          outputTokens: 6,
          totalTokens: 11,
        }),
      ).slice(1)}\n`,
      'utf8',
    );
    fs.writeFileSync(badUtf8File, Buffer.concat([prefix, invalidByte, suffix]));
    expect(
      JSON.parse(
        execFileSync(
          binPath,
          ['aggregate-token-ledger', badUtf8File, '--since', '2026-07-01'],
          { encoding: 'utf8' },
        ),
      ),
    ).toEqual({ version: 1, status: 'fallback' });

    // 3. Negative control: an ordinary truncated syntax-error row still stays on
    // the ok path without falling back.
    const truncFile = path.join(tmpHome, 'trunc-control.jsonl');
    fs.writeFileSync(
      truncFile,
      `${row2}\n{"schemaVersion":1,"id":"truncated\n`,
      'utf8',
    );
    const truncParsed = JSON.parse(
      execFileSync(
        binPath,
        ['aggregate-token-ledger', truncFile, '--since', '2026-07-01'],
        { encoding: 'utf8' },
      ),
    );
    expect(truncParsed.status).toBe('ok');
    expect(truncParsed.validCount).toBe(1);
    expect(truncParsed.dropped).toBe(0);
  });

  it('streams valid summarize-usage NDJSON frames across arbitrary stdout chunk boundaries (live, single-chunk coalesced, and fragmented reads)', async () => {
    const binPath = resolveSessionScanner()!;
    const project = path.join(tmpHome, 'repo-stream');
    const allPaths: string[] = [];
    for (let i = 0; i < 9; i++) {
      const sid = `77777777-7777-4777-8777-77777777770${i}`;
      allPaths.push(
        writeSessionTranscript(project, sid, [
          makeTranscriptHeader(sid, project, '2026-12-01T10:00:00.000Z'),
          makeApiResponseLine({
            sessionId: sid,
            cwd: project,
            timestamp: '2026-12-01T10:00:01.000Z',
            model: 'qwen-max',
            durationMs: 10,
            input: 10 + i,
            output: 5,
            total: 15 + i,
          }),
        ]),
      );
    }

    const runWithRechunkedStdout = async (
      mode: 'coalesced' | 'byte-by-byte',
    ) => {
      const rawOut = execFileSync(
        binPath,
        ['summarize-usage', '--files-stdin', '--threads', '1'],
        { input: `${allPaths.join('\n')}\n`, encoding: 'utf8' },
      );
      const decoded = rawOut
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(decoded).toHaveLength(allPaths.length + 2);
      expect(decoded[0]).toEqual({ version: 1, type: 'header' });
      expect(decoded[decoded.length - 1]).toEqual({ type: 'done' });

      const rechunkSpy = createFakeSpawn((c) => {
        if (mode === 'coalesced') {
          c.stdout.end(rawOut);
        } else {
          const buf = Buffer.from(rawOut, 'utf8');
          for (let off = 0; off < buf.length; off += 13) {
            c.stdout.write(buf.subarray(off, off + 13));
          }
          c.stdout.end();
        }
        c.emit('close', 0, null);
      });
      setUsageScannerSpawnForTesting(rechunkSpy as unknown as typeof spawn);
      try {
        return await summarizeUsageTranscriptsWithRust(
          allPaths.map((filePath) => ({
            filePath,
            size: fs.statSync(filePath).size,
          })),
        );
      } finally {
        setUsageScannerSpawnForTesting(undefined);
      }
    };

    const liveRes = await summarizeUsageTranscriptsWithRust(
      allPaths.map((filePath) => ({
        filePath,
        size: fs.statSync(filePath).size,
      })),
    );
    const coalescedRes = await runWithRechunkedStdout('coalesced');
    const splitRes = await runWithRechunkedStdout('byte-by-byte');

    expect(liveRes?.size).toBe(allPaths.length);
    for (const filePath of allPaths) {
      expect(liveRes?.get(filePath)?.status).toBe('ok');
    }
    expect(coalescedRes).toEqual(liveRes);
    expect(splitRes).toEqual(liveRes);
  });

  it('preserves first-seen day and model insertion order across >1 MiB parallel chunks for tied dashboard models', async () => {
    const binPath = resolveSessionScanner()!;
    const tiedFile = getTokenUsageFilePath('2026-06');
    fs.mkdirSync(path.dirname(tiedFile), { recursive: true });

    // Alternate `z` then `a` on 2026-06-10 (exact tie, >1 MiB for 4-thread chunking),
    // followed by an out-of-order earlier date 2026-06-09 with `a-earlier` tied with `z-later`.
    const rows: string[] = [];
    for (let i = 0; i < 2400; i++) {
      rows.push(
        JSON.stringify(
          makeTokenLedgerRow({
            id: `tz-${i}`,
            localDate: '2026-06-10',
            localMonth: '2026-06',
            executionId: `etz-${i}`,
            model: 'z',
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 2,
            apiDurationMs: 1,
          }),
        ),
        JSON.stringify(
          makeTokenLedgerRow({
            id: `ta-${i}`,
            localDate: '2026-06-10',
            localMonth: '2026-06',
            executionId: `eta-${i}`,
            model: 'a',
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 2,
            apiDurationMs: 1,
          }),
        ),
      );
    }
    // Out-of-order earlier date after 2026-06-10 with a tied 4800-token model
    rows.push(
      JSON.stringify(
        makeTokenLedgerRow({
          id: 'earlier-day-tie',
          localDate: '2026-06-09',
          localMonth: '2026-06',
          executionId: 'et-early',
          model: 'a-earlier-day',
          inputTokens: 4800,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 4800,
          apiDurationMs: 1,
        }),
      ),
    );
    fs.writeFileSync(tiedFile, `${rows.join('\n')}\n`, 'utf8');
    expect(fs.statSync(tiedFile).size).toBeGreaterThan(1024 * 1024);

    const out1 = execFileSync(
      binPath,
      [
        'aggregate-token-ledger',
        tiedFile,
        '--since',
        '2026-06-01',
        '--threads',
        '1',
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    const out4 = execFileSync(
      binPath,
      [
        'aggregate-token-ledger',
        tiedFile,
        '--since',
        '2026-06-01',
        '--threads',
        '4',
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    expect(JSON.parse(out4).days).toEqual(JSON.parse(out1).days);
    expect(out4 === out1).toBe(true);

    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    const rsTable = await loadTokenUsageDailyByModel('2026-06-01');
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsTable = await loadTokenUsageDailyByModel('2026-06-01');
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    expect([...rsTable.keys()]).toEqual(['2026-06-10', '2026-06-09']);
    expect([...(rsTable.get('2026-06-10')?.keys() ?? [])]).toEqual(['z', 'a']);
    expect(serializeLedgerTable(rsTable)).toEqual(
      serializeLedgerTable(jsTable),
    );

    const rsDash = buildUsageDashboard([], { range: 'all' }, rsTable);
    const jsDash = buildUsageDashboard([], { range: 'all' }, jsTable);
    rsDash.generatedAt = jsDash.generatedAt;
    expect(rsDash.models.map((m) => m.model)).toEqual([
      'z',
      'a',
      'a-earlier-day',
    ]);
    expect(rsDash).toEqual(jsDash);
  });

  it('rejects a Rust summary and re-runs JS when header cwd resolves a different afterMs than dispatched (post-return boundary recheck)', async () => {
    const projectA = path.join(tmpHome, 'proj-after-a');
    const projectB = path.join(tmpHome, 'proj-after-b');
    const sid = '66666666-6666-4666-8666-666666666601';

    // Persist two runScoped records for the same sessionId with different
    // afterMs boundaries: projectA at 10:02:00 and projectB at 10:08:00.
    // The transcript sits under projectA's storage dir (so Phase 2 dispatches
    // sentAfterMs = 10:02:00), while its authoritative header cwd is projectB
    // (so expectedAfterMs = 10:08:00). The edit tool at 10:05:00 was filtered
    // out by Rust under 10:02:00 and MUST be restored when TS rejects the
    // mismatching Rust summary and falls back to summarizeTranscriptFile.
    const t1 = Date.parse('2026-12-01T10:02:00.000Z');
    const t2 = Date.parse('2026-12-01T10:08:00.000Z');
    const makePersistedRun = (project: string, ts: number, execId: string) =>
      JSON.stringify({
        version: 1,
        sessionId: sid,
        timestamp: ts,
        startTime: Date.parse('2026-12-01T10:00:00.000Z'),
        project,
        durationMs: ts - Date.parse('2026-12-01T10:00:00.000Z'),
        totalLatencyMs: 50,
        models: {
          'qwen-max': {
            requests: 1,
            inputTokens: 10,
            outputTokens: 5,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 15,
            totalLatencyMs: 50,
          },
        },
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        requestExecutionIds: [execId],
        successfulRequestExecutionIds: [execId],
        runScoped: true,
      });
    fs.writeFileSync(
      path.join(tmpHome, '.qwen', 'usage_record.jsonl'),
      `${makePersistedRun(projectA, t1, 'exec-a')}\n${makePersistedRun(projectB, t2, 'exec-b')}\n`,
      'utf8',
    );

    // Store transcript under projectA's dir with header cwd = projectB
    const transcriptPath = writeSessionTranscript(projectA, sid, [
      makeTranscriptHeader(sid, projectB, '2026-12-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sid,
        cwd: projectB,
        timestamp: '2026-12-01T10:01:00.000Z',
        executionId: 'exec-b',
        model: 'qwen-max',
        durationMs: 50,
        input: 10,
        output: 5,
        total: 15,
      }),
      makeToolCallLine({
        sessionId: sid,
        cwd: projectB,
        timestamp: '2026-12-01T10:05:00.000Z',
        functionName: 'edit',
        success: true,
        durationMs: 25,
      }),
    ]);

    // Direct witness: prove Rust actually returns status:'ok' (not fallback)
    // with cwd = projectB and filters out the 10:05 edit tool under afterMs = t1,
    // so the parity assertion below pins the post-return expectedAfterMs !== sentAfterMs
    // rejection branch rather than a generic fallback path.
    const direct = await summarizeUsageTranscriptsWithRust([
      {
        filePath: transcriptPath,
        size: fs.statSync(transcriptPath).size,
        afterMs: t1,
      },
    ]);
    const directRes = direct?.get(transcriptPath);
    expect(directRes?.status).toBe('ok');
    if (directRes?.status === 'ok') {
      expect(directRes.data.cwd).toBe(projectB);
      expect(directRes.data.toolTotalCalls).toBe(0);
      expect(directRes.data.toolsByName.some((t) => t.name === 'edit')).toBe(
        false,
      );
    }

    const recs = await runUsageHistoryParity({
      sinceMs: 0,
      readAt: Date.parse('2026-12-02T00:00:00.000Z'),
    });
    expect(
      recs.some(
        (r) => r.project === projectB && r.tools.byName['edit']?.count === 1,
      ),
    ).toBe(true);
  });

  it('discovers across multiple project dirs, skips unchanged files via exact fingerprints, and re-scans only mutated files', async () => {
    process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'] = '0';
    const projA = path.join(tmpHome, 'disc-a');
    const projB = path.join(tmpHome, 'disc-b');
    const projectsDir = path.join(Storage.getGlobalQwenDir(), 'projects');
    // An unrelated project directory without a chats/ subdirectory
    fs.mkdirSync(path.join(projectsDir, 'no-chats-dir'), { recursive: true });

    const sidA = '19604000-0000-4000-8000-000000000001';
    const sidB = '19604000-0000-4000-8000-000000000002';
    const sidOld = '19604000-0000-4000-8000-000000000003';
    const sidExempt = '19604000-0000-4000-8000-000000000004';

    const pathA = writeSessionTranscript(projA, sidA, [
      makeTranscriptHeader(sidA, projA, '2026-12-05T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sidA,
        cwd: projA,
        timestamp: '2026-12-05T10:00:05.000Z',
        model: 'qwen3-coder',
        durationMs: 120,
        input: 100,
        output: 40,
        cached: 10,
        thoughts: 0,
        total: 140,
        executionId: 'disc-a-1',
      }),
    ]);
    const pathB = writeSessionTranscript(projB, sidB, [
      makeTranscriptHeader(sidB, projB, '2026-12-05T11:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sidB,
        cwd: projB,
        timestamp: '2026-12-05T11:00:05.000Z',
        model: 'qwen3-coder',
        durationMs: 200,
        input: 200,
        output: 50,
        cached: 0,
        thoughts: 0,
        total: 250,
        executionId: 'disc-b-1',
      }),
    ]);
    // Ignored ledger sidecar in the same chats dir
    fs.writeFileSync(
      path.join(path.dirname(pathA), `${sidA}.ledger.jsonl`),
      '{"ignored":true}\n',
      'utf8',
    );
    const pathOld = writeSessionTranscript(projA, sidOld, [
      makeTranscriptHeader(sidOld, projA, '2026-10-01T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sidOld,
        cwd: projA,
        timestamp: '2026-10-01T10:00:05.000Z',
        model: 'qwen3-coder',
        durationMs: 50,
        input: 10,
        output: 5,
        cached: 0,
        thoughts: 0,
        total: 15,
        executionId: 'disc-old-1',
      }),
    ]);
    const pathExempt = writeSessionTranscript(projB, sidExempt, [
      makeTranscriptHeader(sidExempt, projB, '2026-10-02T10:00:00.000Z'),
      makeApiResponseLine({
        sessionId: sidExempt,
        cwd: projB,
        timestamp: '2026-10-02T10:00:05.000Z',
        model: 'qwen3-coder',
        durationMs: 60,
        input: 20,
        output: 10,
        cached: 0,
        thoughts: 0,
        total: 30,
        executionId: 'disc-exempt-1',
      }),
    ]);

    const oldDate = new Date('2026-10-01T10:00:05.000Z');
    fs.utimesSync(pathOld, oldDate, oldDate);
    fs.utimesSync(pathExempt, oldDate, oldDate);

    const sinceMs = Date.parse('2026-11-15T00:00:00.000Z');
    const coldDisc = await discoverAndSummarizeUsageWithRust({
      projectsDir,
      sinceMs,
      exemptPaths: new Set([pathExempt]),
    });
    expect(coldDisc).not.toBeNull();
    expect(
      coldDisc!.dirErrors.some((e) => e.dir.includes('no-chats-dir')),
    ).toBe(true);
    const byPath = new Map<
      string,
      (typeof coldDisc extends null
        ? never
        : NonNullable<typeof coldDisc>['entries'][number]) & {
        meta: { path: string };
      }
    >();
    for (const entry of coldDisc!.entries) {
      if (entry.kind === 'scanned' || entry.kind === 'old') {
        byPath.set(entry.meta.path, entry);
      }
    }
    expect(byPath.get(pathOld)?.kind).toBe('old');
    expect(byPath.get(pathA)?.kind).toBe('scanned');
    expect(byPath.get(pathB)?.kind).toBe('scanned');
    expect(byPath.get(pathExempt)?.kind).toBe('scanned');
    expect(
      byPath.has(path.join(path.dirname(pathA), `${sidA}.ledger.jsonl`)),
    ).toBe(false);

    // Build exact fingerprints from the cold discovery pass and mutate only pathB
    const fingerprints = new Map<
      string,
      { size: number; mtimeMs: number; mtimeSecs: number; mtimeNanos: number }
    >();
    for (const entry of coldDisc!.entries) {
      if (entry.kind === 'scanned') {
        fingerprints.set(entry.meta.path, {
          size: entry.meta.size,
          mtimeMs: entry.meta.mtimeMs,
          mtimeSecs: entry.meta.mtimeSecs,
          mtimeNanos: entry.meta.mtimeNanos,
        });
      }
    }
    fs.appendFileSync(
      pathB,
      `${makeApiResponseLine({
        sessionId: sidB,
        cwd: projB,
        timestamp: '2026-12-05T11:01:05.000Z',
        model: 'qwen3-coder',
        durationMs: 100,
        input: 300,
        output: 60,
        cached: 0,
        thoughts: 0,
        total: 360,
        executionId: 'disc-b-2',
      })}\n`,
      'utf8',
    );

    const warmDisc = await discoverAndSummarizeUsageWithRust({
      projectsDir,
      sinceMs,
      exemptPaths: new Set([pathExempt]),
      cachedFingerprints: fingerprints,
    });
    expect(warmDisc).not.toBeNull();
    const warmByPath = new Map<
      string,
      NonNullable<typeof warmDisc>['entries'][number]
    >();
    for (const entry of warmDisc!.entries) {
      if (
        entry.kind === 'scanned' ||
        entry.kind === 'unchanged' ||
        entry.kind === 'old'
      ) {
        warmByPath.set(entry.meta.path, entry);
      }
    }
    expect(warmByPath.get(pathA)?.kind).toBe('unchanged');
    expect(warmByPath.get(pathExempt)?.kind).toBe('unchanged');
    expect(warmByPath.get(pathOld)?.kind).toBe('old');
    const warmB = warmByPath.get(pathB);
    expect(warmB?.kind).toBe('scanned');
    if (warmB?.kind === 'scanned' && warmB.outcome.status === 'ok') {
      expect(warmB.outcome.data.models[0]?.requests).toBe(2);
      expect(warmB.outcome.data.models[0]?.totalTokens).toBe(610);
    }

    // End-to-end loadUsageHistoryWithLive cold + warm parity against JS
    const readAt = Date.parse('2026-12-06T00:00:00.000Z');
    const recsCold = await runUsageHistoryParity({ sinceMs, readAt });
    expect(recsCold.map((r) => r.sessionId).sort()).toEqual(
      [sidA, sidB].sort(),
    );
    // Warm load with live cache populated by native discovery must match JS
    const warmSpawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(warmSpawnSpy as unknown as typeof spawn);
    const warmLive = await loadUsageHistoryWithLive({ sinceMs, readAt });
    expect(warmSpawnSpy).toHaveBeenCalledTimes(1);
    expect(warmSpawnSpy.mock.calls[0]?.[1]).toContain('--projects-dir');
    expect(warmLive).toEqual(recsCold);
  });

  it('preserves exact execution-ID parity across all-success, partial-error delta, majority-error, and pure-error transcripts', async () => {
    const project = path.join(tmpHome, 'exec-compress');
    const mkApiErr = (sid: string, ts: string, execId: string) =>
      JSON.stringify({
        uuid: `${execId}-err`,
        parentUuid: null,
        sessionId: sid,
        timestamp: ts,
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: project,
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_error',
            'event.timestamp': ts,
            execution_id: execId,
            model: 'qwen3-coder',
            duration_ms: 40,
          },
        },
      });
    const mkApiOk = (sid: string, ts: string, execId: string) =>
      makeApiResponseLine({
        sessionId: sid,
        cwd: project,
        timestamp: ts,
        model: 'qwen3-coder',
        durationMs: 50,
        input: 10,
        output: 5,
        cached: 0,
        thoughts: 0,
        total: 15,
        executionId: execId,
      });

    const sidAllOk = '19604000-0000-4000-8000-000000000011';
    const sidFewErr = '19604000-0000-4000-8000-000000000012';
    const sidManyErr = '19604000-0000-4000-8000-000000000013';
    const sidOnlyErr = '19604000-0000-4000-8000-000000000014';

    writeSessionTranscript(project, sidAllOk, [
      makeTranscriptHeader(sidAllOk, project, '2026-12-05T10:00:00.000Z'),
      mkApiOk(sidAllOk, '2026-12-05T10:00:01.000Z', 'ok-b'),
      mkApiOk(sidAllOk, '2026-12-05T10:00:02.000Z', 'ok-a'),
    ]);
    writeSessionTranscript(project, sidFewErr, [
      makeTranscriptHeader(sidFewErr, project, '2026-12-05T10:00:00.000Z'),
      mkApiOk(sidFewErr, '2026-12-05T10:00:01.000Z', 'f-1'),
      mkApiOk(sidFewErr, '2026-12-05T10:00:02.000Z', 'f-2'),
      mkApiOk(sidFewErr, '2026-12-05T10:00:03.000Z', 'f-3'),
      mkApiErr(sidFewErr, '2026-12-05T10:00:04.000Z', 'f-err'),
    ]);
    writeSessionTranscript(project, sidManyErr, [
      makeTranscriptHeader(sidManyErr, project, '2026-12-05T10:00:00.000Z'),
      mkApiOk(sidManyErr, '2026-12-05T10:00:01.000Z', 'm-ok'),
      mkApiErr(sidManyErr, '2026-12-05T10:00:02.000Z', 'm-e1'),
      mkApiErr(sidManyErr, '2026-12-05T10:00:03.000Z', 'm-e2'),
      mkApiErr(sidManyErr, '2026-12-05T10:00:04.000Z', 'm-e3'),
    ]);
    writeSessionTranscript(project, sidOnlyErr, [
      makeTranscriptHeader(sidOnlyErr, project, '2026-12-05T10:00:00.000Z'),
      mkApiErr(sidOnlyErr, '2026-12-05T10:00:01.000Z', 'e-only'),
    ]);

    const recs = await runUsageHistoryParity({
      sinceMs: 0,
      readAt: Date.parse('2026-12-06T00:00:00.000Z'),
    });
    const byId = new Map(recs.map((r) => [r.sessionId, r] as const));
    expect(byId.get(sidAllOk)?.requestExecutionIds).toEqual(['ok-a', 'ok-b']);
    expect(byId.get(sidAllOk)?.successfulRequestExecutionIds).toEqual([
      'ok-a',
      'ok-b',
    ]);
    expect(byId.get(sidFewErr)?.requestExecutionIds).toEqual([
      'f-1',
      'f-2',
      'f-3',
      'f-err',
    ]);
    expect(byId.get(sidFewErr)?.successfulRequestExecutionIds).toEqual([
      'f-1',
      'f-2',
      'f-3',
    ]);
    expect(byId.get(sidManyErr)?.requestExecutionIds).toEqual([
      'm-e1',
      'm-e2',
      'm-e3',
      'm-ok',
    ]);
    expect(byId.get(sidManyErr)?.successfulRequestExecutionIds).toEqual([
      'm-ok',
    ]);
    expect(byId.get(sidOnlyErr)?.requestExecutionIds).toEqual(['e-only']);
    expect(byId.get(sidOnlyErr)?.successfulRequestExecutionIds).toBeUndefined();
  });

  it('omits execution IDs on standalone transcripts in loadUsageDashboardSources while preserving dedup, ledger evidence, cache upgrade, renamed collisions, and multi-root parity', async () => {
    process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'] = '0';
    const now = new Date();
    const ts = new Date(now.getTime() - 60_000).toISOString();
    const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const project = path.join(tmpHome, 'omit-exec-proj');

    const sidStandalone = '19604000-0000-4000-8000-000000000021';
    const sidInLedger = '19604000-0000-4000-8000-000000000022';
    const sidUnidentified = '19604000-0000-4000-8000-000000000023';
    const sidRenamedHeader = '19604000-0000-4000-8000-000000000024';

    writeSessionTranscript(project, sidStandalone, [
      makeTranscriptHeader(sidStandalone, project, ts),
      makeApiResponseLine({
        sessionId: sidStandalone,
        cwd: project,
        timestamp: ts,
        model: 'qwen3-coder',
        durationMs: 100,
        input: 100,
        output: 50,
        cached: 0,
        thoughts: 0,
        total: 150,
        executionId: 'standalone-exec-1',
      }),
    ]);
    writeSessionTranscript(project, sidInLedger, [
      makeTranscriptHeader(sidInLedger, project, ts),
      makeApiResponseLine({
        sessionId: sidInLedger,
        cwd: project,
        timestamp: ts,
        model: 'qwen3-coder',
        durationMs: 100,
        input: 200,
        output: 60,
        cached: 0,
        thoughts: 0,
        total: 260,
        executionId: 'ledger-exec-1',
      }),
    ]);
    writeSessionTranscript(project, sidUnidentified, [
      makeTranscriptHeader(sidUnidentified, project, ts),
      makeApiResponseLine({
        sessionId: sidUnidentified,
        cwd: project,
        timestamp: ts,
        model: 'qwen3-coder',
        durationMs: 100,
        input: 300,
        output: 70,
        cached: 0,
        thoughts: 0,
        total: 370,
        executionId: 'unid-exec-1',
      }),
    ]);
    // Two differently named files sharing one header sessionId
    const chatsDir = path.join(new Storage(project).getProjectDir(), 'chats');
    fs.writeFileSync(
      path.join(chatsDir, 'renamed-copy-a.jsonl'),
      `${[
        makeTranscriptHeader(sidRenamedHeader, project, ts),
        makeApiResponseLine({
          sessionId: sidRenamedHeader,
          cwd: project,
          timestamp: ts,
          model: 'qwen3-coder',
          durationMs: 50,
          input: 10,
          output: 5,
          cached: 0,
          thoughts: 0,
          total: 15,
          executionId: 'renamed-exec-1',
        }),
      ].join('\n')}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(chatsDir, 'renamed-copy-b.jsonl'),
      `${[
        makeTranscriptHeader(sidRenamedHeader, project, ts),
        makeApiResponseLine({
          sessionId: sidRenamedHeader,
          cwd: project,
          timestamp: ts,
          model: 'qwen3-coder',
          durationMs: 50,
          input: 10,
          output: 5,
          cached: 0,
          thoughts: 0,
          total: 15,
          executionId: 'renamed-exec-1',
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    // Seed token ledger with one identified row (sidInLedger) and one
    // unidentified row (sidUnidentified)
    const localMonth = localDate.slice(0, 7);
    const ledgerPath = getTokenUsageFilePath(localMonth);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${[
        JSON.stringify({
          schemaVersion: 1,
          id: 'row-identified-1',
          timestamp: ts,
          localDate,
          localMonth,
          sessionId: sidInLedger,
          executionId: 'ledger-exec-1',
          model: 'qwen3-coder',
          authType: AuthType.USE_OPENAI,
          source: 'main',
          inputTokens: 200,
          outputTokens: 60,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 260,
          apiDurationMs: 100,
        }),
        JSON.stringify({
          schemaVersion: 1,
          id: 'row-unidentified-1',
          timestamp: ts,
          localDate,
          localMonth,
          sessionId: sidUnidentified,
          model: 'qwen3-coder',
          authType: AuthType.USE_OPENAI,
          source: 'main',
          inputTokens: 300,
          outputTokens: 70,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 370,
          apiDurationMs: 100,
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    // 1. Rust loadUsageDashboardSources omits standalone IDs, preserves
    //    ledger-evidenced / unidentified / colliding-header IDs
    const rustSources = await loadUsageDashboardSources();
    expect(
      rustSources.ledgerDaily.get(localDate)?.get('qwen3-coder')?.requests,
    ).toBe(2);
    const bySession = new Map(
      rustSources.records.map((r) => [r.sessionId, r] as const),
    );
    expect(bySession.get(sidStandalone)?.requestExecutionIds).toBeUndefined();
    expect(
      bySession.get(sidStandalone)?.successfulRequestExecutionIds,
    ).toBeUndefined();
    expect(bySession.get(sidInLedger)?.requestExecutionIds).toEqual([
      'ledger-exec-1',
    ]);
    expect(bySession.get(sidUnidentified)?.requestExecutionIds).toEqual([
      'unid-exec-1',
    ]);
    expect(bySession.get(sidRenamedHeader)?.requestExecutionIds).toEqual([
      'renamed-exec-1',
    ]);

    // 2. Subsequent full loadUsageHistoryWithLive on the warm cache MUST NOT
    //    reuse omitted-ID cache entries and must return complete execution IDs
    const hydratedLive = await loadUsageHistoryWithLive({ sinceMs: 0 });
    const standaloneHydrated = hydratedLive.find(
      (r) => r.sessionId === sidStandalone,
    );
    expect(standaloneHydrated?.requestExecutionIds).toEqual([
      'standalone-exec-1',
    ]);
    expect(standaloneHydrated?.successfulRequestExecutionIds).toEqual([
      'standalone-exec-1',
    ]);

    // 3. Full dashboard output matches JS authority bit-for-bit
    _resetReplayCacheForTest();
    const rustDashSources = await loadUsageDashboardSources();
    const rustDash = buildUsageDashboard(
      rustDashSources.records,
      { range: 'month' },
      rustDashSources.ledgerDaily,
      rustDashSources.runtimeScopes,
    );

    _resetReplayCacheForTest();
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsDashSources = await loadUsageDashboardSources();
    const jsDash = buildUsageDashboard(
      jsDashSources.records,
      { range: 'month' },
      jsDashSources.ledgerDaily,
      jsDashSources.runtimeScopes,
    );
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    expect({ ...rustDash, generatedAt: '' }).toEqual({
      ...jsDash,
      generatedAt: '',
    });

    // 4. Multi-root collision: same sessionId across two roots triggers
    //    hydration so cross-root dedup matches JS exactly
    const rootB = path.join(tmpHome, 'runtime-b');
    const rootBChats = path.join(
      new Storage(project, rootB).getProjectDir(),
      'chats',
    );
    fs.mkdirSync(rootBChats, { recursive: true });
    fs.writeFileSync(
      path.join(rootBChats, `${sidStandalone}.jsonl`),
      `${[
        makeTranscriptHeader(sidStandalone, project, ts),
        makeApiResponseLine({
          sessionId: sidStandalone,
          cwd: project,
          timestamp: ts,
          model: 'qwen3-coder',
          durationMs: 100,
          input: 100,
          output: 50,
          cached: 0,
          thoughts: 0,
          total: 150,
          executionId: 'standalone-exec-1',
        }),
      ].join('\n')}\n`,
      'utf8',
    );
    _resetReplayCacheForTest();
    const rustMulti = await loadUsageDashboardSources([
      Storage.getGlobalQwenDir(),
      rootB,
    ]);
    const rustMultiDash = buildUsageDashboard(
      rustMulti.records,
      { range: 'month' },
      rustMulti.ledgerDaily,
      rustMulti.runtimeScopes,
    );

    _resetReplayCacheForTest();
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsMulti = await loadUsageDashboardSources([
      Storage.getGlobalQwenDir(),
      rootB,
    ]);
    const jsMultiDash = buildUsageDashboard(
      jsMulti.records,
      { range: 'month' },
      jsMulti.ledgerDaily,
      jsMulti.runtimeScopes,
    );
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    expect({ ...rustMultiDash, generatedAt: '' }).toEqual({
      ...jsMultiDash,
      generatedAt: '',
    });

    // 5. Overflowed (>10,000 rows) ledger with unidentified row for sidUnidentified:
    //    execution IDs are omitted on sidUnidentified, yet the 1-bit
    //    hasRequestExecutionIds flag preserves the exact ledgerCoversModel guard
    //    on both cold and warm cache loads.
    const fillerRows: string[] = [];
    for (let i = 0; i <= MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS; i++) {
      fillerRows.push(
        JSON.stringify({
          schemaVersion: 1,
          id: `filler-${i}`,
          timestamp: ts,
          localDate,
          localMonth,
          sessionId: 'filler-session-id',
          executionId: `filler-exec-${i}`,
          model: 'qwen3-coder',
          authType: AuthType.USE_OPENAI,
          source: 'main',
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 2,
          apiDurationMs: 1,
        }),
      );
    }
    fillerRows.push(
      JSON.stringify({
        schemaVersion: 1,
        id: 'row-unidentified-overflow',
        timestamp: ts,
        localDate,
        localMonth,
        sessionId: sidUnidentified,
        model: 'qwen3-coder',
        authType: AuthType.USE_OPENAI,
        source: 'main',
        inputTokens: 300,
        outputTokens: 70,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 370,
        apiDurationMs: 100,
      }),
    );
    fs.writeFileSync(ledgerPath, `${fillerRows.join('\n')}\n`, 'utf8');

    _resetReplayCacheForTest();
    const rustOverflowCold = await loadUsageDashboardSources();
    expect(
      isCompleteLedgerExecutionEvidence(rustOverflowCold.ledgerDaily),
    ).toBe(false);
    const unidRecCold = rustOverflowCold.records.find(
      (r) => r.sessionId === sidUnidentified,
    );
    expect(unidRecCold?.requestExecutionIds).toBeUndefined();
    const rustOverflowColdDash = buildUsageDashboard(
      rustOverflowCold.records,
      { range: 'month' },
      rustOverflowCold.ledgerDaily,
      rustOverflowCold.runtimeScopes,
    );
    // Warm cache load must preserve the 1-bit hasRequestExecutionIds flag too
    const rustOverflowWarm = await loadUsageDashboardSources();
    const rustOverflowWarmDash = buildUsageDashboard(
      rustOverflowWarm.records,
      { range: 'month' },
      rustOverflowWarm.ledgerDaily,
      rustOverflowWarm.runtimeScopes,
    );

    _resetReplayCacheForTest();
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsOverflow = await loadUsageDashboardSources();
    const jsOverflowDash = buildUsageDashboard(
      jsOverflow.records,
      { range: 'month' },
      jsOverflow.ledgerDaily,
      jsOverflow.runtimeScopes,
    );
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    expect({ ...rustOverflowColdDash, generatedAt: '' }).toEqual({
      ...jsOverflowDash,
      generatedAt: '',
    });
    expect({ ...rustOverflowWarmDash, generatedAt: '' }).toEqual({
      ...jsOverflowDash,
      generatedAt: '',
    });
  });

  it('fast single-pass non-telemetry prefilter matches JS on >192 KiB payloads with nested forkedFrom/ui_telemetry, raw U+2028, and lifecycle telemetry rows', async () => {
    const project = path.join(tmpHome, 'fast-prefilter');
    const bigPad = 'x'.repeat(210 * 1024);
    const sidFast = '19604000-0000-4000-8000-000000000031';
    const sidU2028 = '19604000-0000-4000-8000-000000000032';

    const fastPath = writeSessionTranscript(project, sidFast, [
      makeTranscriptHeader(sidFast, project, '2026-12-05T10:00:00.000Z'),
      // >192 KiB non-telemetry line embedding both "forkedFrom" and "ui_telemetry"
      JSON.stringify({
        uuid: 'big-non-tel',
        parentUuid: null,
        sessionId: sidFast,
        timestamp: '2026-12-05T10:00:02.000Z',
        type: 'user',
        cwd: project,
        message: {
          role: 'user',
          parts: [
            {
              text: `${bigPad} "forkedFrom":"nested" "ui_telemetry"`,
            },
          ],
        },
      }),
      // >192 KiB top-level forkedFrom line -> must be dropped cleanly on fast path
      JSON.stringify({
        uuid: 'big-forked',
        forkedFrom: 'parent-session',
        sessionId: sidFast,
        timestamp: '2026-12-05T10:00:03.000Z',
        type: 'user',
        cwd: project,
        message: { role: 'user', parts: [{ text: bigPad }] },
      }),
      // Lifecycle telemetry rows (must be zero-alloc skipped)
      ...(
        ['request_lifecycle', 'tool_lifecycle', 'hook_lifecycle'] as const
      ).map((name, idx) =>
        JSON.stringify({
          uuid: `lc-${idx}`,
          parentUuid: null,
          sessionId: sidFast,
          timestamp: `2026-12-05T10:00:0${idx + 4}.000Z`,
          type: 'system',
          subtype: 'ui_telemetry',
          cwd: project,
          systemPayload: {
            uiEvent: {
              'event.name': name,
              'event.timestamp': `2026-12-05T10:00:0${idx + 4}.000Z`,
              execution_id: `lc-exec-${idx}`,
              model: 'qwen3-coder',
            },
          },
        }),
      ),
      makeApiResponseLine({
        sessionId: sidFast,
        cwd: project,
        timestamp: '2026-12-05T10:00:10.000Z',
        model: 'qwen3-coder',
        durationMs: 111,
        input: 55,
        output: 22,
        cached: 11,
        thoughts: 0,
        total: 77,
        executionId: 'fast-exec-1',
      }),
    ]);

    // >192 KiB line carrying raw UTF-8 U+2028 inside string -> must fail closed to fallback
    const u2028Path = writeSessionTranscript(project, sidU2028, [
      makeTranscriptHeader(sidU2028, project, '2026-12-05T10:00:00.000Z'),
      `{"uuid":"u2028","sessionId":"${sidU2028}","timestamp":"2026-12-05T10:00:05.000Z","type":"user","cwd":${JSON.stringify(project)},"text":"${bigPad}\u2028tail"}`,
      makeApiResponseLine({
        sessionId: sidU2028,
        cwd: project,
        timestamp: '2026-12-05T10:00:10.000Z',
        model: 'qwen3-coder',
        durationMs: 90,
        input: 30,
        output: 10,
        cached: 0,
        thoughts: 0,
        total: 40,
        executionId: 'u2028-exec-1',
      }),
    ]);

    const direct = await summarizeUsageTranscriptsWithRust([
      { filePath: fastPath, size: fs.statSync(fastPath).size },
      { filePath: u2028Path, size: fs.statSync(u2028Path).size },
    ]);
    expect(direct?.get(fastPath)?.status).toBe('ok');
    expect(direct?.get(u2028Path)?.status).toBe('fallback');

    const recs = await runUsageHistoryParity({
      sinceMs: 0,
      readAt: Date.parse('2026-12-06T00:00:00.000Z'),
    });
    expect(recs.map((r) => r.sessionId).sort()).toEqual(
      [sidFast, sidU2028].sort(),
    );
  });

  it('activates native discovery automatically at the default 32-dir threshold and invalidates fingerprints on mtime-only and size-only edits', async () => {
    delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    const projectsDir = path.join(Storage.getGlobalQwenDir(), 'projects');
    for (let i = 0; i < 31; i++) {
      fs.mkdirSync(
        path.join(projectsDir, `dir-${String(i).padStart(2, '0')}`),
        {
          recursive: true,
        },
      );
    }
    const proj = path.join(tmpHome, 'fp-threshold');
    const sid = '19604000-0000-4000-8000-000000000041';
    const ts = '2026-12-08T10:00:00.000Z';
    const fp = writeSessionTranscript(proj, sid, [
      makeTranscriptHeader(sid, proj, ts),
      makeApiResponseLine({
        sessionId: sid,
        cwd: proj,
        timestamp: ts,
        model: 'qwen3-coder',
        durationMs: 50,
        input: 100,
        output: 10,
        cached: 0,
        thoughts: 0,
        total: 110,
        executionId: 'fp-1',
      }),
    ]);

    // 32 project dirs total (31 empty + 1 with transcript) -> meets default threshold
    const spawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(spawnSpy as unknown as typeof spawn);
    const readAt = Date.parse('2026-12-09T00:00:00.000Z');
    const r1 = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0]?.[1]).toContain('--projects-dir');
    expect(r1[0]?.models['qwen3-coder']?.inputTokens).toBe(100);

    // Same-byte-length edit with bumped mtime must invalidate cached fingerprint
    const content1 = fs.readFileSync(fp, 'utf8');
    const content2 = `${[
      makeTranscriptHeader(sid, proj, ts),
      makeApiResponseLine({
        sessionId: sid,
        cwd: proj,
        timestamp: ts,
        model: 'qwen3-coder',
        durationMs: 50,
        input: 200,
        output: 10,
        cached: 0,
        thoughts: 0,
        total: 210,
        executionId: 'fp-1',
      }),
    ].join('\n')}\n`;
    expect(Buffer.byteLength(content2)).toBe(Buffer.byteLength(content1));
    const st1 = fs.statSync(fp);
    fs.writeFileSync(fp, content2, 'utf8');
    const bumped = new Date(st1.mtimeMs + 10);
    fs.utimesSync(fp, bumped, bumped);

    const r2 = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    expect(r2[0]?.models['qwen3-coder']?.inputTokens).toBe(200);

    // Same mtime with changed byte length must also invalidate cached fingerprint
    const content3 = `${[
      makeTranscriptHeader(sid, proj, ts),
      makeApiResponseLine({
        sessionId: sid,
        cwd: proj,
        timestamp: ts,
        model: 'qwen3-coder',
        durationMs: 50,
        input: 2000,
        output: 10,
        cached: 0,
        thoughts: 0,
        total: 2010,
        executionId: 'fp-1',
      }),
    ].join('\n')}\n`;
    fs.writeFileSync(fp, content3, 'utf8');
    fs.utimesSync(fp, bumped, bumped);

    const r3 = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    expect(r3[0]?.models['qwen3-coder']?.inputTokens).toBe(2000);
  });

  it('switches a single-directory workspace to native discovery once cachedCountForRoot meets the default 32 threshold', async () => {
    delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    const proj = path.join(tmpHome, 'single-large-proj');
    const chatsDir = path.join(new Storage(proj).getProjectDir(), 'chats');
    const ts = '2026-12-08T10:00:00.000Z';
    // Exactly 32 cached entries pins the `>= minDirs` boundary: a `>` or
    // `>= minDirs + 2` regression must drop the warm flip below.
    for (let i = 0; i < 32; i++) {
      const sid = `19604000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      writeSessionTranscript(proj, sid, [
        makeTranscriptHeader(sid, proj, ts),
        makeApiResponseLine({
          sessionId: sid,
          cwd: proj,
          timestamp: ts,
          model: 'qwen3-coder',
          durationMs: 10,
          input: 10,
          output: 5,
          cached: 0,
          thoughts: 0,
          total: 15,
          executionId: `ex-${i}`,
        }),
      ]);
    }

    const spawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(spawnSpy as unknown as typeof spawn);
    const readAt = Date.parse('2026-12-09T00:00:00.000Z');

    // Cold load: only 1 project directory (< 32) and 0 cached entries -> Node discovery + --files-stdin
    const coldRecs = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    expect(coldRecs).toHaveLength(32);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0]?.[1]).toContain('--files-stdin');
    expect(spawnSpy.mock.calls[0]?.[1]).not.toContain('--projects-dir');

    // Warm load: still 1 project directory (< 32), but cachedCountForRoot = 32 (>= 32) -> native --projects-dir.
    // Spy the Node fallback I/O so a native pass that spawns but then fails
    // (returns null) cannot masquerade as a successful native contribution:
    // the replay cache would serve every transcript with the same two-spawn
    // total and identical records, but only the broken arm re-stats the chats.
    const statSpy = vi.spyOn(fs.promises, 'stat');
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const warmRecs = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    const warmChatsStats = statSpy.mock.calls.filter(([p]) =>
      String(p).startsWith(chatsDir),
    ).length;
    const warmChatsReaddirs = readdirSpy.mock.calls.filter(
      ([p]) => String(p) === chatsDir,
    ).length;
    statSpy.mockRestore();
    readdirSpy.mockRestore();

    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect(spawnSpy.mock.calls[1]?.[1]).toContain('--projects-dir');
    expect(warmRecs).toEqual(coldRecs);
    // Native discovery served every cached transcript: no JS fallback stat or
    // readdir over the chats dir. A null native pass re-stats all 32 here.
    expect(warmChatsStats).toBe(0);
    expect(warmChatsReaddirs).toBe(0);
  });

  it('keeps a single-directory workspace on Node discovery when cachedCountForRoot is below the default 32 threshold', async () => {
    delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    const proj = path.join(tmpHome, 'single-small-proj');
    const ts = '2026-12-08T10:00:00.000Z';
    // 31 cached entries is one below the default 32: the warm load must NOT
    // flip to native discovery. Pins the lower side of the exact boundary.
    for (let i = 0; i < 31; i++) {
      const sid = `19604000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      writeSessionTranscript(proj, sid, [
        makeTranscriptHeader(sid, proj, ts),
        makeApiResponseLine({
          sessionId: sid,
          cwd: proj,
          timestamp: ts,
          model: 'qwen3-coder',
          durationMs: 10,
          input: 10,
          output: 5,
          cached: 0,
          thoughts: 0,
          total: 15,
          executionId: `ex-${i}`,
        }),
      ]);
    }

    const spawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(spawnSpy as unknown as typeof spawn);
    const readAt = Date.parse('2026-12-09T00:00:00.000Z');

    const coldRecs = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    expect(coldRecs).toHaveLength(31);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0]?.[1]).toContain('--files-stdin');

    // Warm: cachedCountForRoot = 31 (< 32) and 1 dir (< 32) -> still ineligible.
    // The replay cache serves every transcript, so no second spawn at all and
    // never a --projects-dir flip. Lowering the threshold to 31 would flip it.
    const warmRecs = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(
      spawnSpy.mock.calls.every((c) => !c[1]?.includes('--projects-dir')),
    ).toBe(true);
    expect(warmRecs).toEqual(coldRecs);
  });

  it('distinguishes 10,001 duplicate vs distinct execution IDs under omission and hydrates multi-root future-backed collisions', async () => {
    process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'] = '0';
    const proj = path.join(tmpHome, 'cap-and-future');
    const now = new Date();
    const ts = new Date(now.getTime() - 60_000).toISOString();
    const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const localMonth = localDate.slice(0, 7);

    // 10,001 events sharing one execution_id (NOT overflowed -> hasRequestExecutionIds=true)
    const sidDup = '19604000-0000-4000-8000-000000000051';
    const dupLines = [makeTranscriptHeader(sidDup, proj, ts)];
    for (let i = 0; i < 10_001; i++) {
      dupLines.push(
        makeApiResponseLine({
          sessionId: sidDup,
          cwd: proj,
          timestamp: ts,
          model: 'qwen3-coder',
          durationMs: 1,
          input: 1,
          output: 10,
          cached: 0,
          thoughts: 0,
          total: 11,
          executionId: 'same-id',
        }),
      );
    }
    writeSessionTranscript(proj, sidDup, dupLines);

    // 10,001 events with 10,001 distinct execution_ids (OVERFLOWED -> hasRequestExecutionIds=false)
    const sidDist = '19604000-0000-4000-8000-000000000052';
    const distLines = [makeTranscriptHeader(sidDist, proj, ts)];
    for (let i = 0; i < 10_001; i++) {
      distLines.push(
        makeApiResponseLine({
          sessionId: sidDist,
          cwd: proj,
          timestamp: ts,
          model: 'qwen3-coder',
          durationMs: 1,
          input: 1,
          output: 10,
          cached: 0,
          thoughts: 0,
          total: 11,
          executionId: `dist-${i}`,
        }),
      );
    }
    writeSessionTranscript(proj, sidDist, distLines);

    const ledgerPath = getTokenUsageFilePath(localMonth);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const lRows: string[] = [];
    for (let i = 0; i <= MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS; i++) {
      lRows.push(
        JSON.stringify({
          schemaVersion: 1,
          id: `fill-${i}`,
          timestamp: ts,
          localDate,
          localMonth,
          sessionId: 'filler',
          executionId: `fe-${i}`,
          model: 'qwen3-coder',
          authType: AuthType.USE_OPENAI,
          source: 'main',
          inputTokens: 1,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 1,
          apiDurationMs: 1,
        }),
      );
    }
    for (const sid of [sidDup, sidDist]) {
      lRows.push(
        JSON.stringify({
          schemaVersion: 1,
          id: `unid-${sid}`,
          timestamp: ts,
          localDate,
          localMonth,
          sessionId: sid,
          model: 'qwen3-coder',
          authType: AuthType.USE_OPENAI,
          source: 'main',
          inputTokens: 500,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 500,
          apiDurationMs: 1,
        }),
      );
    }
    fs.writeFileSync(ledgerPath, `${lRows.join('\n')}\n`, 'utf8');

    _resetReplayCacheForTest();
    const rustSources = await loadUsageDashboardSources();
    const rustDash = buildUsageDashboard(
      rustSources.records,
      { range: 'month' },
      rustSources.ledgerDaily,
      rustSources.runtimeScopes,
    );
    _resetReplayCacheForTest();
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsSources = await loadUsageDashboardSources();
    const jsDash = buildUsageDashboard(
      jsSources.records,
      { range: 'month' },
      jsSources.ledgerDaily,
      jsSources.runtimeScopes,
    );
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    expect({ ...rustDash, generatedAt: '' }).toEqual({
      ...jsDash,
      generatedAt: '',
    });
    // Positive control: sidDup (not overflowed) adds 10,001*11, sidDist (overflowed) is covered by ledger
    expect(rustDash.summary.totalTokens).toBe(
      MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS + 1 + 500 + 500 + 10_001 * 11,
    );

    // Multi-root collision where rootA has ONLY a future-backed persisted record
    const rootA = Storage.getGlobalQwenDir();
    const rootB = path.join(tmpHome, 'future-root-b');
    const sidFuture = '19604000-0000-4000-8000-000000000053';
    fs.writeFileSync(
      path.join(rootA, 'usage_record.jsonl'),
      `${JSON.stringify({
        version: 1,
        sessionId: sidFuture,
        project: proj,
        timestamp: now.getTime() + 3_600_000,
        startTime: now.getTime() - 60_000,
        durationMs: 60_000,
        totalLatencyMs: 50,
        runScoped: true,
        models: {
          'qwen3-coder': {
            requests: 1,
            errors: 0,
            inputTokens: 100,
            outputTokens: 10,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 110,
            totalLatencyMs: 50,
          },
        },
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
        requestExecutionIds: ['future-shared-1'],
        successfulRequestExecutionIds: ['future-shared-1'],
      })}\n`,
      'utf8',
    );
    const chatsB = path.join(new Storage(proj, rootB).getProjectDir(), 'chats');
    fs.mkdirSync(chatsB, { recursive: true });
    fs.writeFileSync(
      path.join(chatsB, `${sidFuture}.jsonl`),
      `${[
        makeTranscriptHeader(sidFuture, proj, ts),
        makeApiResponseLine({
          sessionId: sidFuture,
          cwd: proj,
          timestamp: ts,
          model: 'qwen3-coder',
          durationMs: 50,
          input: 100,
          output: 10,
          cached: 0,
          thoughts: 0,
          total: 110,
          executionId: 'future-shared-1',
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    _resetReplayCacheForTest();
    const rustMulti = await loadUsageDashboardSources([rootA, rootB]);
    const rustMultiDash = buildUsageDashboard(
      rustMulti.records,
      { range: 'month' },
      rustMulti.ledgerDaily,
      rustMulti.runtimeScopes,
    );
    _resetReplayCacheForTest();
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    const jsMulti = await loadUsageDashboardSources([rootA, rootB]);
    const jsMultiDash = buildUsageDashboard(
      jsMulti.records,
      { range: 'month' },
      jsMulti.ledgerDaily,
      jsMulti.runtimeScopes,
    );
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    expect({ ...rustMultiDash, generatedAt: '' }).toEqual({
      ...jsMultiDash,
      generatedAt: '',
    });
  });
});

// Binary-independent resilience & cross-language schema invariants: always runs
// on every platform lane (including Windows and x64-darwin without a vendored helper).
describe('usage-scanner client resilience & schema invariants (binary-independent)', () => {
  let tmpHome: string;
  let savedEnv: Record<string, string | undefined>;
  let globalDirSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-client-'));
    const qwenDir = path.join(tmpHome, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    globalDirSpy = vi
      .spyOn(Storage, 'getGlobalQwenDir')
      .mockReturnValue(qwenDir);
    savedEnv = {
      QWEN_DISABLE_RUST_USAGE_SCAN: process.env['QWEN_DISABLE_RUST_USAGE_SCAN'],
      QWEN_DISABLE_RUST_SESSION_SCAN:
        process.env['QWEN_DISABLE_RUST_SESSION_SCAN'],
      QWEN_USAGE_REPLAY_MIN_FILES: process.env['QWEN_USAGE_REPLAY_MIN_FILES'],
      QWEN_USAGE_REPLAY_MIN_BYTES: process.env['QWEN_USAGE_REPLAY_MIN_BYTES'],
      QWEN_USAGE_DISCOVERY_MIN_DIRS:
        process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'],
      QWEN_TOKEN_LEDGER_MIN_BYTES: process.env['QWEN_TOKEN_LEDGER_MIN_BYTES'],
    };
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    process.env['QWEN_USAGE_REPLAY_MIN_FILES'] = '0';
    process.env['QWEN_USAGE_REPLAY_MIN_BYTES'] = '0';
    process.env['QWEN_TOKEN_LEDGER_MIN_BYTES'] = '0';
    _resetReplayCacheForTest();
    resetUsageScannerForTesting();
    setUsageScannerBinaryResolverForTesting(() => '/fake/qwen-session-scan');
  });

  afterEach(() => {
    globalDirSpy.mockRestore();
    resetUsageScannerForTesting();
    _resetReplayCacheForTest();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('bypasses Rust below thresholds, honors kill switches, retires exit-2 binaries, and tolerates transient exit-1 / truncated output', async () => {
    const project = path.join(tmpHome, 'repo-resilience');
    const sid = '77777777-7777-4777-8777-777777777777';
    const chatsDir = path.join(new Storage(project).getProjectDir(), 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const filePath = path.join(chatsDir, `${sid}.jsonl`);
    fs.writeFileSync(
      filePath,
      `${[
        makeTranscriptHeader(sid, project, '2026-12-01T10:00:00.000Z'),
        makeApiResponseLine({
          sessionId: sid,
          cwd: project,
          timestamp: '2026-12-01T10:00:05.000Z',
          model: 'm1',
          durationMs: 100,
          input: 50,
          output: 25,
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    // 1. Small-input default threshold bypasses spawn
    delete process.env['QWEN_USAGE_REPLAY_MIN_FILES'];
    delete process.env['QWEN_USAGE_REPLAY_MIN_BYTES'];
    const bypassSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(bypassSpy as unknown as typeof spawn);
    expect(
      await summarizeUsageTranscriptsWithRust([{ filePath, size: 512 }]),
    ).toBeNull();
    expect(bypassSpy).not.toHaveBeenCalled();

    // 2. Kill switches bypass spawn even at threshold 0
    process.env['QWEN_USAGE_REPLAY_MIN_FILES'] = '0';
    process.env['QWEN_USAGE_REPLAY_MIN_BYTES'] = '0';
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    expect(
      await summarizeUsageTranscriptsWithRust([{ filePath, size: 512 }]),
    ).toBeNull();
    expect(bypassSpy).not.toHaveBeenCalled();
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];

    // 3. Transient exit code 1 falls back without retiring the binary
    const exit1Spy = createFakeSpawn((c) => {
      c.stderr.end('transient io error\n');
      c.stdout.end();
      c.emit('close', 1, null);
    });
    setUsageScannerSpawnForTesting(exit1Spy as unknown as typeof spawn);
    expect(
      await summarizeUsageTranscriptsWithRust([{ filePath, size: 512 }]),
    ).toBeNull();
    expect(
      await summarizeUsageTranscriptsWithRust([{ filePath, size: 512 }]),
    ).toBeNull();
    expect(exit1Spy).toHaveBeenCalledTimes(2);

    // 4. Truncated stream (missing done sentinel) falls back safely
    const truncSpy = createFakeSpawn((c) => {
      c.stdout.end('{"version":1,"type":"header"}\n');
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(truncSpy as unknown as typeof spawn);
    expect(
      await summarizeUsageTranscriptsWithRust([{ filePath, size: 512 }]),
    ).toBeNull();
    expect(truncSpy).toHaveBeenCalledTimes(1);

    // 5. Exit code 2 retires the binary for subsequent calls, while JS fallback still succeeds
    const exit2Spy = createFakeSpawn((c) => {
      c.stderr.end('unknown subcommand: summarize-usage\n');
      c.stdout.end();
      c.emit('close', 2, null);
    });
    setUsageScannerSpawnForTesting(exit2Spy as unknown as typeof spawn);
    expect(
      await summarizeUsageTranscriptsWithRust([{ filePath, size: 512 }]),
    ).toBeNull();
    expect(
      await summarizeUsageTranscriptsWithRust([{ filePath, size: 512 }]),
    ).toBeNull();
    expect(exit2Spy).toHaveBeenCalledTimes(1);

    // End-to-end loadUsageHistoryWithLive still returns the exact JS fallback record
    const recs = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(recs).toHaveLength(1);
    expect(recs[0]?.models['m1']?.totalTokens).toBe(75);
  });

  it('pins Rust LEDGER_SCHEMA_VERSION to TS SCHEMA_VERSION and accepts forward-bumped records from helper', async () => {
    const coreRoot = path.resolve(import.meta.dirname, '../..');
    const tsSrc = fs.readFileSync(
      path.join(coreRoot, 'src/services/tokenUsageService.ts'),
      'utf8',
    );
    const rsSrc = fs.readFileSync(
      path.join(coreRoot, 'vendor/session-scan/src/qwen-session-scan.rs'),
      'utf8',
    );
    const tsMatch = tsSrc.match(/const SCHEMA_VERSION\s*=\s*(\d+);/);
    const rsMatch = rsSrc.match(
      /const LEDGER_SCHEMA_VERSION:\s*f64\s*=\s*(\d+)\.0;/,
    );
    expect(tsMatch).not.toBeNull();
    expect(rsMatch).not.toBeNull();
    expect(Number(rsMatch![1])).toBe(Number(tsMatch![1]));

    // Verify parseRustTokenLedgerResponse does not hardcode an upper bound
    // separate from Rust's LEDGER_SCHEMA_VERSION / TS's SCHEMA_VERSION.
    const bumpedRec = {
      ...makeTokenLedgerRow({
        id: 'v2-rec',
        localDate: '2026-12-01',
        localMonth: '2026-12',
        executionId: 'e-v2',
      }),
      schemaVersion: 2,
    };
    const v2Payload = JSON.stringify({
      version: 1,
      status: 'ok',
      dropped: 0,
      validCount: 1,
      incompleteEvidence: false,
      days: [
        [
          '2026-12-01',
          [
            [
              'qwen3-coder-plus',
              [1, 100, 40, 20, 10, 140, 250],
              ['sess-1'],
              null,
            ],
          ],
        ],
      ],
      executionRecords: [bumpedRec],
      latestDay: '2026-12-01',
      latestDayRecords: [bumpedRec],
    });
    const fakeV2 = createFakeSpawn((c) => {
      c.stdout.end(`${v2Payload}\n`);
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(fakeV2 as unknown as typeof spawn);
    const parsed = await aggregateTokenUsageMonthWithRust(
      '/fake/token-usage-2026-12.jsonl',
      '2026-12-01',
      1024,
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.executionRecords).toHaveLength(1);
    expect(parsed?.executionRecords[0]?.schemaVersion).toBe(2);
  });

  it('distinguishes permanent vs transient child.on("error") spawn failures for both commands', async () => {
    const okSummaryFrame =
      '{"version":1,"type":"header"}\n' +
      '{"type":"file","idx":0,"status":"empty"}\n' +
      '{"type":"done"}\n';
    const okLedgerPayload =
      JSON.stringify({
        version: 1,
        status: 'ok',
        dropped: 0,
        validCount: 0,
        incompleteEvidence: false,
        days: [],
        executionRecords: [],
        latestDay: null,
        latestDayRecords: null,
      }) + '\n';

    // 1. Transient EMFILE on summarize-usage settles to null without retiring
    let usageAttempts = 0;
    const transientUsageSpy = createFakeSpawn((c) => {
      usageAttempts += 1;
      if (usageAttempts === 1) {
        const err = new Error('too many open files') as NodeJS.ErrnoException;
        err.code = 'EMFILE';
        c.emit('error', err);
      } else {
        c.stdout.end(okSummaryFrame);
        c.emit('close', 0, null);
      }
    });
    setUsageScannerSpawnForTesting(
      transientUsageSpy as unknown as typeof spawn,
    );
    expect(
      await summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/a.jsonl', size: 1024 },
      ]),
    ).toBeNull();
    const recoveredUsage = await summarizeUsageTranscriptsWithRust([
      { filePath: '/fake/a.jsonl', size: 1024 },
    ]);
    expect(recoveredUsage?.get('/fake/a.jsonl')).toEqual({ status: 'empty' });
    expect(transientUsageSpy).toHaveBeenCalledTimes(2);

    // 2. Permanent EACCES on summarize-usage settles to null AND retires binary
    const permUsageSpy = createFakeSpawn((c) => {
      const err = new Error('permission denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      c.emit('error', err);
    });
    setUsageScannerSpawnForTesting(permUsageSpy as unknown as typeof spawn);
    expect(
      await summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/a.jsonl', size: 1024 },
      ]),
    ).toBeNull();
    expect(
      await summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/a.jsonl', size: 1024 },
      ]),
    ).toBeNull();
    expect(permUsageSpy).toHaveBeenCalledTimes(1);

    // 3. Transient EMFILE on aggregate-token-ledger does not retire; permanent ENOENT does
    resetUsageScannerForTesting();
    setUsageScannerBinaryResolverForTesting(() => '/fake/qwen-session-scan');
    let ledgerAttempts = 0;
    const transientLedgerSpy = createFakeSpawn((c) => {
      ledgerAttempts += 1;
      if (ledgerAttempts === 1) {
        const err = new Error('too many open files') as NodeJS.ErrnoException;
        err.code = 'EMFILE';
        c.emit('error', err);
      } else {
        c.stdout.end(okLedgerPayload);
        c.emit('close', 0, null);
      }
    });
    setUsageScannerSpawnForTesting(
      transientLedgerSpy as unknown as typeof spawn,
    );
    expect(
      await aggregateTokenUsageMonthWithRust('/fake/led.jsonl', '', 1024),
    ).toBeNull();
    const recoveredLedger = await aggregateTokenUsageMonthWithRust(
      '/fake/led.jsonl',
      '',
      1024,
    );
    expect(recoveredLedger?.validCount).toBe(0);
    expect(transientLedgerSpy).toHaveBeenCalledTimes(2);

    const permLedgerSpy = createFakeSpawn((c) => {
      const err = new Error('not found') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      c.emit('error', err);
    });
    setUsageScannerSpawnForTesting(permLedgerSpy as unknown as typeof spawn);
    expect(
      await aggregateTokenUsageMonthWithRust('/fake/led.jsonl', '', 1024),
    ).toBeNull();
    expect(
      await aggregateTokenUsageMonthWithRust('/fake/led.jsonl', '', 1024),
    ).toBeNull();
    expect(permLedgerSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces 30s inactivity watchdog, allows healthy slow progress, and rejects empty-line / duplicate-frame stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // 1. Stalled summarize-usage is SIGKILLed at 30s and settles to null
      let stalledUsageChild:
        | { kill: ReturnType<typeof vi.fn>; stdout: PassThrough }
        | undefined;
      setUsageScannerSpawnForTesting(
        createFakeSpawn((c) => {
          stalledUsageChild = c;
        }) as unknown as typeof spawn,
      );
      const stalledUsagePromise = summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/stall.jsonl', size: 1024 },
      ]);
      await Promise.resolve();
      vi.advanceTimersByTime(29_999);
      expect(stalledUsageChild?.kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(await stalledUsagePromise).toBeNull();
      expect(stalledUsageChild?.kill).toHaveBeenCalledWith('SIGKILL');

      // 2. Stalled aggregate-token-ledger is SIGKILLed at 30s and settles to null
      let stalledLedgerChild:
        | { kill: ReturnType<typeof vi.fn>; stdout: PassThrough }
        | undefined;
      setUsageScannerSpawnForTesting(
        createFakeSpawn((c) => {
          stalledLedgerChild = c;
        }) as unknown as typeof spawn,
      );
      const stalledLedgerPromise = aggregateTokenUsageMonthWithRust(
        '/fake/stall-led.jsonl',
        '',
        1024,
      );
      await Promise.resolve();
      vi.advanceTimersByTime(30_000);
      expect(await stalledLedgerPromise).toBeNull();
      expect(stalledLedgerChild?.kill).toHaveBeenCalledWith('SIGKILL');

      // 3. Healthy slow summarize-usage making progress every 20s (>30s total) succeeds
      let healthyChild:
        | (EventEmitter & {
            kill: ReturnType<typeof vi.fn>;
            stdout: PassThrough;
          })
        | undefined;
      setUsageScannerSpawnForTesting(
        createFakeSpawn((c) => {
          healthyChild = c;
          c.stdout.write('{"version":1,"type":"header"}\n');
        }) as unknown as typeof spawn,
      );
      const healthyPromise = summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/slow.jsonl', size: 1024 },
      ]);
      await Promise.resolve();
      vi.advanceTimersByTime(20_000);
      healthyChild!.stdout.write('{"type":"file","idx":0,"status":"empty"}\n');
      await new Promise((r) => setImmediate(r));
      vi.advanceTimersByTime(20_000);
      healthyChild!.stdout.end('{"type":"done"}\n');
      healthyChild!.emit('close', 0, null);
      const healthyRes = await healthyPromise;
      expect(healthyChild!.kill).not.toHaveBeenCalled();
      expect(healthyRes?.get('/fake/slow.jsonl')).toEqual({ status: 'empty' });

      // 4. Blank lines do NOT reset the watchdog (child still killed at 30s)
      let blankChild:
        | { kill: ReturnType<typeof vi.fn>; stdout: PassThrough }
        | undefined;
      setUsageScannerSpawnForTesting(
        createFakeSpawn((c) => {
          blankChild = c;
          c.stdout.write('{"version":1,"type":"header"}\n');
        }) as unknown as typeof spawn,
      );
      const blankPromise = summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/blank.jsonl', size: 1024 },
      ]);
      await new Promise((r) => setImmediate(r));
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(10_000);
        blankChild!.stdout.write('\n');
        await new Promise((r) => setImmediate(r));
      }
      expect(await blankPromise).toBeNull();
      expect(blankChild!.kill).toHaveBeenCalledWith('SIGKILL');

      // 5. Blank-line flood (> 1024 empty lines) aborts immediately without waiting 30s
      let floodChild: { kill: ReturnType<typeof vi.fn> } | undefined;
      setUsageScannerSpawnForTesting(
        createFakeSpawn((c) => {
          floodChild = c;
          c.stdout.write('\n'.repeat(1025));
        }) as unknown as typeof spawn,
      );
      expect(
        await summarizeUsageTranscriptsWithRust([
          { filePath: '/fake/flood.jsonl', size: 1024 },
        ]),
      ).toBeNull();
      expect(floodChild?.kill).toHaveBeenCalledWith('SIGKILL');

      // 6. Duplicate header, duplicate done, and file-after-done all abort immediately
      // and must not retire the binary even if close(2) races with SIGKILL
      for (const badFrames of [
        '{"version":1,"type":"header"}\n{"version":1,"type":"header"}\n',
        '{"version":1,"type":"header"}\n{"type":"done"}\n{"type":"done"}\n',
        '{"version":1,"type":"header"}\n{"type":"done"}\n{"type":"file","idx":0,"status":"empty"}\n',
      ]) {
        let badChild: { kill: ReturnType<typeof vi.fn> } | undefined;
        setUsageScannerSpawnForTesting(
          createFakeSpawn((c) => {
            badChild = c;
            c.stdout.write(badFrames);
            c.emit('close', 2, null);
          }) as unknown as typeof spawn,
        );
        expect(
          await summarizeUsageTranscriptsWithRust([
            { filePath: '/fake/dup.jsonl', size: 1024 },
          ]),
        ).toBeNull();
        expect(badChild?.kill).toHaveBeenCalledWith('SIGKILL');
      }
      // Binary must still be callable after the raced close(2) above
      const postRaceSpy = createFakeSpawn((c) => {
        c.stdout.end(
          '{"version":1,"type":"header"}\n{"type":"file","idx":0,"status":"empty"}\n{"type":"done"}\n',
        );
        c.emit('close', 0, null);
      });
      setUsageScannerSpawnForTesting(postRaceSpy as unknown as typeof spawn);
      expect(
        (
          await summarizeUsageTranscriptsWithRust([
            { filePath: '/fake/post-race.jsonl', size: 1024 },
          ])
        )?.get('/fake/post-race.jsonl'),
      ).toEqual({ status: 'empty' });
      expect(postRaceSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects malformed-but-complete helper tuples and oversized ledger stdout without retiring the binary', async () => {
    // 1. summarize-usage wrong-arity model tuple (8 counters instead of 9)
    const badSummarySpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":1,"type":"header"}\n' +
          JSON.stringify({
            type: 'file',
            idx: 0,
            status: 'ok',
            sessionId: 's1',
            cwd: '/p',
            headerTimestamp: '2026-12-01T00:00:00.000Z',
            endTimestamp: '2026-12-01T00:01:00.000Z',
            lastTsFallback: '2026-12-01T00:01:00.000Z',
            hasEvents: true,
            hasUnreadableTime: false,
            maxObservedTime: 1,
            firstEventTime: 1,
            latestEventTime: 1,
            models: [['m1', [1, 0, 10, 5, 0, 0, 15, 100]]], // missing 9th element
            tools: [0, 0, 0, []],
            files: [0, 0],
          }) +
          '\n{"type":"done"}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(badSummarySpy as unknown as typeof spawn);
    expect(
      await summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/bad-arity.jsonl', size: 1024 },
      ]),
    ).toBeNull();
    // Must not retire the binary on a protocol error
    expect(
      await summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/bad-arity.jsonl', size: 1024 },
      ]),
    ).toBeNull();
    expect(badSummarySpy).toHaveBeenCalledTimes(2);

    // 2. aggregate-token-ledger wrong-arity model bucket tuple (6 counters instead of 7)
    const badLedgerSpy = createFakeSpawn((c) => {
      c.stdout.end(
        JSON.stringify({
          version: 1,
          status: 'ok',
          dropped: 0,
          validCount: 1,
          incompleteEvidence: false,
          days: [['2026-12-01', [['m1', [1, 10, 5, 0, 0, 15], ['s1'], null]]]], // missing apiDurationMs
          executionRecords: [],
          latestDay: '2026-12-01',
          latestDayRecords: [],
        }) + '\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(badLedgerSpy as unknown as typeof spawn);
    expect(
      await aggregateTokenUsageMonthWithRust('/fake/bad-led.jsonl', '', 1024),
    ).toBeNull();
    expect(
      await aggregateTokenUsageMonthWithRust('/fake/bad-led.jsonl', '', 1024),
    ).toBeNull();
    expect(badLedgerSpy).toHaveBeenCalledTimes(2);

    // 3. aggregate-token-ledger stdout overflow (> 64 MiB) SIGKILLs immediately and returns null without retiring
    let overflowChild: { kill: ReturnType<typeof vi.fn> } | undefined;
    const chunk8MiB = Buffer.alloc(8 * 1024 * 1024, 0x20);
    const overflowSpy = createFakeSpawn((c) => {
      overflowChild = c;
      for (let i = 0; i < 9; i++) {
        c.stdout.write(chunk8MiB);
      }
    });
    setUsageScannerSpawnForTesting(overflowSpy as unknown as typeof spawn);
    expect(
      await aggregateTokenUsageMonthWithRust('/fake/huge-led.jsonl', '', 1024),
    ).toBeNull();
    expect(overflowChild?.kill).toHaveBeenCalledWith('SIGKILL');
    expect(
      await aggregateTokenUsageMonthWithRust('/fake/huge-led.jsonl', '', 1024),
    ).toBeNull();
    expect(overflowSpy).toHaveBeenCalledTimes(2);
  });

  it('routes newline/CR/tab paths and non-ASCII sinceLocalDate to JS and decodes arbitrary NDJSON chunk splits', async () => {
    // 1. M8: paths containing \n, \r, or \t are never framed over stdin to Rust
    const onlyBadPathSpy = createFakeSpawn((c) => {
      c.stdout.end('{"version":1,"type":"header"}\n{"type":"done"}\n');
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(onlyBadPathSpy as unknown as typeof spawn);
    expect(
      await summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/has\ttab.jsonl', size: 1024 },
        { filePath: '/fake/has\nnewline.jsonl', size: 1024 },
        { filePath: '/fake/has\rcr.jsonl', size: 1024 },
      ]),
    ).toBeNull();
    expect(onlyBadPathSpy).not.toHaveBeenCalled();

    let receivedStdin = '';
    const mixedPathSpy = createFakeSpawn((c) => {
      const buffered = c.stdin.read() as Buffer | null;
      if (buffered) receivedStdin += buffered.toString('utf8');
      c.stdout.end(
        '{"version":1,"type":"header"}\n{"type":"file","idx":0,"status":"empty"}\n{"type":"done"}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(mixedPathSpy as unknown as typeof spawn);
    const mixed = await summarizeUsageTranscriptsWithRust([
      { filePath: '/fake/bad\tpath.jsonl', size: 1024 },
      { filePath: '/fake/clean.jsonl', size: 1024 },
    ]);
    expect(mixedPathSpy).toHaveBeenCalledTimes(1);
    expect(receivedStdin.trim()).toBe('/fake/clean.jsonl');
    expect(mixed?.has('/fake/bad\tpath.jsonl')).toBe(false);
    expect(mixed?.get('/fake/clean.jsonl')).toEqual({ status: 'empty' });

    // 2. M9: non-ASCII sinceLocalDate bypasses Rust without spawning
    const nonAsciiSpy = createFakeSpawn((c) => {
      c.stdout.end('{"version":1,"status":"fallback"}\n');
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(nonAsciiSpy as unknown as typeof spawn);
    expect(
      await aggregateTokenUsageMonthWithRust(
        '/fake/token-usage-2026-11.jsonl',
        '2026-11-01é',
        1024 * 1024,
      ),
    ).toBeNull();
    expect(nonAsciiSpy).not.toHaveBeenCalled();

    // 3. Arbitrary stdout chunk boundaries (single coalesced chunk vs 1-byte chunks)
    const wire =
      '{"version":1,"type":"header"}\n' +
      '{"type":"file","idx":0,"status":"empty"}\n' +
      '{"type":"file","idx":1,"status":"skip"}\n' +
      '{"type":"done"}\n';
    for (const chunkSize of [wire.length, 1]) {
      const splitSpy = createFakeSpawn((c) => {
        for (let off = 0; off < wire.length; off += chunkSize) {
          c.stdout.write(wire.slice(off, off + chunkSize));
        }
        c.stdout.end();
        c.emit('close', 0, null);
      });
      setUsageScannerSpawnForTesting(splitSpy as unknown as typeof spawn);
      const res = await summarizeUsageTranscriptsWithRust([
        { filePath: '/fake/one.jsonl', size: 1024 },
        { filePath: '/fake/two.jsonl', size: 1024 },
      ]);
      expect(res?.get('/fake/one.jsonl')).toEqual({ status: 'empty' });
      expect(res?.get('/fake/two.jsonl')).toEqual({ status: 'skip' });
    }
  });

  it('rejects malformed execution-ID compression payloads and incomplete --projects-dir streams without retiring the binary', async () => {
    const baseOk = {
      type: 'file',
      idx: 0,
      status: 'ok',
      sessionId: 's1',
      cwd: '/p',
      headerTimestamp: '2026-12-01T00:00:00.000Z',
      endTimestamp: '2026-12-01T00:01:00.000Z',
      lastTsFallback: '2026-12-01T00:01:00.000Z',
      hasEvents: true,
      hasUnreadableTime: false,
      maxObservedTime: 1,
      firstEventTime: 1,
      latestEventTime: 1,
      models: [['m1', [1, 0, 10, 5, 0, 0, 15, 100, 0]]],
      tools: [0, 0, 0, []],
      files: [0, 0],
    };
    const badPayloads = [
      // executionIdsOmitted cannot coexist with requestExecutionIds
      { ...baseOk, executionIdsOmitted: true, requestExecutionIds: ['a'] },
      // hasRequestExecutionIds requires executionIdsOmitted: true
      { ...baseOk, hasRequestExecutionIds: true },
      // allExecutionIdsSuccessful requires requestExecutionIds
      { ...baseOk, allExecutionIdsSuccessful: true },
      // allExecutionIdsSuccessful cannot coexist with failedRequestExecutionIds
      {
        ...baseOk,
        requestExecutionIds: ['a', 'b'],
        allExecutionIdsSuccessful: true,
        failedRequestExecutionIds: ['b'],
      },
      // failedRequestExecutionIds must be a subset of requestExecutionIds
      {
        ...baseOk,
        requestExecutionIds: ['a'],
        failedRequestExecutionIds: ['unknown'],
      },
      // failedRequestExecutionIds must not contain duplicates
      {
        ...baseOk,
        requestExecutionIds: ['a', 'b'],
        failedRequestExecutionIds: ['a', 'a'],
      },
    ];
    for (const payload of badPayloads) {
      const spy = createFakeSpawn((c) => {
        c.stdout.end(
          `{"version":1,"type":"header"}\n${JSON.stringify(payload)}\n{"type":"done"}\n`,
        );
        c.emit('close', 0, null);
      });
      setUsageScannerSpawnForTesting(spy as unknown as typeof spawn);
      expect(
        await summarizeUsageTranscriptsWithRust([
          { filePath: '/fake/bad-ids.jsonl', size: 1024 },
        ]),
      ).toBeNull();
    }

    // Control characters in projectsDir or selectedSessions bypass without spawning
    const bypassSpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":1,"type":"header"}\n{"type":"done","discovered":0}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(bypassSpy as unknown as typeof spawn);
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/has\ttab',
      }),
    ).toBeNull();
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
        selectedSessions: new Set(['bad\nsid']),
      }),
    ).toBeNull();
    expect(bypassSpy).not.toHaveBeenCalled();

    // Missing idx / mismatched discovered count fails closed without retiring
    const truncatedDiscSpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":1,"type":"header"}\n' +
          '{"type":"disc","idx":0,"path":"/p/a.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"st":"unchanged"}\n' +
          '{"type":"done","discovered":2}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(truncatedDiscSpy as unknown as typeof spawn);
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    // Binary must still be callable (not retired on protocol mismatch)
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(truncatedDiscSpy).toHaveBeenCalledTimes(2);

    // Exit code 2 (e.g., stale binary not supporting --projects-dir) retires it
    const exit2Spy = createFakeSpawn((c) => {
      c.stderr.end('unknown option: --projects-dir\n');
      c.emit('close', 2, null);
    });
    setUsageScannerSpawnForTesting(exit2Spy as unknown as typeof spawn);
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(exit2Spy).toHaveBeenCalledTimes(1);
  });

  it('rejects discovery index holes with matching frame counts and unknown header versions without retiring the binary', async () => {
    // 1. Sparse index hole (idx: 0 and idx: 2) where entriesByIdx.size === discovered (2).
    // A simple count equality check would falsely accept this stream; the gap check must fail closed.
    const holeSpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":1,"type":"header"}\n' +
          '{"type":"disc","idx":0,"path":"/p/a.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"st":"unchanged"}\n' +
          '{"type":"disc","idx":2,"path":"/p/b.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"st":"unchanged"}\n' +
          '{"type":"done","discovered":2}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(holeSpy as unknown as typeof spawn);
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(holeSpy).toHaveBeenCalledTimes(2);

    // 2. Unknown header protocol version (version: 2) fails closed without retiring the binary.
    const unknownVersionSpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":2,"type":"header"}\n{"type":"done","discovered":0}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(
      unknownVersionSpy as unknown as typeof spawn,
    );
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(unknownVersionSpy).toHaveBeenCalledTimes(2);
  });
});
