/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { resolveSessionScanner } from './session-scanner.js';
import {
  loadUsageHistoryWithLive,
  _resetReplayCacheForTest,
} from './usageHistoryService.js';
import {
  discoverAndSummarizeUsageWithRust,
  resetUsageScannerForTesting,
  setUsageReadlineUnicodeSeparatorsForTesting,
  setUsageScannerSpawnForTesting,
  summarizeUsageTranscriptsWithRust,
} from './usage-scanner.js';

it('imports the usage scanner without creating a readline interface', async () => {
  const createInterface = vi.fn(() => ({ close: vi.fn() }));
  vi.resetModules();
  vi.doMock('node:readline', () => ({ default: { createInterface } }));
  try {
    await import('./usage-scanner.js');
    expect(createInterface).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('node:readline');
    vi.resetModules();
  }
});

const describeWithBinary =
  resolveSessionScanner() !== undefined ? describe : describe.skip;

async function hostSplitsUnicodeLines() {
  const lines = readline.createInterface({
    input: Readable.from([Buffer.from('a\u2028b\u2029c\n')]),
    crlfDelay: Infinity,
  });
  const rows = [];
  for await (const line of lines) rows.push(line);
  return rows.length === 3;
}

function apiLine(
  sessionId: string,
  cwd: string,
  timestamp: string,
  model = 'm-test',
  executionId?: string,
): string {
  return JSON.stringify({
    uuid: `${sessionId}-${timestamp}-${model}`,
    sessionId,
    cwd,
    timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': timestamp,
        ...(executionId ? { execution_id: executionId } : {}),
        model,
        duration_ms: 10,
        input_token_count: 10,
        output_token_count: 5,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        total_token_count: 15,
      },
    },
  });
}

function toolLine(sessionId: string, cwd: string, timestamp: string): string {
  return JSON.stringify({
    uuid: `tool-${timestamp}`,
    sessionId,
    cwd,
    timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.tool_call',
        'event.timestamp': timestamp,
        function_name: 'run_shell_command',
        duration_ms: 7,
        success: true,
      },
    },
  });
}

