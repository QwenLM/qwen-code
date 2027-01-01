/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync } from 'node:fs';
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SpanKind, context as otelContext, trace } from '@opentelemetry/api';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  SamplingDecision,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-node';
import {
  MODEL_FAILURE_REASON_NETWORK_ERROR,
  MODEL_FAILURE_REASON_RATE_LIMITED,
  MODEL_FAILURE_REASON_TIMEOUT,
  SPAN_LLM_REQUEST,
  type ModelFailureReason,
} from './constants.js';
import {
  createEnvConfiguredOtelSampler,
  LocalLlmRecordingSampler,
  LocalSessionLlmSpanProcessor,
  spanToOtelLlmRequestRecord,
} from './local-session-llm-exporter.js';
import {
  aggregatePerRequestTelemetry,
  managedModelTelemetryKey,
} from './request-telemetry-aggregation.js';
import {
  isSafeSessionTelemetryId,
  readLocalSessionLlmRecords,
  resolveSessionTelemetryFilePath,
} from './local-session-llm-store.js';
import {
  forceFlushTraces,
  initializeTelemetry,
  isTelemetrySdkInitialized,
  shutdownTelemetry,
} from './sdk.js';
import {
  endLLMRequestSpan,
  startLLMRequestSpanWithContext,
} from './session-tracing.js';
import { registerLocalLlmSpanIdentity } from './local-span-identity.js';
import type { TelemetryRuntimeConfig } from './runtime-config.js';
import { TelemetryTarget } from './index.js';

function fakeReadableSpan(
  overrides: Partial<ReadableSpan> & {
    name?: string;
    attributes?: Record<string, string | number | boolean>;
  } = {},
): ReadableSpan {
  return {
    name: overrides.name ?? SPAN_LLM_REQUEST,
    attributes: overrides.attributes ?? {
      'session.id': 'sess_alpha-1',
      execution_id: 'exec-1',
      'qwen-code.prompt_id': 'prompt-1',
      'llm_request.source': 'main',
      'gen_ai.request.model': 'qwen3-coder-plus',
      'gen_ai.usage.input_tokens': 1_200,
      'gen_ai.usage.output_tokens': 300,
      'gen_ai.usage.cache_read.input_tokens': 0,
      ttft_ms: 95,
      generation_ms: 45,
      first_visible_offset_ms: 100,
      duration_ms: 145,
      attempt: 1,
      success: true,
    },
    startTime: overrides.startTime ?? [1_700_000_000, 0],
    endTime: overrides.endTime ?? [1_700_000_000, 145_000_000],
    spanContext: () => ({
      traceId: '11111111111111111111111111111111',
      spanId: '2222222222222222',
      traceFlags: 0,
    }),
  } as unknown as ReadableSpan;
}

function createRuntimeConfig(
  overrides: Partial<TelemetryRuntimeConfig> = {},
): TelemetryRuntimeConfig {
  return {
    getSessionId: () => 'sess_sdk_1',
    getCliVersion: () => '0.30.9',
    getTelemetryEnabled: () => false,
    getTelemetryTarget: () => TelemetryTarget.LOCAL,
    getTelemetryOtlpEndpoint: () => '',
    getTelemetryOtlpProtocol: () => 'grpc',
    getTelemetryOtlpTracesEndpoint: () => undefined,
    getTelemetryOtlpLogsEndpoint: () => undefined,
    getTelemetryOtlpMetricsEndpoint: () => undefined,
    getTelemetryOutfile: () => undefined,
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetryMetricsIncludeSessionId: () => false,
    getTelemetryResourceAttributes: () => ({}),
    getTelemetryResourceAttributeWarnings: () => [],
    getOutboundCorrelationPropagateTraceContext: () => false,
    isInteractive: () => false,
    ...overrides,
  };
}

async function initLocalTelemetry(dir: string): Promise<void> {
  await initializeTelemetry(
    createRuntimeConfig({
      getTelemetryEnabled: () => false,
      getLocalSessionTraceDir: () => dir,
    }),
  );
}