describeWithBinary('usage-scanner recovered rows and chunk boundaries', () => {
  let tmpHome: string;
  let qwenDir: string;
  let globalDirSpy: ReturnType<typeof vi.spyOn>;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-chunks-'));
    qwenDir = path.join(tmpHome, '.qwen');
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
    };
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    process.env['QWEN_USAGE_REPLAY_MIN_FILES'] = '0';
    process.env['QWEN_USAGE_REPLAY_MIN_BYTES'] = '0';
    _resetReplayCacheForTest();
    resetUsageScannerForTesting();
  });

  afterEach(() => {
    globalDirSpy.mockRestore();
    resetUsageScannerForTesting();
    _resetReplayCacheForTest();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function transcript(
    sessionId: string,
    lines: string[],
    projectId = 'unused-project',
  ): string {
    const chatsDir = path.join(qwenDir, 'projects', projectId, 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
    return filePath;
  }

  async function expectNativeParity(
    filePaths: string[],
    fallbackPaths: readonly string[] = [],
  ) {
    const direct = await summarizeUsageTranscriptsWithRust(
      filePaths.map((filePath) => ({
        filePath,
        size: fs.statSync(filePath).size,
      })),
    );
    for (const filePath of filePaths) {
      expect(direct?.get(filePath)?.status).toBe(
        fallbackPaths.includes(filePath) ? 'fallback' : 'ok',
      );
    }

    _resetReplayCacheForTest();
    const spawnSpy = vi.fn(spawn);
    setUsageScannerSpawnForTesting(spawnSpy as unknown as typeof spawn);
    let native;
    try {
      native = await loadUsageHistoryWithLive({ sinceMs: 0 });
    } finally {
      setUsageScannerSpawnForTesting(undefined);
    }
    expect(spawnSpy).toHaveBeenCalled();
    _resetReplayCacheForTest();
    process.env['QWEN_DISABLE_RUST_USAGE_SCAN'] = '1';
    let js;
    try {
      js = await loadUsageHistoryWithLive({ sinceMs: 0 });
    } finally {
      delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    }
    expect(native).toEqual(js);
    return native;
  }

  it('replays a >16 MiB file in chunks without losing ordered effects or malformed rows', async () => {
    const sessionId = '50000000-0000-4000-8000-000000000001';
    const cwd = '/repo/chunked';
    const lines = [
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
      }),
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.500Z',
        type: 'user',
        nested: { forkedFrom: 'parent-session' },
      }),
    ];
    const filler = 'x'.repeat(700_000);
    for (let index = 0; index < 24; index++) {
      const timestamp = `2026-12-01T00:00:${String(index + 1).padStart(2, '0')}.000Z`;
      lines.push(
        apiLine(
          sessionId,
          cwd,
          timestamp,
          index % 2 === 0 ? 'm-alpha' : 'm-beta',
          `exec-${index}`,
        ),
      );
      if (index % 3 === 0) lines.push(toolLine(sessionId, cwd, timestamp));
      lines.push(
        JSON.stringify({
          sessionId,
          cwd,
          timestamp,
          type: 'user',
          text: `${filler}\u2028tail`,
        }),
      );
    }
    lines.push(
      apiLine(sessionId, cwd, '2026-12-01T00:00:25.000Z').replace(
        '"ui_telemetry"',
        '"ui\\u005ftelemetry"',
      ),
    );
    lines.push(
      `{"sessionId":"${sessionId}","cwd":"${cwd}","timestamp":"2026-12-01T00:00:26.000Z","type":"system","subtype":"ui_telemetry","payload":`,
    );
    // Final row of a chunked file ends in a raw separator right before the
    // newline, so the split leaves an empty remainder in the last partition.
    lines.push(
      `${JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:27.000Z',
        type: 'user',
      })}\u2028`,
    );
    const filePath = transcript(sessionId, lines);
    expect(fs.statSync(filePath).size).toBeGreaterThan(16 * 1024 * 1024);

    const nestedSplitPath = transcript('50000000-0000-4000-8000-000000000003', [
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
      }),
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:01.000Z',
        type: 'user',
        nested: { forkedFrom: 'parent-session' },
        text: 'before\u2028after',
      }),
    ]);
    const records = await expectNativeParity(
      [filePath, nestedSplitPath],
      (await hostSplitsUnicodeLines()) ? [nestedSplitPath] : [],
    );
    expect(records).toHaveLength(1);
    expect(
      Object.values(records[0]!.models).reduce(
        (sum, model) => sum + model.requests,
        0,
      ),
    ).toBe(24);
    expect(records[0]!.tools.totalCalls).toBe(8);
    expect(
      Object.values(records[0]!.models).reduce(
        (sum, model) => sum + model.totalTokens,
        0,
      ),
    ).toBe(360);
  });

  it('accepts a 70 MiB physical line while preserving the JS summary', async () => {
    const sessionId = '50000000-0000-4000-8000-000000000002';
    const cwd = '/repo/long-line';
    const paddedLine = JSON.stringify({
      sessionId,
      cwd,
      timestamp: '2026-12-01T00:00:01.000Z',
      type: 'user',
      text: 'x'.repeat(70 * 1024 * 1024),
    });
    const filePath = transcript(sessionId, [
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
      }),
      paddedLine,
      apiLine(sessionId, cwd, '2026-12-01T00:00:02.000Z'),
    ]);
    expect(Buffer.byteLength(paddedLine)).toBeGreaterThan(70 * 1024 * 1024);

    const records = await expectNativeParity([filePath]);
    expect(records).toHaveLength(1);
    expect(records[0]!.models['m-test']?.requests).toBe(1);
    expect(records[0]!.models['m-test']?.totalTokens).toBe(15);
  });

  it('keeps the end timestamp when a row ends in a raw separator or a blank line follows', async () => {
    const cwd = '/repo/trailing-separator';
    const header = (sessionId: string) =>
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
      });

    const closedSid = '50000000-0000-4000-8000-000000000010';
    const closedPath = transcript(closedSid, [
      header(closedSid),
      apiLine(closedSid, cwd, '2026-12-01T00:00:01.000Z'),
      `${JSON.stringify({
        sessionId: closedSid,
        cwd,
        timestamp: '2026-12-01T00:00:02.000Z',
        type: 'user',
      })}\u2028`,
    ]);

    const tornSid = '50000000-0000-4000-8000-000000000011';
    const tornPath = transcript(tornSid, [
      header(tornSid),
      apiLine(tornSid, cwd, '2026-12-01T00:00:01.000Z'),
      `{"sessionId":"${tornSid}","cwd":"${cwd}","timestamp":"2026-12-01T00:00:03.000Z","type":"user","text":"tail\u2028`,
    ]);

    const blankSid = '50000000-0000-4000-8000-000000000012';
    const blankPath = transcript(blankSid, [
      header(blankSid),
      apiLine(blankSid, cwd, '2026-12-01T00:00:01.000Z'),
      JSON.stringify({
        sessionId: blankSid,
        cwd,
        timestamp: '2026-12-01T00:00:04.000Z',
        type: 'user',
      }),
      '',
    ]);

    // A >64 KiB UTF-16 torn tail whose depth-1 colon is space-padded: JS reads
    // the end timestamp with extractLastTopLevelTimestamp (spaces/tabs allowed
    // around the colon) while the row timestamp stays the first raw match.
    const spacedSid = '50000000-0000-4000-8000-000000000014';
    const spacedPath = transcript(spacedSid, [
      header(spacedSid),
      apiLine(spacedSid, cwd, '2026-12-01T00:00:01.000Z'),
      `{"payload":{"timestamp":"2026-12-01T00:00:05.000Z"},"timestamp" : "2026-12-01T00:00:06.000Z","pad":"${'x'.repeat(70_000)}",}`,
    ]);

    const filePaths = [closedPath, tornPath, blankPath, spacedPath];
    await expectNativeParity(filePaths);

    const direct = await summarizeUsageTranscriptsWithRust(
      filePaths.map((filePath) => ({
        filePath,
        size: fs.statSync(filePath).size,
      })),
    );
    const dataOf = (filePath: string) => {
      const outcome = direct?.get(filePath);
      if (outcome?.status !== 'ok') {
        throw new Error(`expected native ok, got ${outcome?.status}`);
      }
      return outcome.data;
    };
    // JS skips blank rows (`line.trim().length === 0`), so neither the empty
    // remainder after a split nor a trailing blank line may move the tail.
    expect(dataOf(closedPath).endTimestamp).toBe('2026-12-01T00:00:02.000Z');
    expect(dataOf(tornPath).lastTsFallback).toBe('2026-12-01T00:00:03.000Z');
    expect(dataOf(blankPath).endTimestamp).toBe('2026-12-01T00:00:04.000Z');
    expect(dataOf(spacedPath).endTimestamp).toBe('2026-12-01T00:00:06.000Z');
    expect(dataOf(spacedPath).lastTsFallback).toBe('2026-12-01T00:00:05.000Z');
  });

  const prlimitBin =
    process.platform === 'linux' && process.getuid?.() !== 0
      ? ['/usr/bin/prlimit', '/bin/prlimit', 'prlimit'].find(
          (bin) => spawnSync(bin, ['--version']).status === 0,
        )
      : undefined;

  it.skipIf(!prlimitBin)(
    'completes all three native usage queues when worker creation is refused',
    () => {
      const ids = ['one', 'three', 'two', 'big'];
      const bigRows = 3;
      const paths = ids.map((id, i) => {
        const rows = id === 'big' ? bigRows : i + 1;
        const lines = Array.from({ length: rows }, (_, n) =>
          apiLine(id, '/repo', `2026-12-01T10:00:0${n}.000Z`, id),
        );
        if (id === 'big') {
          // Cross USAGE_SINGLE_FILE_MT_MIN_BYTES so the per-file partition pool
          // is refused as well, not just the three outer queues.
          const filler = JSON.stringify({
            sessionId: id,
            cwd: '/repo',
            timestamp: '2026-12-01T10:00:09.000Z',
            type: 'user',
            text: 'x'.repeat(700_000),
          });
          for (let n = 0; n < 25; n += 1) lines.push(filler);
        }
        // One project per session so --projects-dir discovery sees four dirs.
        return transcript(id, lines, id);
      });
      expect(fs.statSync(paths[ids.indexOf('big')]!).size).toBeGreaterThan(
        16 * 1024 * 1024,
      );
      const parseNormalized = (stdout: string) => {
        const frames = stdout
          .trim()
          .split('\n')
          .map(
            (line) =>
              JSON.parse(line) as {
                type: string;
                idx?: number;
                sessionId?: string;
                discovered?: number;
                toScan?: number;
                models?: Array<[string, number[]]>;
              },
          );
        return {
          header: frames[0],
          plan: frames.filter((frame) => frame.type === 'plan'),
          files: frames
            .filter((frame) => frame.type === 'file')
            .sort((a, b) => Number(a.idx) - Number(b.idx)),
          done: frames.at(-1),
        };
      };
      const helper = resolveSessionScanner()!;
      for (const mode of [
        ['--files-stdin'],
        ['--projects-dir', path.join(qwenDir, 'projects')],
      ]) {
        const input =
          mode[0] === '--files-stdin' ? `${paths.join('\n')}\n` : '';
        const helperArgs = ['summarize-usage', '--threads', '4', ...mode];
        const control = spawnSync(helper, helperArgs, {
          encoding: 'utf8',
          input,
        });
        expect(control.status).toBe(0);
        const restricted = spawnSync(
          prlimitBin!,
          ['--nproc=1', '--', helper, ...helperArgs],
          { encoding: 'utf8', input },
        );
        expect(restricted.status).toBe(0);
        const expected = parseNormalized(control.stdout);
        const actual = parseNormalized(restricted.stdout);
        expect(actual).toEqual(expected);
        expect(actual.header.type).toBe('header');
        expect(actual.done).toMatchObject(
          mode[0] === '--projects-dir'
            ? { type: 'done', discovered: ids.length }
            : { type: 'done' },
        );
        expect(actual.plan).toEqual(
          mode[0] === '--projects-dir'
            ? [{ type: 'plan', discovered: ids.length, toScan: ids.length }]
            : [],
        );
        expect(
          actual.files
            .map((file) => file.idx)
            .sort((a, b) => Number(a) - Number(b)),
        ).toEqual(ids.map((_, idx) => idx));
        // Discovery emits directory order, so align frames to the manifest.
        const bySession = [...actual.files].sort(
          (a, b) =>
            ids.indexOf(String(a.sessionId)) - ids.indexOf(String(b.sessionId)),
        );
        expect(bySession).toMatchObject(
          ids.map((sessionId) => {
            const rows =
              sessionId === 'big' ? bigRows : ids.indexOf(sessionId) + 1;
            return {
              type: 'file',
              sessionId,
              status: 'ok',
              hasEvents: true,
              models: [
                [
                  sessionId,
                  [rows, 0, 10 * rows, 5 * rows, 0, 0, 15 * rows, 10 * rows, 0],
                ],
              ],
            };
          }),
        );
      }
    },
  );

  it('counts only telemetry rows kept intact by the host readline', async () => {
    const sessionId = '50000000-0000-4000-8000-000000000014';
    const cwd = '/repo/separators';
    const ts = '2026-12-01T00:00:01.000Z';
    const event = apiLine(sessionId, cwd, ts);
    const file = transcript(sessionId, [
      JSON.stringify({ sessionId, cwd, timestamp: ts }),
      event,
      ...['\u2028', '\u2029'].map(
        (sep) => `${event.slice(0, -1)},"text":"a${sep}b"}`,
      ),
    ]);
    const records = await expectNativeParity([file]);
    expect(records[0]?.models['m-test']?.requests).toBe(
      (await hostSplitsUnicodeLines()) ? 1 : 3,
    );
  });

  it('keeps escaped separators in model names inside a single response frame', async () => {
    const cwd = '/repo/frames';
    const timestamp = '2026-12-01T00:00:01.000Z';
    const models = ['ordinary', 'a\u2028b\u2029c'];
    const paths = models.map((model, i) => {
      const sessionId = `50000000-0000-4000-8000-00000000001${i + 5}`;
      return transcript(sessionId, [
        JSON.stringify({ sessionId, cwd, timestamp }),
        apiLine(sessionId, cwd, timestamp, model)
          .replace('"subtype"', '"sub\\u0074ype"')
          .replaceAll('\u2028', '\\u2028')
          .replaceAll('\u2029', '\\u2029'),
      ]);
    });
    const records = await expectNativeParity(paths);
    for (const model of models) {
      expect(
        records.some((record) => record.models[model]?.requests === 1),
      ).toBe(true);
    }
    const discovered = await discoverAndSummarizeUsageWithRust({
      projectsDir: path.join(qwenDir, 'projects'),
    });
    expect(discovered?.entries).toMatchObject(
      paths.map(() => ({ kind: 'scanned', outcome: { status: 'ok' } })),
    );
  });

  it('defers unrepresentable escaped timestamps in large torn tails to JS', async () => {
    const sessionId = '50000000-0000-4000-8000-000000000017';
    const cwd = '/repo/surrogate';
    const timestamp = '2026-12-01T10:00:00.000Z';
    const file = transcript(sessionId, [
      JSON.stringify({ sessionId, cwd, timestamp }),
      apiLine(sessionId, cwd, timestamp),
      `{"nested":{"timestamp":"2026-12-01T10:02:00.000Z"},"timestamp":"2026-12-01T10:05:00.000Z\\u0000\\ud800","pad":"${'x'.repeat(70_000)}",`,
    ]);
    const records = await expectNativeParity([file], [file]);
    expect(records).toHaveLength(1);
    expect(records[0]?.durationMs).toBe(300_000);
  });

  it('honors the readline flag in both directions on any host', async () => {
    const sessionId = '50000000-0000-4000-8000-000000000013';
    const cwd = '/repo/forced-flag';
    const filePath = transcript(sessionId, [
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
      }),
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T00:00:01.000Z',
        type: 'user',
        nested: { forkedFrom: 'parent-session' },
        text: 'before\u2028after',
      }),
    ]);
    const candidates = [{ filePath, size: fs.statSync(filePath).size }];
    try {
      for (const split of [true, false]) {
        setUsageReadlineUnicodeSeparatorsForTesting(split);
        const expected = split ? 'fallback' : 'ok';
        const direct = await summarizeUsageTranscriptsWithRust(candidates);
        expect(direct?.get(filePath)?.status).toBe(expected);
        const discovered = await discoverAndSummarizeUsageWithRust({
          projectsDir: path.join(qwenDir, 'projects'),
        });
        expect(discovered?.entries).toMatchObject([
          {
            kind: 'scanned',
            meta: { path: filePath },
            outcome: { status: expected },
          },
        ]);
      }
    } finally {
      setUsageReadlineUnicodeSeparatorsForTesting(undefined);
    }
  });

  it('matches JS on deep nesting, small nested-fork re-stringification, line-1 escaped telemetry, and raw control chars in large tails', async () => {
    const cwd = '/repo/adversarial-edges';
    const header = (sessionId: string) =>
      JSON.stringify({
        sessionId,
        cwd,
        timestamp: '2026-12-01T10:00:00.000Z',
        type: 'user',
      });

    // 1. Valid JSON telemetry nested deeper than Rust's 256-level parser cap:
    // must fail closed to JS rather than dropping the event as malformed.
    const deepSid = '50000000-0000-4000-8000-000000000021';
    const deepArray = `${'['.repeat(270)}0${']'.repeat(270)}`;
    const deepPath = transcript(deepSid, [
      header(deepSid),
      `{"uuid":"u-deep","sessionId":"${deepSid}","cwd":"${cwd}","timestamp":"2026-12-01T10:00:01.000Z","type":"system","subtype":"ui_telemetry","deep":${deepArray},"systemPayload":{"uiEvent":{"event.name":"qwen-code.api_response","event.timestamp":"2026-12-01T10:00:01.000Z","model":"m-deep","duration_ms":10,"input_token_count":1000,"output_token_count":500,"cached_content_token_count":0,"thoughts_token_count":0,"total_token_count":1500}}}`,
    ]);

    // 2. <=64 KiB nested forkedFrom + escaped ui_telemetry: JS JSON.stringify
    // unescapes subtype to "ui_telemetry", so native must fail closed.
    const escForkTeleSid = '50000000-0000-4000-8000-000000000022';
    const escForkTelePath = transcript(escForkTeleSid, [
      header(escForkTeleSid),
      JSON.stringify({
        uuid: 'u-ef',
        sessionId: escForkTeleSid,
        cwd,
        timestamp: '2026-12-01T10:00:01.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        nested: { forkedFrom: 'parent' },
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-12-01T10:00:01.000Z',
            model: 'm-ef',
            duration_ms: 10,
            input_token_count: 10,
            output_token_count: 5,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: 15,
          },
        },
      }).replace('"ui_telemetry"', '"ui\\u005ftelemetry"'),
    ]);

    // 3. <=64 KiB nested forkedFrom + integer key "0" hoisting an earlier
    // nested timestamp during JS JSON.stringify.
    const hoistSid = '50000000-0000-4000-8000-000000000023';
    const hoistPath = transcript(hoistSid, [
      header(hoistSid),
      apiLine(hoistSid, cwd, '2026-12-01T10:00:01.000Z'),
      '{"timestamp":"2026-12-01T10:05:00.000Z","nested":{"forkedFrom":"parent"},"0":{"timestamp":"2026-12-01T10:01:00.000Z"},"type":"user"}',
      '{"type":"user","broken":',
    ]);

    // 4. <=64 KiB nested forkedFrom + duplicate key shadowing a nested timestamp.
    const dupShadowSid = '50000000-0000-4000-8000-000000000024';
    const dupShadowPath = transcript(dupShadowSid, [
      header(dupShadowSid),
      apiLine(dupShadowSid, cwd, '2026-12-01T10:00:01.000Z'),
      '{"a":{"timestamp":"2026-12-01T10:01:00.000Z"},"a":{"x":1},"timestamp":"2026-12-01T10:05:00.000Z","nested":{"forkedFrom":"parent"}}',
      '{"type":"user","broken":',
    ]);

    // 5. Line-1 escaped ui_telemetry without forkedFrom: JS skips it on raw
    // substring check, so native must also emit no usage event.
    const line1EscSid = '50000000-0000-4000-8000-000000000025';
    const line1EscPath = transcript(line1EscSid, [
      apiLine(line1EscSid, cwd, '2026-12-01T10:00:00.000Z').replace(
        '"ui_telemetry"',
        '"ui\\u005ftelemetry"',
      ),
    ]);

    // 6. >64 KiB torn tail whose second depth-1 timestamp contains a raw tab:
    // JS overwrites the first depth-1 value with the unparseable raw string
    // and falls back to lastTsFallback.
    const rawTabSid = '50000000-0000-4000-8000-000000000026';
    const rawTabPath = transcript(rawTabSid, [
      header(rawTabSid),
      apiLine(rawTabSid, cwd, '2026-12-01T10:00:01.000Z'),
      `{"nested":{"timestamp":"2026-12-01T10:02:00.000Z"},"timestamp":"2026-12-01T10:10:00.000Z","pad":"${'x'.repeat(70_000)}","timestamp":"2026\tbad",`,
    ]);

    // 7. Leading spaces pushing untrimmed length > 64 KiB while trimmed <= 64 KiB:
    // JS checks `lastLine.length` before trimming and extracts the depth-1 ts.
    const leadingWsSid = '50000000-0000-4000-8000-000000000027';
    const wsPrefix =
      '{"nested":{"timestamp":"2026-12-01T10:02:00.000Z"},"timestamp":"2026-12-01T10:05:00.000Z","pad":"';
    const wsSuffix = '",';
    const wsTrimmed = `${wsPrefix}${'x'.repeat(65_534 - wsPrefix.length - wsSuffix.length)}${wsSuffix}`;
    const leadingWsPath = transcript(leadingWsSid, [
      header(leadingWsSid),
      apiLine(leadingWsSid, cwd, '2026-12-01T10:00:01.000Z'),
      `          ${wsTrimmed}`,
    ]);

    // 8. Valid <=64 KiB JSON array drops without object recovery (using first
    // raw timestamp fallback), while a BOM-prefixed array fails JSON.parse and
    // recovers the last object's timestamp.
    const validArrSid = '50000000-0000-4000-8000-000000000028';
    const validArrPath = transcript(validArrSid, [
      header(validArrSid),
      apiLine(validArrSid, cwd, '2026-12-01T10:00:01.000Z'),
      '  [{"timestamp":"2026-12-01T10:02:00.000Z"},{"timestamp":"2026-12-01T10:05:00.000Z"}]  ',
    ]);
    const bomArrSid = '50000000-0000-4000-8000-000000000029';
    const bomArrPath = transcript(bomArrSid, [
      header(bomArrSid),
      apiLine(bomArrSid, cwd, '2026-12-01T10:00:01.000Z'),
      '\uFEFF[{"timestamp":"2026-12-01T10:02:00.000Z"},{"timestamp":"2026-12-01T10:05:00.000Z"}]',
    ]);

    const records = await expectNativeParity(
      [
        deepPath,
        escForkTelePath,
        hoistPath,
        dupShadowPath,
        line1EscPath,
        rawTabPath,
        leadingWsPath,
        validArrPath,
        bomArrPath,
      ],
      [deepPath, escForkTelePath, hoistPath, dupShadowPath],
    );
    expect(
      records.find((r) => r.sessionId === deepSid)?.models['m-deep']
        ?.totalTokens,
    ).toBe(1500);
    expect(
      records.find((r) => r.sessionId === escForkTeleSid)?.models['m-ef']
        ?.requests,
    ).toBe(1);
    expect(records.find((r) => r.sessionId === line1EscSid)).toBeUndefined();
    expect(records.find((r) => r.sessionId === rawTabSid)?.durationMs).toBe(
      120_000,
    );
    expect(records.find((r) => r.sessionId === leadingWsSid)?.durationMs).toBe(
      300_000,
    );
    expect(records.find((r) => r.sessionId === validArrSid)?.durationMs).toBe(
      120_000,
    );
    expect(records.find((r) => r.sessionId === bomArrSid)?.durationMs).toBe(
      300_000,
    );
  });

  it('rescans sequentially when cross-partition totals exceed 2^53 or a renamed >=16 MiB file matches keepExecIdSessions', async () => {
    const cwd = '/repo/chunk-rescan-guards';
    const pad = JSON.stringify({
      timestamp: '2026-12-01T10:00:01.000Z',
      type: 'user',
      p: 'x'.repeat(700_000),
    });

    // Cross-partition sum > 2^53 where each partition alone is < 2^53.
    const bigSid = '50000000-0000-4000-8000-000000000031';
    const bigApi = (ts: string, total: number) =>
      JSON.stringify({
        uuid: `u-${ts}-${total}`,
        sessionId: bigSid,
        cwd,
        timestamp: ts,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': ts,
            model: 'm-big',
            duration_ms: 10,
            input_token_count: 1,
            output_token_count: 1,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: total,
          },
        },
      });
    const bigPath = transcript(bigSid, [
      JSON.stringify({
        sessionId: bigSid,
        cwd,
        timestamp: '2026-12-01T10:00:00.000Z',
        type: 'user',
      }),
      bigApi('2026-12-01T10:00:01.000Z', 5_000_000_000_000_000),
      bigApi('2026-12-01T10:00:02.000Z', 1),
      ...Array.from({ length: 24 }, () => pad),
      bigApi('2026-12-01T10:00:03.000Z', 5_000_000_000_000_000),
      bigApi('2026-12-01T10:00:04.000Z', 1),
    ]);
    expect(fs.statSync(bigPath).size).toBeGreaterThan(16 * 1024 * 1024);

    const records = await expectNativeParity([bigPath]);
    expect(records).toHaveLength(1);
    expect(records[0]!.models['m-big']?.totalTokens).toBe(
      10_000_000_000_000_000,
    );

    // Renamed >=16 MiB file whose header sessionId matches keepExecutionIdSessions
    // while its filename UUID does not: later partitions must still retain IDs.
    const realSid = '50000000-0000-4000-8000-000000000032';
    const renamedName = '50000000-0000-4000-8000-000000000099';
    const renamedPath = transcript(renamedName, [
      JSON.stringify({
        sessionId: realSid,
        cwd,
        timestamp: '2026-12-01T10:00:00.000Z',
        type: 'user',
      }),
      apiLine(realSid, cwd, '2026-12-01T10:00:01.000Z', 'm-keep', 'exec-part0'),
      ...Array.from({ length: 24 }, () => pad),
      apiLine(realSid, cwd, '2026-12-01T10:00:02.000Z', 'm-keep', 'exec-partN'),
    ]);
    expect(fs.statSync(renamedPath).size).toBeGreaterThan(16 * 1024 * 1024);

    const discovered = await discoverAndSummarizeUsageWithRust({
      projectsDir: path.join(qwenDir, 'projects'),
      omitExecutionIds: true,
      keepExecutionIdSessions: new Set([realSid]),
    });
    const renamedEntry = discovered?.entries.find(
      (entry) => entry.kind === 'scanned' && entry.meta.path === renamedPath,
    );
    const renamedOutcome =
      renamedEntry?.kind === 'scanned' ? renamedEntry.outcome : undefined;
    expect(renamedOutcome?.status).toBe('ok');
    if (renamedOutcome?.status !== 'ok') {
      throw new Error(`expected ok, got ${renamedOutcome?.status}`);
    }
    expect(renamedOutcome.data.executionIdsOmitted).toBeUndefined();
    expect(renamedOutcome.data.requestExecutionIds).toEqual(
      expect.arrayContaining(['exec-part0', 'exec-partN']),
    );
    expect(renamedOutcome.data.successfulRequestExecutionIds).toEqual(
      expect.arrayContaining(['exec-part0', 'exec-partN']),
    );
  });
});