describe('local-session-llm-exporter', () => {
  const dirsToCleanup: string[] = [];

  afterEach(async () => {
    await shutdownTelemetry();
    trace.disable();
    for (const dir of dirsToCleanup.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('validates session IDs strictly and refuses traversal names', () => {
    expect(isSafeSessionTelemetryId('sess_01-abc.1')).toBe(true);
    expect(isSafeSessionTelemetryId('')).toBe(false);
    expect(isSafeSessionTelemetryId('.')).toBe(false);
    expect(isSafeSessionTelemetryId('..')).toBe(false);
    expect(isSafeSessionTelemetryId('../escape')).toBe(false);
    expect(isSafeSessionTelemetryId('a/b')).toBe(false);
    expect(
      resolveSessionTelemetryFilePath('/tmp/t', '../escape'),
    ).toBeUndefined();
  });

  it('extracts normalized attributes from qwen-code.llm_request spans and ignores other spans', () => {
    expect(
      spanToOtelLlmRequestRecord(fakeReadableSpan({ name: 'qwen-code.tool' })),
    ).toBeUndefined();
    expect(
      spanToOtelLlmRequestRecord(
        fakeReadableSpan({
          attributes: { 'session.id': '../bad', success: true },
        }),
      ),
    ).toBeUndefined();

    const record = spanToOtelLlmRequestRecord(fakeReadableSpan());
    expect(record).toEqual({
      v: 1,
      executionId: 'exec-1',
      sessionId: 'sess_alpha-1',
      promptId: 'prompt-1',
      source: 'main',
      model: 'qwen3-coder-plus',
      startedAt: 1_700_000_000_000,
      at: 1_700_000_000_145,
      durationMs: 145,
      ttftMs: 95,
      generationMs: 45,
      firstVisibleOffsetMs: 100,
      outcome: 'success',
      attempt: 1,
      inputTokens: 1_200,
      outputTokens: 300,
      cachedTokens: 0,
    });

    const withoutCache = spanToOtelLlmRequestRecord(
      fakeReadableSpan({
        attributes: {
          'session.id': 'sess_alpha-1',
          execution_id: 'exec-2',
          'gen_ai.request.model': 'qwen3-coder-plus',
          'gen_ai.usage.input_tokens': 500,
          'gen_ai.usage.output_tokens': 50,
          'llm_request.source': 'compression',
          timing_excluded: true,
          success: false,
          failure_reason: 'cancelled',
        },
      }),
    );
    expect(withoutCache?.cachedTokens).toBeUndefined();
    expect(withoutCache?.source).toBe('compression');
    expect(withoutCache?.timingExcluded).toBe(true);
    expect(withoutCache?.outcome).toBe('cancelled');
  });

  it('LocalLlmRecordingSampler upgrades NOT_RECORD to RECORD only for LLM spans', () => {
    const sampler = new LocalLlmRecordingSampler(new AlwaysOffSampler());
    const llm = sampler.shouldSample(
      otelContext.active(),
      '1'.repeat(32),
      SPAN_LLM_REQUEST,
      SpanKind.INTERNAL,
      {},
      [],
    );
    const tool = sampler.shouldSample(
      otelContext.active(),
      '1'.repeat(32),
      'qwen-code.tool_call',
      SpanKind.INTERNAL,
      {},
      [],
    );
    expect(llm.decision).toBe(SamplingDecision.RECORD);
    expect(tool.decision).toBe(SamplingDecision.NOT_RECORD);

    const alwaysOn = new LocalLlmRecordingSampler(new AlwaysOnSampler());
    expect(
      alwaysOn.shouldSample(
        otelContext.active(),
        '1'.repeat(32),
        SPAN_LLM_REQUEST,
        SpanKind.INTERNAL,
        {},
        [],
      ).decision,
    ).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  });

  it('maps OTEL_TRACES_SAMPLER env settings and wraps with local LLM capture', () => {
    const traceId = '1'.repeat(32);
    const sampled = SamplingDecision.RECORD_AND_SAMPLED;
    const recorded = SamplingDecision.RECORD;
    const off = SamplingDecision.NOT_RECORD;
    const cases: Array<
      [NodeJS.ProcessEnv, SamplingDecision, SamplingDecision]
    > = [
      [{ OTEL_TRACES_SAMPLER: 'always_on' }, sampled, sampled],
      [{ OTEL_TRACES_SAMPLER: 'always_off' }, recorded, off],
      [
        { OTEL_TRACES_SAMPLER: 'traceidratio', OTEL_TRACES_SAMPLER_ARG: '0' },
        recorded,
        off,
      ],
      [
        { OTEL_TRACES_SAMPLER: 'traceidratio', OTEL_TRACES_SAMPLER_ARG: '1' },
        sampled,
        sampled,
      ],
      [
        {
          OTEL_TRACES_SAMPLER: 'traceidratio',
          OTEL_TRACES_SAMPLER_ARG: 'invalid',
        },
        sampled,
        sampled,
      ],
      [{ OTEL_TRACES_SAMPLER: 'traceidratio' }, sampled, sampled],
      [{ OTEL_TRACES_SAMPLER: 'parentbased_always_off' }, recorded, off],
      [
        {
          OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
          OTEL_TRACES_SAMPLER_ARG: '0',
        },
        recorded,
        off,
      ],
      [
        {
          OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
          OTEL_TRACES_SAMPLER_ARG: '1',
        },
        sampled,
        sampled,
      ],
      [{ OTEL_TRACES_SAMPLER: 'parentbased_always_on' }, sampled, sampled],
      [{}, sampled, sampled],
      [{ OTEL_TRACES_SAMPLER: 'unknown' }, sampled, sampled],
    ];
    for (const [env, expectedLlm, expectedNonLlm] of cases) {
      const sampler = new LocalLlmRecordingSampler(
        createEnvConfiguredOtelSampler(env),
      );
      const llm = sampler.shouldSample(
        otelContext.active(),
        traceId,
        SPAN_LLM_REQUEST,
        SpanKind.INTERNAL,
        {},
        [],
      );
      const nonLlm = sampler.shouldSample(
        otelContext.active(),
        traceId,
        'qwen-code.tool_call',
        SpanKind.INTERNAL,
        {},
        [],
      );
      expect(llm.decision).toBe(expectedLlm);
      expect(nonLlm.decision).toBe(expectedNonLlm);
    }
  });

  it('persists session-sharded JSONL, compacts when bounded, and tolerates partial trailing lines', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-'));
    dirsToCleanup.push(dir);

    const processor = new LocalSessionLlmSpanProcessor(dir, {
      maxRecordsPerSession: 3,
      compactionTriggerRecords: 4,
    });

    for (let i = 0; i < 5; i++) {
      processor.onEnd(
        fakeReadableSpan({
          attributes: {
            'session.id': 'sess-compact',
            execution_id: `exec-${i}`,
            'gen_ai.request.model': 'qwen3-coder-plus',
            'llm_request.source': 'main',
            duration_ms: 100 + i,
            success: true,
          },
          startTime: [1_700_000_000 + i, 0],
          endTime: [1_700_000_000 + i, 100_000_000],
        }),
      );
    }
    await processor.forceFlush();

    const compacted = await readLocalSessionLlmRecords(dir, 'sess-compact');
    expect(compacted.records.map((r) => r.executionId)).toEqual([
      'exec-2',
      'exec-3',
      'exec-4',
    ]);

    const filePath = resolveSessionTelemetryFilePath(dir, 'sess-compact')!;
    await appendFile(filePath, '{"v":1,"executionId":"truncated', 'utf8');
    const afterPartial = await readLocalSessionLlmRecords(dir, 'sess-compact');
    expect(afterPartial.records).toHaveLength(3);
    await appendFile(
      filePath,
      `\n${JSON.stringify({ ...compacted.records[0], promptId: 42 })}\n`,
    );
    expect(
      (await readLocalSessionLlmRecords(dir, 'sess-compact')).records,
    ).toEqual(compacted.records);

    await processor.shutdown();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses symlink targets for session telemetry reads and writes',
    async () => {
      const dir = await mkdtemp(
        path.join(tmpdir(), 'qwen-local-otel-symlink-'),
      );
      dirsToCleanup.push(dir);
      // Symlink targets must be refused via O_NOFOLLOW even with matching valid JSONL.
      const externalFile = path.join(dir, 'outside.txt');
      await writeFile(
        externalFile,
        `${JSON.stringify({
          v: 1,
          executionId: 'exec-symlink-outside',
          sessionId: 'sess-symlink',
          source: 'main',
          model: 'qwen3-coder-plus',
          startedAt: 1_700_000_000_000,
          at: 1_700_000_000_100,
          durationMs: 100,
          outcome: 'success',
        })}\n`,
        'utf8',
      );
      const symlinkPath = path.join(dir, 'sess-symlink.jsonl');
      await symlink(externalFile, symlinkPath);
      expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
      const symlinkRead = await readLocalSessionLlmRecords(dir, 'sess-symlink');
      expect(symlinkRead.records).toEqual([]);

      const target = path.join(dir, 'outside-target.txt');
      await writeFile(target, 'keep-me\n', 'utf8');
      await symlink(target, path.join(dir, 'sess-write-link.jsonl'));
      const symlinkProcessor = new LocalSessionLlmSpanProcessor(dir, {
        maxRecordsPerSession: 1,
        compactionTriggerRecords: 2,
      });
      for (let i = 0; i < 3; i++) {
        symlinkProcessor.onEnd(
          fakeReadableSpan({
            attributes: {
              'session.id': 'sess-write-link',
              execution_id: `exec-link-${i}`,
              'gen_ai.request.model': 'm',
              'llm_request.source': 'main',
              duration_ms: 100,
              success: true,
            },
            startTime: [1_700_000_000 + i, 0],
            endTime: [1_700_000_000 + i, 100_000_000],
          }),
        );
      }
      await symlinkProcessor.forceFlush();
      expect(await readFile(target, 'utf8')).toBe('keep-me\n');
      await symlinkProcessor.shutdown();
    },
  );

  it('compacts by both UTF-8 byte budget and line count, counting retained lines toward the trigger', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-bytes-'));
    dirsToCleanup.push(dir);
    const longModel = 'm'.repeat(1_000);
    const maxFileBytes = 4_000;
    const processor = new LocalSessionLlmSpanProcessor(dir, {
      maxRecordsPerSession: 1_000,
      compactionTriggerRecords: 1_000,
      maxFileBytes,
    });

    for (let i = 0; i < 12; i++) {
      processor.onEnd(
        fakeReadableSpan({
          attributes: {
            'session.id': 'sess-bytes',
            execution_id: `exec-bytes-${i}`,
            'gen_ai.request.model': longModel,
            'llm_request.source': 'main',
            duration_ms: 100,
            success: true,
          },
          startTime: [1_700_000_000 + i, 0],
          endTime: [1_700_000_000 + i, 100_000_000],
        }),
      );
    }
    await processor.forceFlush();

    const filePath = resolveSessionTelemetryFilePath(dir, 'sess-bytes')!;
    const { statSync } = await import('node:fs');
    const raw = await readFile(filePath, 'utf8');
    expect(statSync(filePath).size).toBeLessThanOrEqual(
      Math.ceil(maxFileBytes * 1.25),
    );
    const lines = raw.trim().split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(12);
    for (const line of lines) {
      const parsed = JSON.parse(line) as { model: string };
      expect(parsed.model).toBe(longModel);
    }

    const lineDir = await mkdtemp(
      path.join(tmpdir(), 'qwen-local-otel-lines-'),
    );
    dirsToCleanup.push(lineDir);
    const lineProcessor = new LocalSessionLlmSpanProcessor(lineDir, {
      maxRecordsPerSession: 3,
      compactionTriggerRecords: 5,
    });
    for (let i = 0; i < 11; i++) {
      lineProcessor.onEnd(
        fakeReadableSpan({
          attributes: {
            'session.id': 'sess-lines',
            execution_id: `exec-lines-${i}`,
            'gen_ai.request.model': 'qwen3-coder-plus',
            'llm_request.source': 'main',
            duration_ms: 100,
            success: true,
          },
          startTime: [1_700_000_000 + i, 0],
          endTime: [1_700_000_000 + i, 100_000_000],
        }),
      );
    }
    await lineProcessor.forceFlush();
    const linePath = resolveSessionTelemetryFilePath(lineDir, 'sess-lines')!;
    const lineFileLines = (await readFile(linePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(lineFileLines).toHaveLength(3);
    expect(
      lineFileLines.map(
        (line) => (JSON.parse(line) as { executionId: string }).executionId,
      ),
    ).toEqual(['exec-lines-8', 'exec-lines-9', 'exec-lines-10']);
    await lineProcessor.shutdown();
    await processor.shutdown();
  });

  it('adds byte-cap hysteresis so compaction does not rewrite on every append near the retention cap', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-hyst-'));
    dirsToCleanup.push(dir);
    const probe = spanToOtelLlmRequestRecord(
      fakeReadableSpan({
        attributes: {
          'session.id': 'sess-hyst',
          execution_id: 'exec-h-0',
          'gen_ai.request.model': 'm',
          'llm_request.source': 'main',
          duration_ms: 100,
          success: true,
        },
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 100_000_000],
      }),
    )!;
    const lineBytes = Buffer.byteLength(`${JSON.stringify(probe)}\n`, 'utf8');
    const maxFileBytes = Math.floor(lineBytes * 5.5);
    const processor = new LocalSessionLlmSpanProcessor(dir, {
      maxRecordsPerSession: 1_000,
      compactionTriggerRecords: 1_000,
      maxFileBytes,
    });
    for (let i = 0; i < 6; i++) {
      processor.onEnd(
        fakeReadableSpan({
          attributes: {
            'session.id': 'sess-hyst',
            execution_id: `exec-h-${i}`,
            'gen_ai.request.model': 'm',
            'llm_request.source': 'main',
            duration_ms: 100,
            success: true,
          },
          startTime: [1_700_000_000, 0],
          endTime: [1_700_000_000, 100_000_000],
        }),
      );
    }
    await processor.forceFlush();
    const filePath = resolveSessionTelemetryFilePath(dir, 'sess-hyst')!;
    const lines = (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(lines).toHaveLength(6);
    expect(Buffer.byteLength(`${lines.join('\n')}\n`, 'utf8')).toBeGreaterThan(
      maxFileBytes,
    );
    await processor.shutdown();
  });

  it('caps persisted strings and keeps older records when the newest record exceeds the byte budget', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-cap-'));
    dirsToCleanup.push(dir);
    const processor = new LocalSessionLlmSpanProcessor(dir, {
      maxRecordsPerSession: 10,
      compactionTriggerRecords: 1_000,
      maxFileBytes: 800,
    });
    processor.onEnd(
      fakeReadableSpan({
        attributes: {
          'session.id': 'sess-cap',
          execution_id: 'exec-old',
          'gen_ai.request.model': 'small',
          'llm_request.source': 'main',
          duration_ms: 100,
          success: true,
        },
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 100_000_000],
      }),
    );
    await processor.forceFlush();
    processor.onEnd(
      fakeReadableSpan({
        attributes: {
          'session.id': 'sess-cap',
          execution_id: `exec-${'x'.repeat(1_000)}`,
          'qwen-code.prompt_id': 'p'.repeat(1_000),
          subagent_name: 's'.repeat(1_000),
          'gen_ai.request.model': 'm'.repeat(5_000),
          'llm_request.source': 'main',
          duration_ms: 100,
          success: true,
        },
        startTime: [1_700_000_001, 0],
        endTime: [1_700_000_001, 100_000_000],
      }),
    );
    await processor.forceFlush();
    const kept = await readLocalSessionLlmRecords(dir, 'sess-cap');
    expect(kept.records.map((record) => record.executionId)).toEqual([
      'exec-old',
    ]);

    const capDir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-cap2-'));
    dirsToCleanup.push(capDir);
    const capProcessor = new LocalSessionLlmSpanProcessor(capDir);
    capProcessor.onEnd(
      fakeReadableSpan({
        attributes: {
          'session.id': 'sess-cap2',
          execution_id: 'x'.repeat(2_000),
          'qwen-code.prompt_id': 'p'.repeat(1_000),
          subagent_name: 's'.repeat(1_000),
          'gen_ai.request.model': 'm'.repeat(5_000),
          'llm_request.source': 'main',
          duration_ms: 100,
          success: true,
        },
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 100_000_000],
      }),
    );
    await capProcessor.forceFlush();
    const [capped] = (await readLocalSessionLlmRecords(capDir, 'sess-cap2'))
      .records;
    expect(capped.executionId).toHaveLength(512);
    expect(capped.promptId).toHaveLength(512);
    expect(capped.subagentName).toHaveLength(512);
    expect(capped.model).toHaveLength(1024);
    expect(capped.source).toBe('subagent');
    const subComp = spanToOtelLlmRequestRecord(
      fakeReadableSpan({
        attributes: {
          'session.id': 's',
          execution_id: 'e-c',
          subagent_name: 'Explore',
          'llm_request.source': 'compression',
          'llm_request.context': 'subagent',
          success: true,
        },
        startTime: [1, 0],
        endTime: [1, 1_000_000],
      }),
    );
    expect(subComp?.source).toBe('compression');
    await capProcessor.shutdown();
    await processor.shutdown();
  });

  it('sweeps orphaned compaction temp files on first write', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-orphan-'));
    dirsToCleanup.push(dir);
    const orphan = path.join(
      dir,
      'sess-orphan.jsonl.tmp.12345.1700000000000.1',
    );
    const dottedOrphan = path.join(
      dir,
      'sess.dotted.jsonl.tmp.12345.1700000000000.2',
    );
    const unsafeName = path.join(dir, '..jsonl.tmp.12345.1700000000000.3');
    const freshTemp = path.join(
      dir,
      'sess-fresh.jsonl.tmp.99999.1700000000000.4',
    );
    await writeFile(freshTemp, 'partial', 'utf8');
    await writeFile(orphan, 'partial', 'utf8');
    await writeFile(dottedOrphan, 'partial', 'utf8');
    await writeFile(unsafeName, 'keep', 'utf8');
    for (const p of [orphan, dottedOrphan]) {
      await utimes(p, new Date(0), new Date(0));
    }
    const processor = new LocalSessionLlmSpanProcessor(dir);
    processor.onEnd(
      fakeReadableSpan({
        attributes: {
          'session.id': 'sess-orphan',
          execution_id: 'exec-orphan',
          'gen_ai.request.model': 'm',
          'llm_request.source': 'main',
          duration_ms: 100,
          success: true,
        },
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 100_000_000],
      }),
    );
    await processor.forceFlush();
    await expect(readFile(orphan, 'utf8')).rejects.toThrow();
    await expect(readFile(dottedOrphan, 'utf8')).rejects.toThrow();
    expect(await readFile(unsafeName, 'utf8')).toBe('keep');
    expect(await readFile(freshTemp, 'utf8')).toBe('partial');
    expect(
      (await readLocalSessionLlmRecords(dir, 'sess-orphan')).records,
    ).toHaveLength(1);
    await processor.shutdown();
  });

  it('recreates telemetry dir after external removal and bounds cached per-session counts', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-heal-'));
    dirsToCleanup.push(dir);
    const processor = new LocalSessionLlmSpanProcessor(dir, {
      maxRecordsPerSession: 2,
      compactionTriggerRecords: 3,
    });
    const emit = (sessionId: string, executionId: string, sec: number) =>
      processor.onEnd(
        fakeReadableSpan({
          attributes: {
            'session.id': sessionId,
            execution_id: executionId,
            'gen_ai.request.model': 'qwen3-coder-plus',
            'llm_request.source': 'main',
            duration_ms: 50,
            success: true,
          },
          startTime: [1_700_000_000 + sec, 0],
          endTime: [1_700_000_000 + sec, 50_000_000],
        }),
      );

    emit('sess-heal', 'exec-before', 1);
    await processor.forceFlush();
    await rm(dir, { recursive: true, force: true });
    emit('sess-heal', 'exec-after', 2);
    await processor.forceFlush();
    expect(
      (await readLocalSessionLlmRecords(dir, 'sess-heal')).records.map(
        (r) => r.executionId,
      ),
    ).toEqual(['exec-after']);

    // Evict sess-heal (>256 newer sessions), append a valid + corrupt external line, and confirm raw-line recount triggers compaction that purges the corrupt line.
    for (let i = 0; i < 257; i++) {
      emit(`sess-evict-${i}`, `exec-e-${i}`, 10 + i);
      if (i % 32 === 31) await processor.forceFlush();
    }
    await processor.forceFlush();
    const healPath = resolveSessionTelemetryFilePath(dir, 'sess-heal')!;
    const existingLine = (await readFile(healPath, 'utf8')).trim();
    const corruptLine = '{"v":1,"executionId":"corrupt-partial';
    await writeFile(
      healPath,
      `${existingLine.replace('exec-after', 'exec-ext')}\n${corruptLine}\n`,
      'utf8',
    );
    emit('sess-heal', 'exec-trigger', 300);
    await processor.forceFlush();
    expect(
      (await readLocalSessionLlmRecords(dir, 'sess-heal')).records.map(
        (r) => r.executionId,
      ),
    ).toEqual(['exec-ext', 'exec-trigger']);
    const rawAfterTrigger = await readFile(healPath, 'utf8');
    expect(rawAfterTrigger.trim().split('\n').filter(Boolean)).toHaveLength(2);
    expect(rawAfterTrigger).not.toContain(corruptLine);
    await processor.shutdown();
  });

  it('skips managed side-query spans without standard llm request attributes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-side-'));
    dirsToCleanup.push(dir);
    await initLocalTelemetry(dir);
    const tracer = trace.getTracer('qwen-code');
    const span = tracer.startSpan('qwen-code.llm_request', {
      kind: SpanKind.CLIENT,
      attributes: {
        'session.id': 'sess-side-query',
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'mock-model',
        'qwen-code.side_query': true,
      },
    });
    span.end();
    await forceFlushTraces();
    const { records } = await readLocalSessionLlmRecords(
      dir,
      'sess-side-query',
    );
    expect(records).toEqual([]);
  });

  it('preserves full session, execution, prompt, and model identity before SDK attribute truncation', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-limit-'));
    dirsToCleanup.push(dir);
    const prevLimit = process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'];
    process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'] = '32';
    try {
      await initLocalTelemetry(dir);
      const sessionId = '12345678-1234-4123-8123-1234567890ab';
      const executionId = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
      const promptId = 'p'.repeat(64);
      const longModel = 'model-'.repeat(24);
      const { span } = startLLMRequestSpanWithContext(longModel, promptId, {
        sessionId,
        executionId,
        source: 'main',
      });
      endLLMRequestSpan(span, {
        success: true,
        responseModel: `${longModel}-resp`,
        inputTokens: 100,
        outputTokens: 20,
        ttftMs: 30,
        generationMs: 25,
        durationMs: 60,
      });
      await forceFlushTraces();
      const { records } = await readLocalSessionLlmRecords(dir, sessionId);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        sessionId,
        executionId,
        promptId,
        model: `${longModel}-resp`,
      });
      const aggregate = aggregatePerRequestTelemetry([
        ...records,
        { ...records[0]!, executionId: 'retry', outcome: 'error' },
        {
          ...records[0]!,
          executionId: 'other-version',
          model: longModel,
          modelKey: undefined,
        },
      ]);
      const expectedKey = managedModelTelemetryKey(longModel);
      expect(Object.keys(aggregate.timingSamplesByModel)).toEqual([
        expectedKey,
      ]);
      expect(Object.keys(aggregate.failuresByModel)).toEqual([expectedKey]);
      expect(aggregate.usageHistory.minutes[0]?.modelChange).toBe(0);
    } finally {
      if (prevLimit === undefined) {
        delete process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'];
      } else {
        process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'] = prevLimit;
      }
    }
  });

  it('preserves original source and cancellation state when attribute limits truncate them', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-short-'));
    dirsToCleanup.push(dir);
    const prevLimit = process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'];
    process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'] = '8';
    try {
      await initLocalTelemetry(dir);
      const { span } = startLLMRequestSpanWithContext(
        'mock-model',
        'prompt-short',
        {
          sessionId: 's1',
          executionId: 'exec-source-cancel',
          source: 'compression',
        },
      );
      endLLMRequestSpan(span, {
        success: false,
        cancelled: true,
        durationMs: 50,
      });
      await forceFlushTraces();
      const { records } = await readLocalSessionLlmRecords(dir, 's1');
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        executionId: 'exec-source-cancel',
        source: 'compression',
        outcome: 'cancelled',
        failureReason: 'cancelled',
      });
    } finally {
      if (prevLimit === undefined) {
        delete process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'];
      } else {
        process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'] = prevLimit;
      }
    }
  });

  it('normalizes local failureReason consistently with span attributes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-reason-'));
    dirsToCleanup.push(dir);
    await initLocalTelemetry(dir);

    const rawSecret = 'raw upstream error sk-secret-12345';
    const invalid = startLLMRequestSpanWithContext(
      'mock-model',
      'prompt-invalid-failure',
      { sessionId: 's-reason', executionId: 'exec-invalid-failure' },
    );
    endLLMRequestSpan(invalid.span, {
      success: false,
      failureReason: rawSecret as unknown as ModelFailureReason,
    });

    const valid = startLLMRequestSpanWithContext(
      'mock-model',
      'prompt-valid-failure',
      { sessionId: 's-reason', executionId: 'exec-valid-failure' },
    );
    endLLMRequestSpan(valid.span, {
      success: false,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });

    const success = startLLMRequestSpanWithContext(
      'mock-model',
      'prompt-success-failure',
      { sessionId: 's-reason', executionId: 'exec-success-failure' },
    );
    endLLMRequestSpan(success.span, {
      success: true,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });

    await forceFlushTraces();
    const { records } = await readLocalSessionLlmRecords(dir, 's-reason');
    expect(records).toHaveLength(3);
    const byId = new Map(records.map((record) => [record.executionId, record]));
    expect(byId.get('exec-invalid-failure')).toMatchObject({
      outcome: 'error',
      failureReason: 'unknown',
    });
    expect(byId.get('exec-valid-failure')).toMatchObject({
      outcome: 'error',
      failureReason: 'rate_limited',
    });
    expect(byId.get('exec-success-failure')).toMatchObject({
      outcome: 'success',
    });
    expect(byId.get('exec-success-failure')?.failureReason).toBeUndefined();
    const filePath = resolveSessionTelemetryFilePath(dir, 's-reason')!;
    expect(await readFile(filePath, 'utf8')).not.toContain(rawSecret);
  });

  it('gives a contradictory cancelled=false identity precedence over a cancelled failure_reason', () => {
    const span = fakeReadableSpan({
      attributes: {
        'session.id': 'sess-contradictory',
        execution_id: 'exec-contradictory',
        'gen_ai.request.model': 'mock-model',
        'llm_request.source': 'main',
        success: false,
        failure_reason: 'cancelled',
      },
    });
    registerLocalLlmSpanIdentity(span, {
      sessionId: 'sess-contradictory',
      executionId: 'exec-contradictory',
      cancelled: false,
      failureReason: 'cancelled',
    });
    expect(spanToOtelLlmRequestRecord(span)?.outcome).toBe('error');
  });

  it('keeps full raw errorType for failure kinds when error_type is truncated', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-kind-'));
    dirsToCleanup.push(dir);
    const prevLimit = process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'];
    process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'] = '8';
    try {
      await initLocalTelemetry(dir);
      const failures: Array<{
        executionId: string;
        errorType?: string;
        failureReason: ModelFailureReason;
        errorStatusCode?: number;
      }> = [
        {
          executionId: 'exec-net',
          errorType: 'APIConnectionError',
          failureReason: MODEL_FAILURE_REASON_NETWORK_ERROR,
        },
        {
          executionId: 'exec-timeout',
          errorType: 'APIConnectionTimeoutError',
          failureReason: MODEL_FAILURE_REASON_TIMEOUT,
        },
        {
          executionId: 'exec-http',
          errorType: 'APIConnectionTimeoutError',
          failureReason: MODEL_FAILURE_REASON_TIMEOUT,
          errorStatusCode: 429,
        },
        {
          executionId: 'exec-no-type',
          failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
        },
      ];
      for (const failure of failures) {
        const { span } = startLLMRequestSpanWithContext(
          'mock-model',
          `prompt-${failure.executionId}`,
          {
            sessionId: 's-short-kind',
            executionId: failure.executionId,
            source: 'main',
          },
        );
        endLLMRequestSpan(span, {
          success: false,
          ...(failure.errorType ? { errorType: failure.errorType } : {}),
          failureReason: failure.failureReason,
          ...(failure.errorStatusCode !== undefined
            ? { errorStatusCode: failure.errorStatusCode }
            : {}),
        });
      }
      await forceFlushTraces();
      const { records } = await readLocalSessionLlmRecords(dir, 's-short-kind');
      expect(records).toHaveLength(4);
      const byId = new Map(
        records.map((record) => [record.executionId, record]),
      );
      expect(byId.get('exec-net')?.errorType).toBe('APIConnectionError');
      expect(byId.get('exec-net')?.failureReason).toBe('network_error');
      expect(byId.get('exec-timeout')?.errorType).toBe(
        'APIConnectionTimeoutError',
      );
      expect(byId.get('exec-timeout')?.failureReason).toBe('timeout');
      expect(byId.get('exec-http')?.errorType).toBe(
        'APIConnectionTimeoutError',
      );
      expect(byId.get('exec-http')?.errorStatusCode).toBe(429);
      expect(byId.get('exec-no-type')?.errorType).toBe('llm_error');
      expect(byId.get('exec-no-type')?.failureReason).toBe('rate_limited');

      const aggregate = aggregatePerRequestTelemetry(records, {
        sessionId: 's-short-kind',
      });
      const modelKey = managedModelTelemetryKey('mock-model');
      expect(aggregate.failuresByModel[modelKey]?.byKind).toEqual({
        APIConnectionError: 1,
        APIConnectionTimeoutError: 1,
        '429': 1,
        llm_error: 1,
      });
    } finally {
      if (prevLimit === undefined) {
        delete process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'];
      } else {
        process.env['OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'] = prevLimit;
      }
    }
  });

  it('initializes local-only OTel SDK and flushes real LLM request spans to session JSONL', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-sdk-'));
    dirsToCleanup.push(dir);

    await initLocalTelemetry(dir);
    expect(isTelemetrySdkInitialized()).toBe(true);
    const nonLlmSpan = trace.getTracer('test').startSpan('qwen-code.tool_call');
    expect(nonLlmSpan.isRecording()).toBe(false);
    nonLlmSpan.end();

    const { span } = startLLMRequestSpanWithContext(
      'qwen3-coder-plus',
      'prompt-live-1',
      { sessionId: 'sess-live-1', executionId: 'exec-live-1', source: 'main' },
    );
    expect(span.isRecording()).toBe(true);
    endLLMRequestSpan(span, {
      success: true,
      inputTokens: 400,
      outputTokens: 60,
      candidatesTokenCount: 45,
      thoughtsTokenCount: 15,
      cachedInputTokens: 200,
      cachedInputTokensReported: true,
      ttftMs: 55,
      generationMs: 42,
      firstVisibleOffsetMs: 58,
      durationMs: 100,
      attempt: 2,
    });

    const { span: auxSpan } = startLLMRequestSpanWithContext(
      'qwen3-coder-plus',
      'prompt-live-aux',
      {
        sessionId: 'sess-live-1',
        executionId: 'exec-live-aux',
        source: 'main',
      },
    );
    endLLMRequestSpan(auxSpan, {
      success: true,
      inputTokens: 120,
      outputTokens: 20,
      ttftMs: 40,
      generationMs: 30,
      durationMs: 70,
      timingExcluded: true,
    });

    await forceFlushTraces();
    const { records } = await readLocalSessionLlmRecords(dir, 'sess-live-1');
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      executionId: 'exec-live-1',
      sessionId: 'sess-live-1',
      promptId: 'prompt-live-1',
      source: 'main',
      model: 'qwen3-coder-plus',
      inputTokens: 400,
      outputTokens: 60,
      candidatesTokens: 45,
      thoughtsTokens: 15,
      cachedTokens: 200,
      ttftMs: 55,
      generationMs: 42,
      firstVisibleOffsetMs: 58,
      attempt: 2,
      outcome: 'success',
    });
    expect(records[0]?.timingExcluded).toBeUndefined();
    expect(records[1]).toMatchObject({
      executionId: 'exec-live-aux',
      timingExcluded: true,
      outcome: 'success',
    });
    const liveAgg = aggregatePerRequestTelemetry(records, {
      sessionId: 'sess-live-1',
    });
    expect(
      liveAgg.timingSamplesByModel[
        managedModelTelemetryKey('qwen3-coder-plus')
      ],
    ).toHaveLength(1);
  });

  it('captures 100% of LLM spans locally even when external OTel sets OTEL_TRACES_SAMPLER=always_off', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qwen-local-otel-coexist-'));
    dirsToCleanup.push(dir);
    const outfile = path.join(dir, 'remote-otel.jsonl');
    const prevSampler = process.env['OTEL_TRACES_SAMPLER'];
    process.env['OTEL_TRACES_SAMPLER'] = 'always_off';

    try {
      await initializeTelemetry(
        createRuntimeConfig({
          getTelemetryEnabled: () => true,
          getTelemetryOutfile: () => outfile,
          getLocalSessionTraceDir: () => dir,
        }),
      );

      const { span } = startLLMRequestSpanWithContext(
        'qwen3-coder-plus',
        'prompt-coexist',
        {
          sessionId: 'sess-coexist',
          executionId: 'exec-coexist',
          source: 'main',
        },
      );
      endLLMRequestSpan(span, {
        success: true,
        inputTokens: 300,
        outputTokens: 40,
        ttftMs: 30,
        generationMs: 25,
        durationMs: 60,
      });

      await forceFlushTraces();
      const { records } = await readLocalSessionLlmRecords(dir, 'sess-coexist');
      expect(records).toHaveLength(1);
      expect(records[0]?.executionId).toBe('exec-coexist');
      await shutdownTelemetry();
      // Remote outfile exporter must honor OTEL_TRACES_SAMPLER=always_off and drop the unsampled span.
      const remoteContent = await readFile(outfile, 'utf8').catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        },
      );
      expect(remoteContent).not.toContain('exec-coexist');
    } finally {
      if (prevSampler === undefined) {
        delete process.env['OTEL_TRACES_SAMPLER'];
      } else {
        process.env['OTEL_TRACES_SAMPLER'] = prevSampler;
      }
    }
  });
});
