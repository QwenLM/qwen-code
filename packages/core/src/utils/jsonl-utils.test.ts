/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as nodeConstants from 'node:constants';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { Storage } from '../config/storage.js';
import * as debugLogger from './debugLogger.js';
import {
  _getFileLockCountForTest,
  _recoverObjectsFromLine,
  _resetEnsuredDirsCacheForTest,
  canStartRecoveredSuffix,
  countLines,
  exists,
  parseLineTolerant,
  parseLineTolerantWithIntegrity,
  read,
  readLines,
  readLinesWithIntegrity,
  write,
  writeLine,
  writeLineSync,
} from './jsonl-utils.js';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-utils-test-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

afterEach(() => {
  _resetEnsuredDirsCacheForTest();
  // The cooldown cases fake only Date; a setup failure before their try block
  // must not leak that clock into later cases.
  vi.useRealTimers();
});

const tmpPath = (prefix: string) =>
  path.join(tmpRoot, `${prefix}-${Math.random().toString(36).slice(2)}.jsonl`);

async function withDebugLog(
  sessionId: string,
  fileOutputEnabled: boolean,
  run: (logPath: string) => Promise<void>,
): Promise<void> {
  const previousDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
  process.env['QWEN_DEBUG_LOG_FILE'] = fileOutputEnabled ? '1' : '0';
  Storage.setRuntimeBaseDir(tmpRoot);
  debugLogger.resetDebugLoggingState();
  debugLogger.setDebugLogSession({ getSessionId: () => sessionId });
  try {
    await run(Storage.getDebugLogPath(sessionId));
  } finally {
    debugLogger.setDebugLogSession(null);
    debugLogger.resetDebugLoggingState();
    Storage.setRuntimeBaseDir(null);
    if (previousDebugLogFile === undefined) {
      delete process.env['QWEN_DEBUG_LOG_FILE'];
    } else {
      process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFile;
    }
  }
}

function tailWarnings(logPath: string, filePath?: string): string[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(
      (line) =>
        line.includes('Cannot inspect JSONL tail') &&
        (filePath === undefined || line.includes(filePath)),
    );
}

let debugMarkerSequence = 0;

async function flushDebugSink(
  logPath: string,
  label: string,
  sessionId?: string,
): Promise<void> {
  const marker = `debug sink marker ${label} ${++debugMarkerSequence}`;
  const logger = debugLogger.createDebugLogger('JSONL_TEST');
  if (sessionId === undefined) {
    logger.warn(marker);
  } else {
    debugLogger.runWithDebugLogSession({ getSessionId: () => sessionId }, () =>
      logger.warn(marker),
    );
  }
  await vi.waitFor(() => {
    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.readFileSync(logPath, 'utf8')).toContain(marker);
  });
}

describe('append lock lifetime', () => {
  it('releases locks after writing distinct files', async () => {
    await Promise.all(
      Array.from({ length: 64 }, (_, index) =>
        writeLine(tmpPath('lock-lifetime'), { index }),
      ),
    );
    expect(_getFileLockCountForTest()).toBe(0);
  });

  it('releases locks after serialization and filesystem failures', async () => {
    await expect(writeLine(tmpPath('serialize-failure'), 1n)).rejects.toThrow();
    const parent = tmpPath('not-directory');
    fs.writeFileSync(parent, 'file');
    await expect(
      writeLine(path.join(parent, 'child.jsonl'), {}),
    ).rejects.toThrow();
    expect(_getFileLockCountForTest()).toBe(0);
  });

  it('keeps queued and newly arriving writers serialized', async () => {
    const file = tmpPath('queued-writers');
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const appendFile = fs.promises.appendFile.bind(fs.promises);
    let active = 0;
    let maximumActive = 0;
    const spy = vi
      .spyOn(fs.promises, 'appendFile')
      .mockImplementation(async (...args) => {
        active++;
        maximumActive = Math.max(maximumActive, active);
        try {
          if (String(args[1]).includes('"index":0')) {
            firstStarted();
            await held;
          }
          return await appendFile(...args);
        } finally {
          active--;
        }
      });
    try {
      const first = writeLine(file, { index: 0 });
      await started;
      const second = writeLine(file, { index: 1 });
      const third = writeLine(file, { index: 2 });
      const arriving = first.then(() => writeLine(file, { index: 3 }));
      expect(_getFileLockCountForTest()).toBe(1);
      releaseFirst();
      await Promise.all([first, second, third, arriving]);
      expect(maximumActive).toBe(1);
      expect(await read(file)).toEqual([
        { index: 0 },
        { index: 1 },
        { index: 2 },
        { index: 3 },
      ]);
      expect(_getFileLockCountForTest()).toBe(0);
    } finally {
      releaseFirst();
      spy.mockRestore();
    }
  });

  it('allows a queued write to complete after its predecessor fails', async () => {
    const file = tmpPath('failed-predecessor');
    const failed = writeLine(file, 1n);
    const queued = writeLine(file, { ok: true });
    await expect(failed).rejects.toThrow();
    await queued;
    expect(await read(file)).toEqual([{ ok: true }]);
    expect(_getFileLockCountForTest()).toBe(0);
  });
});

function tmpFile(content: string): string {
  const p = tmpPath('t');
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

async function waitForStreamClosed(
  getStream: () => fs.ReadStream | undefined,
): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!getStream()?.closed && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(getStream()?.closed).toBe(true);
}

/** Spies on fs.createReadStream, passing through and keeping the last stream. */
function spyOnReadStreams() {
  const originalCreateReadStream = fs.createReadStream.bind(fs);
  const captured: { stream?: fs.ReadStream } = {};
  const spy = vi
    .spyOn(fs, 'createReadStream')
    .mockImplementation((...args: Parameters<typeof fs.createReadStream>) => {
      captured.stream = originalCreateReadStream(...args);
      return captured.stream;
    });
  return { spy, captured };
}

async function withCapturedReadStream<T>(
  content: string,
  operation: (file: string) => Promise<T>,
): Promise<T> {
  const file = tmpFile(content);
  const { spy, captured } = spyOnReadStreams();
  try {
    const result = await operation(file);
    expect(captured.stream).toBeDefined();
    await waitForStreamClosed(() => captured.stream);
    return result;
  } finally {
    spy.mockRestore();
  }
}

describe('_recoverObjectsFromLine', () => {
  it('returns single object for a well-formed JSON line', () => {
    expect(_recoverObjectsFromLine<{ a: number }>('{"a":1}')).toEqual([
      { a: 1 },
    ]);
  });

  it('splits two concatenated objects with no separator', () => {
    expect(
      _recoverObjectsFromLine<{ a: number } | { b: number }>('{"a":1}{"b":2}'),
    ).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('does not split on `}{` that appears inside a string value', () => {
    const line = '{"text":"close-then-open: }{ here"}';
    expect(_recoverObjectsFromLine<{ text: string }>(line)).toEqual([
      { text: 'close-then-open: }{ here' },
    ]);
  });

  it('handles escaped quotes inside strings', () => {
    const line = '{"q":"he said \\"hi\\"","n":1}{"q":"x"}';
    expect(_recoverObjectsFromLine<{ q: string; n?: number }>(line)).toEqual([
      { q: 'he said "hi"', n: 1 },
      { q: 'x' },
    ]);
  });

  it('recovers objects around an unbalanced fragment', () => {
    // Middle `{"oops":}` fails JSON.parse, surrounding objects still parse.
    expect(
      _recoverObjectsFromLine<{ a?: number; b?: number }>(
        '{"a":1}{"oops":}{"b":2}',
      ),
    ).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('returns empty array when nothing balanced can be parsed', () => {
    expect(_recoverObjectsFromLine('not json at all')).toEqual([]);
    expect(_recoverObjectsFromLine('{"unterminated":')).toEqual([]);
  });

  it('salvages complete suffix record after torn mid-string prefix (issue report shape)', () => {
    const tornLine =
      '{"backgroundTurn":{"taskId":"Explore_call","sess{"uuid":"c2fdde8f","type":"system","content":"ok"}';
    expect(_recoverObjectsFromLine<{ uuid: string }>(tornLine)).toEqual([
      { uuid: 'c2fdde8f', type: 'system', content: 'ok' },
    ]);
  });

  it('preserves earlier recovered records when salvaging suffix (monotonicity)', () => {
    const gluedTriple = '{"a":1}{"b":"torn...{"c":2}';
    expect(
      _recoverObjectsFromLine<{ a?: number; b?: string; c?: number }>(
        gluedTriple,
      ),
    ).toEqual([{ a: 1 }, { c: 2 }]);

    expect(
      parseLineTolerantWithIntegrity(gluedTriple, '/tmp/test.jsonl'),
    ).toEqual({
      records: [{ a: 1 }, { c: 2 }],
      complete: false,
      salvagedCount: 1,
    });
  });

  it('salvages suffix records with nested objects', () => {
    const lineWithNestedSuffix =
      '{"backgroundTurn":{"taskId":"Explore_call","sess{"uuid":"c2fdde8f","meta":{"nested":true}}';
    expect(_recoverObjectsFromLine(lineWithNestedSuffix)).toEqual([
      { uuid: 'c2fdde8f', meta: { nested: true } },
    ]);
  });

  it('salvages suffix records containing literal braces inside strings', () => {
    const lineWithBracesInString =
      '{"backgroundTurn":{"sess{"uuid":"c2fdde8f","content":"with { inner } brace"}';
    expect(_recoverObjectsFromLine(lineWithBracesInString)).toEqual([
      { uuid: 'c2fdde8f', content: 'with { inner } brace' },
    ]);
  });

  it('salvages suffix record when torn string ends in comma or colon', () => {
    const lineComma =
      '{"backgroundTurn":{"content":"prefix ending with comma,{"uuid":"c2fdde8f"}';
    expect(_recoverObjectsFromLine(lineComma)).toEqual([{ uuid: 'c2fdde8f' }]);

    const lineColon =
      '{"backgroundTurn":{"content":"prefix ending with colon:{"uuid":"c2fdde8f"}';
    expect(_recoverObjectsFromLine(lineColon)).toEqual([{ uuid: 'c2fdde8f' }]);
  });

  it('rejects candidate suffix following punctuation outside string', () => {
    const line = '{"a":1,{"b":2}';
    expect(_recoverObjectsFromLine(line)).toEqual([]);
  });

  it('bounds suffix recovery attempts on brace-dense torn lines', () => {
    // 16,000 unclosed braces inside a torn string (~100-200 KB)
    const braceDenseLine = '{"torn":"' + '{'.repeat(16000);
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      parseSpy.mockClear();
      const result = _recoverObjectsFromLine(braceDenseLine);
      expect(result).toEqual([]);
      // Must not re-parse for every brace in the line (at most bounded attempts)
      expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(64);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('salvages complete suffix record containing 16 or more nested object opens', () => {
    // A torn prefix glued to a record with 20 nested object opens
    const items = Array.from({ length: 20 }, (_, i) => ({ i }));
    const suffixRecord = { uuid: 'c2fdde8f', type: 'turn', items };
    const line = '{"backgroundTurn":{"sess' + JSON.stringify(suffixRecord);
    expect(_recoverObjectsFromLine(line)).toEqual([suffixRecord]);
  });

  it('salvages complete suffix record containing 64 or more nested object opens', () => {
    // 70 nested items inside suffix record; outer start brace must not be evicted
    const items = Array.from({ length: 70 }, (_, i) => ({ i }));
    const suffixRecord = { uuid: 'c2fdde8f', type: 'turn', items };
    const line = '{"backgroundTurn":{"sess' + JSON.stringify(suffixRecord);
    expect(_recoverObjectsFromLine(line)).toEqual([suffixRecord]);
  });

  it('salvages complete suffix record when torn prefix contains more than 64 braces', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ i }));
    const suffixRecord = { uuid: 'c2fdde8f', type: 'turn', items };
    const line = '{"torn":"' + '{'.repeat(100) + JSON.stringify(suffixRecord);
    expect(_recoverObjectsFromLine(line)).toEqual([suffixRecord]);
  });

  it('salvages complete suffix record when torn prefix has 70+ non-consecutive brace candidates', () => {
    const suffixRecord = { uuid: 'a2', parentUuid: 'a1', type: 'assistant' };
    const lineA = '{"torn":"' + '{a'.repeat(70) + JSON.stringify(suffixRecord);
    expect(_recoverObjectsFromLine(lineA)).toEqual([suffixRecord]);

    const lineQuoted =
      '{"torn":"' + '{"a'.repeat(70) + JSON.stringify(suffixRecord);
    expect(_recoverObjectsFromLine(lineQuoted)).toEqual([suffixRecord]);
  });

  it('salvages suffix record when prefix ends in backslash before candidate brace', () => {
    const line =
      '{"type":"user","content":"path C:\\\\{"type":"custom_title","customTitle":"B"}';
    expect(_recoverObjectsFromLine(line)).toEqual([
      { type: 'custom_title', customTitle: 'B' },
    ]);
  });

  it('canStartRecoveredSuffix accepts brace after backslash in string', () => {
    const line =
      '{"type":"user","content":"path C:\\\\{"type":"custom_title","customTitle":"B"}';
    expect(canStartRecoveredSuffix(line, 35)).toBe(true);
  });

  it('rejects fieldless empty object {} from torn string content', () => {
    expect(
      _recoverObjectsFromLine('{"type":"assistant","content":"let x = {}'),
    ).toEqual([]);
  });

  it('preserves complete: false when recovering suffix after torn prefix in parseLineTolerantWithIntegrity', () => {
    const tornLine =
      '{"backgroundTurn":{"taskId":"Explore_call","sess{"uuid":"c2fdde8f"}';
    expect(parseLineTolerantWithIntegrity(tornLine, '/tmp/test.jsonl')).toEqual(
      {
        records: [{ uuid: 'c2fdde8f' }],
        complete: false,
        salvagedCount: 1,
      },
    );
  });

  it('leaves complete: true for balanced concatenated objects', () => {
    expect(
      parseLineTolerantWithIntegrity('{"a":1}{"b":2}', '/tmp/test.jsonl'),
    ).toEqual({
      records: [{ a: 1 }, { b: 2 }],
      complete: true,
    });
  });

  it('reports onRecordLocation in order for glued and mixed forward+salvaged lines', () => {
    const gluedRanges: Array<[number, number]> = [];
    const gluedResult = parseLineTolerantWithIntegrity(
      '{"a":1}{"b":2}',
      '/tmp/test.jsonl',
      (start, end) => gluedRanges.push([start, end]),
    );
    expect(gluedResult.records).toEqual([{ a: 1 }, { b: 2 }]);
    expect(gluedRanges).toEqual([
      [0, 7],
      [7, 14],
    ]);

    const mixedLine = '{"a":1}{"torn":"x{"b":2}';
    const mixedRanges: Array<[number, number]> = [];
    const mixedResult = parseLineTolerantWithIntegrity(
      mixedLine,
      '/tmp/test.jsonl',
      (start, end) => mixedRanges.push([start, end]),
    );
    expect(mixedResult.records).toEqual([{ a: 1 }, { b: 2 }]);
    expect(mixedRanges).toEqual([
      [0, 7],
      [mixedLine.indexOf('{"b":2}'), mixedLine.length],
    ]);
  });

  it('recovers suffix record with 600 nested items and 40+40 prefix/record candidates', () => {
    const items600 = Array.from({ length: 600 }, (_, i) => ({ i }));
    const suffix600 = { uuid: 'u600', type: 'turn', items: items600 };
    expect(
      _recoverObjectsFromLine('{"torn":"' + JSON.stringify(suffix600)),
    ).toEqual([suffix600]);

    const items40 = Array.from({ length: 40 }, (_, i) => ({ i }));
    const suffix40 = { uuid: 'u40', type: 'turn', items: items40 };
    expect(
      _recoverObjectsFromLine(
        '{"torn":"' + '{"p":1'.repeat(40) + JSON.stringify(suffix40),
      ),
    ).toEqual([suffix40]);
  });

  it('rejects salvaged quoted-payload duplicate record when read() checks continuity', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-quoted-'));
    try {
      const filePath = path.join(dir, 'transcript.jsonl');
      const u0 = JSON.stringify({ uuid: 'u0', parentUuid: null, type: 'user' });
      const u1 = JSON.stringify({
        uuid: 'u1',
        parentUuid: 'u0',
        type: 'assistant',
      });
      // Torn line whose string content quotes u1 (with parentUuid u0) cut at its closing brace
      const tornQuoted =
        '{"uuid":"u2","parentUuid":"u1","type":"assistant","message":{"parts":[{"text":"quoted {\\"uuid\\":\\"u1\\",\\"parentUuid\\":\\"u0\\",\\"type\\":\\"assistant\\"}';
      fs.writeFileSync(filePath, `${u0}\n${u1}\n${tornQuoted}\n`, 'utf8');
      const records = await read<{ uuid: string }>(filePath);
      expect(records.map((r) => r.uuid)).toEqual(['u0', 'u1']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not falsely extract nested objects inside complete records', () => {
    const nested = '{"outer":{"inner":"value"}}';
    expect(_recoverObjectsFromLine(nested)).toEqual([
      { outer: { inner: 'value' } },
    ]);
  });

  it('returns empty records when suffix is also unrecoverable', () => {
    const bothTorn = '{"torn_prefix":"unclosed{"also_torn":';
    expect(parseLineTolerantWithIntegrity(bothTorn, '/tmp/test.jsonl')).toEqual(
      {
        records: [],
        complete: false,
      },
    );
  });
});

describe('parseLineTolerant', () => {
  const parse = (line: string) => parseLineTolerant(line, '/tmp/x.jsonl');

  it('returns the parsed object for a well-formed line', () => {
    expect(parse('{"a":1}')).toEqual([{ a: 1 }]);
  });

  it('recovers both records from a `}{`-glued line', () => {
    expect(parse('{"uuid":"a"}{"uuid":"b"}')).toEqual([
      { uuid: 'a' },
      { uuid: 'b' },
    ]);
  });

  it('returns [] when nothing balanced can be recovered', () => {
    expect(parse('not-json')).toEqual([]);
  });

  it('filters non-object JSON values (e.g. bare `null`) instead of forwarding them', () => {
    // Unfiltered, `record.type` callers crash on the scalar and outer catches
    // zero out whole counts.
    expect(parse('null')).toEqual([]);
    expect(parse('42')).toEqual([]);
    expect(parse('"a string"')).toEqual([]);
  });

  it('filters bare JSON arrays (typeof [] === "object" trap)', () => {
    // Docstring promises only objects; arrays pass `typeof === 'object'` and
    // would force callers to add `Array.isArray` guards before `record.type`.
    expect(parse('[1,2,3]')).toEqual([]);
    expect(parse('[]')).toEqual([]);
  });
});

describe('read() / readLines() with malformed lines', () => {
  const readIntegrity = (content: string, count: number) =>
    readLinesWithIntegrity<{ i: number }>(tmpFile(content), count);

  it('reads a clean file unchanged', async () => {
    const file = tmpFile('{"a":1}\n{"a":2}\n{"a":3}\n');
    expect(await read<{ a: number }>(file)).toEqual([
      { a: 1 },
      { a: 2 },
      { a: 3 },
    ]);
  });

  it('recovers concatenated records without losing later lines', async () => {
    // The #3606 corruption shape: two records glued onto one physical line,
    // with valid records before and after.
    const file = tmpFile(
      '{"uuid":"a","i":1}\n{"uuid":"b","i":2}{"uuid":"c","i":3}\n{"uuid":"d","i":4}\n',
    );
    const out = await read<{ uuid: string; i: number }>(file);
    expect(out.map((r) => r.uuid)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('skips a fully-garbage line and keeps reading', async () => {
    const file = tmpFile('{"a":1}\nnot-json-at-all\n{"a":3}\n');
    expect(await read<{ a: number }>(file)).toEqual([{ a: 1 }, { a: 3 }]);
  });

  it('returns [] for a missing file', async () => {
    expect(await read(path.join(tmpRoot, 'does-not-exist.jsonl'))).toEqual([]);
  });

  it('can rethrow non-ENOENT read errors for user-visible callers', async () => {
    const file = tmpFile('{"a":1}\n');
    const error = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    const spy = vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      throw error;
    });

    try {
      await expect(read(file, { throwOnNonEnoentError: true })).rejects.toThrow(
        'permission denied',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('still returns [] for missing files when rethrowing read errors', async () => {
    await expect(
      read(path.join(tmpRoot, 'does-not-exist.jsonl'), {
        throwOnNonEnoentError: true,
      }),
    ).resolves.toEqual([]);
  });

  it('readLines respects the limit when objects come from recovery', async () => {
    // Two clean lines, then a glued pair. Asking for 3 should yield 3.
    const file = tmpFile('{"i":1}\n{"i":2}\n{"i":3}{"i":4}\n{"i":5}\n');
    expect((await readLines<{ i: number }>(file, 3)).map((r) => r.i)).toEqual([
      1, 2, 3,
    ]);
  });

  it('readLines recovers when the malformed line is within the first N', async () => {
    const file = tmpFile('{"i":1}{"i":2}\n{"i":3}\n');
    expect((await readLines<{ i: number }>(file, 5)).map((r) => r.i)).toEqual([
      1, 2, 3,
    ]);
  });

  it('reports complete recovery for glued object records', async () => {
    await expect(
      readIntegrity('{"i":1}{"i":2}\n{"i":3}\n', 5),
    ).resolves.toEqual({
      records: [{ i: 1 }, { i: 2 }, { i: 3 }],
      complete: true,
    });
  });

  it.each([
    ['a truncated record', '{"i":1}{"i":\n{"i":3}\n'],
    ['trailing garbage', '{"i":1}garbage\n{"i":3}\n'],
    ['an invalid middle fragment', '{"i":1}{"invalid":}{"i":2}\n{"i":3}\n'],
    ['a non-object value', '{"i":1}\nnull\n{"i":3}\n'],
  ])('reports incomplete recovery for %s', async (_name, content) => {
    await expect(readIntegrity(content, 5)).resolves.toMatchObject({
      complete: false,
    });
  });

  it('measures completeness against a line budget, not a record budget', async () => {
    // Line 1 alone satisfies a 2-record budget; the corrupt line 2 must still
    // be scanned because the budget counts physical lines.
    await expect(
      readIntegrity('{"i":1}{"i":2}\n{"i":\n', 2),
    ).resolves.toMatchObject({ complete: false });
  });

  it('returns every record recovered from the scanned lines', async () => {
    await expect(
      readIntegrity('{"i":1}{"i":2}\n{"i":3}\n', 1),
    ).resolves.toEqual({ records: [{ i: 1 }, { i: 2 }], complete: true });
  });

  it('does not count blank lines toward the integrity-aware line budget', async () => {
    await expect(
      readIntegrity('\n \n{"i":1}{"i":2}\n\t\n{"i":\n{"i":3}\n', 2),
    ).resolves.toEqual({ records: [{ i: 1 }, { i: 2 }], complete: false });
  });

  it('keeps the plain reader on a record budget after zero-record lines', async () => {
    const file = tmpFile('{"i":\nnull\n{"i":1}\n{"i":2}\n');

    await expect(readLines<{ i: number }>(file, 2)).resolves.toEqual([
      { i: 1 },
      { i: 2 },
    ]);
  });

  it('skips blank lines', async () => {
    const file = tmpFile('{"a":1}\n\n{"a":2}\n');
    expect(await read<{ a: number }>(file)).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it('drops scalar / array lines so callers do not see non-object records', async () => {
    // Beyond #3681 Item 1, read()/readLines() skip well-formed non-object
    // JSON; pre-#3692 `null` / `42` / `"s"` / `[1,2]` surfaced as elements.
    const file = tmpFile('{"a":1}\nnull\n42\n"a string"\n[1,2,3]\n{"a":2}\n');
    expect(await read<{ a: number }>(file)).toEqual([{ a: 1 }, { a: 2 }]);
    expect(await readLines<{ a: number }>(file, 10)).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
  });
});

describe('reader resource cleanup', () => {
  it.each([
    ['record', readLines],
    ['non-empty line', readLinesWithIntegrity],
  ])(
    'stops after its %s budget without consuming the next large line',
    async (_budget, reader) => {
      const header = '{"i":1}\n';
      const nextLine = JSON.stringify({ text: 'x'.repeat(8 * 1024 * 1024) });
      const file = tmpFile(`${header}${nextLine}\n`);
      const { spy, captured } = spyOnReadStreams();
      try {
        expect(await reader(file, 1)).toEqual(
          reader === readLines
            ? [{ i: 1 }]
            : { records: [{ i: 1 }], complete: true },
        );
        expect(captured.stream).toBeDefined();
        expect(captured.stream!.closed).toBe(true);
        expect(captured.stream!.bytesRead).toBeLessThanOrEqual(
          2 * captured.stream!.readableHighWaterMark,
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([
    ['record', readLines],
    ['non-empty line', readLinesWithIntegrity],
  ])(
    'settles its %s budget before the next line is terminated',
    async (_budget, reader) => {
      const stream = new PassThrough();
      const spy = vi
        .spyOn(fs, 'createReadStream')
        .mockReturnValueOnce(stream as unknown as fs.ReadStream);
      let settled = false;
      const pending = reader('controlled.jsonl', 1).then((result) => {
        settled = true;
        return result;
      });
      stream.write('{"i":1}\n{"i":');
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(true);
        expect(stream.destroyed).toBe(true);
        expect(await pending).toEqual(
          reader === readLines
            ? [{ i: 1 }]
            : { records: [{ i: 1 }], complete: true },
        );
      } finally {
        stream.end('2}\n');
        await pending;
        spy.mockRestore();
      }
    },
  );

  it('propagates the caller abort reason from readLines', async () => {
    const file = tmpFile(
      Array.from({ length: 1_000 }, (_, index) => `{"i":${index}}`).join('\n'),
    );
    const controller = new AbortController();
    const reason = new Error('jsonl scan cancelled');
    const { spy } = spyOnReadStreams();
    try {
      const readPromise = readLines<{ i: number }>(file, 1_000, {
        signal: controller.signal,
      });
      expect(spy).toHaveBeenCalledWith(file, { signal: controller.signal });

      controller.abort(reason);

      await expect(readPromise).rejects.toBe(reason);
    } finally {
      spy.mockRestore();
    }
  });

  it('observes cancellation while readLines is closing its stream', async () => {
    const file = tmpFile('{"i":1}\n{"i":2}\n');
    const controller = new AbortController();
    const reason = new Error('cancelled during stream cleanup');
    const { spy, captured } = spyOnReadStreams();
    try {
      const readPromise = readLines<{ i: number }>(file, 1, {
        signal: controller.signal,
      });
      expect(captured.stream).toBeDefined();
      captured.stream!.once('close', () => controller.abort(reason));

      await expect(readPromise).rejects.toBe(reason);
    } finally {
      spy.mockRestore();
    }
  });

  it('closes the file stream after readLines stops at the requested limit', async () => {
    const result = await withCapturedReadStream(
      '{"i":1}\n{"i":2}\n{"i":3}\n',
      (file) => readLines<{ i: number }>(file, 1),
    );

    expect(result).toEqual([{ i: 1 }]);
  });

  it('closes the file stream after an integrity-aware read', async () => {
    const result = await withCapturedReadStream(
      '{"i":1}{"i":2}\n{"i":3}\n',
      (file) => readLinesWithIntegrity<{ i: number }>(file, 1),
    );

    expect(result).toEqual({ records: [{ i: 1 }, { i: 2 }], complete: true });
  });

  it('closes the file stream after read consumes all lines', async () => {
    const result = await withCapturedReadStream('{"i":1}\n{"i":2}\n', (file) =>
      read<{ i: number }>(file),
    );

    expect(result).toEqual([{ i: 1 }, { i: 2 }]);
  });

  it('closes the file stream after countLines consumes all lines', async () => {
    const result = await withCapturedReadStream(
      '{"i":1}\n\n{"i":2}\n',
      countLines,
    );

    expect(result).toBe(2);
  });
});

// PR #4333: real-fs roundtrip smoke tests for the three write paths. Callers
// (chatRecordingService, sessionService) mock these entirely, so flush:true or
// atomicWriteFileSync wiring regressions would otherwise go undetected.
describe('writeLine / writeLineSync / write', () => {
  describe.each([
    { name: 'writeLine', append: writeLine },
    { name: 'writeLineSync', append: writeLineSync },
  ])('$name', ({ name, append }) => {
    const tailProbeFlags =
      nodeConstants.O_RDONLY | (nodeConstants.O_NONBLOCK ?? 0);
    const denyTailProbe = (error: Error) => {
      if (name === 'writeLine') {
        const open = fs.promises.open.bind(fs.promises);
        return vi
          .spyOn(fs.promises, 'open')
          .mockImplementation(async (...args) => {
            if (args[1] === tailProbeFlags) throw error;
            return open(...args);
          });
      }
      const openSync = fs.openSync.bind(fs);
      return vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
        if (args[1] === tailProbeFlags) throw error;
        return openSync(...args);
      });
    };
    const trackDebugAppends = (
      logPath: string,
      beforeDebugAppend?: () => void,
    ) => {
      const appendFile = fs.promises.appendFile.bind(fs.promises);
      const attempts: Array<Promise<boolean>> = [];
      const spy = vi.spyOn(fs.promises, 'appendFile').mockImplementation(((
        ...args: Parameters<typeof fs.promises.appendFile>
      ) => {
        if (args[0] !== logPath) {
          return appendFile(...args);
        }
        beforeDebugAppend?.();
        const attempt = appendFile(...args);
        attempts.push(
          attempt.then(
            () => true,
            () => false,
          ),
        );
        return attempt;
      }) as typeof fs.promises.appendFile);
      return { spy, attempts };
    };
    const settleDelivery = async (attempt: Promise<boolean>) => {
      const delivered = await attempt;
      // The logger reports completion through another promise link; yield once
      // so its callback updates the dedupe state before the next append.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return delivered;
    };

    it.each([
      {
        condition: 'file output is disabled',
        fileOutputEnabled: false,
        suppressSession: false,
      },
      {
        condition: 'session logging is suppressed',
        fileOutputEnabled: true,
        suppressSession: true,
      },
    ])(
      'does not resolve a debug session when $condition',
      async ({ fileOutputEnabled, suppressSession }) => {
        const sessionId = `jsonl-tail-log-lazy-${name}-${fileOutputEnabled}`;
        await withDebugLog(sessionId, fileOutputEnabled, async () => {
          const file = tmpFile('{"existing":');
          const sessionLookup = vi
            .spyOn(debugLogger, 'getActiveDebugSessionLogPath')
            .mockImplementation(() => {
              throw new Error('unexpected debug session lookup');
            });
          const spy = denyTailProbe(
            Object.assign(new Error('read denied'), { code: 'EACCES' }),
          );

          try {
            const appendRecord = () => append(file, { next: true });
            if (suppressSession) {
              await debugLogger.runWithoutDebugLogSession(appendRecord);
            } else {
              await appendRecord();
            }

            expect(sessionLookup).not.toHaveBeenCalled();
            expect(
              spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
            ).toHaveLength(1);
            expect(fs.readFileSync(file, 'utf8')).toBe(
              '{"existing":\n{"next":true}\n',
            );
          } finally {
            spy.mockRestore();
            sessionLookup.mockRestore();
          }
        });
      },
    );

    it('keeps at-most-once warnings for legacy logger mocks', async () => {
      const file = tmpFile('{"existing":');
      const logPath = tmpPath('legacy-logger-log');
      const warn = vi.fn();
      const probeSpy = denyTailProbe(
        Object.assign(new Error('read denied'), { code: 'EACCES' }),
      );
      vi.doMock('./debugLogger.js', () => ({
        createDebugLogger: () => ({
          isEnabled: () => true,
          warn,
        }),
        getActiveDebugSessionLogPath: () => logPath,
        isDebugLogFileEnabled: () => true,
      }));
      vi.resetModules();

      try {
        const isolated = await import('./jsonl-utils.js');
        for (let index = 0; index < 2; index++) {
          if (name === 'writeLine') {
            await isolated.writeLine(file, { index });
          } else {
            isolated.writeLineSync(file, { index });
          }
        }
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0]?.[0]).toContain('Cannot inspect JSONL tail');
        expect(fs.readFileSync(file, 'utf8')).toBe(
          '{"existing":\n{"index":0}\n\n{"index":1}\n',
        );
      } finally {
        probeSpy.mockRestore();
        vi.doUnmock('./debugLogger.js');
        vi.resetModules();
      }
    });

    it('deduplicates warnings while the first delivery is pending', async () => {
      await withDebugLog(
        `jsonl-tail-pending-${name}`,
        true,
        async (logPath) => {
          const file = tmpFile('{"existing":');
          const probeSpy = denyTailProbe(
            Object.assign(new Error('read denied'), { code: 'EACCES' }),
          );
          const appendFile = fs.promises.appendFile.bind(fs.promises);
          let resolvePending = () => {};
          const pending = new Promise<void>((resolve) => {
            resolvePending = resolve;
          });
          let holdWarning = true;
          const appendSpy = vi
            .spyOn(fs.promises, 'appendFile')
            .mockImplementation(async (...args) => {
              if (args[0] === logPath && holdWarning) {
                holdWarning = false;
                await pending;
              }
              return appendFile(...args);
            });

          try {
            if (name === 'writeLine') {
              await append(file, { index: 0 });
              await vi.waitFor(() => {
                expect(holdWarning).toBe(false);
              });
              await append(file, { index: 1 });
            } else {
              append(file, { index: 0 });
              append(file, { index: 1 });
              await vi.waitFor(() => {
                expect(holdWarning).toBe(false);
              });
            }
            expect(tailWarnings(logPath, file)).toHaveLength(0);

            resolvePending();
            await vi.waitFor(() => {
              expect(tailWarnings(logPath, file)).toHaveLength(1);
            });
            await flushDebugSink(logPath, `pending-${name}`);
            expect(tailWarnings(logPath, file)).toHaveLength(1);
          } finally {
            resolvePending();
            appendSpy.mockRestore();
            probeSpy.mockRestore();
          }
        },
      );
    });

    it('warns once at a healthy debug sink after the initial sink fails', async () => {
      const sessionId = `jsonl-tail-log-sink-${name}`;
      await withDebugLog(sessionId, true, async () => {
        const file = tmpFile('{"partial":');
        const spy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );

        try {
          const blockedRuntime = tmpPath('blocked-runtime');
          fs.writeFileSync(blockedRuntime, 'not a directory');
          Storage.setRuntimeBaseDir(blockedRuntime);
          const blockedLog = Storage.getDebugLogPath(sessionId);

          await append(file, { stage: 'blocked' });
          await vi.waitFor(() => {
            expect(debugLogger.isDebugLoggingDegraded()).toBe(true);
          });
          expect(tailWarnings(blockedLog, file)).toHaveLength(0);

          const healthyRuntime = path.join(tmpRoot, `healthy-runtime-${name}`);
          Storage.setRuntimeBaseDir(healthyRuntime);
          const healthyLog = Storage.getDebugLogPath(sessionId);
          await append(file, { stage: 'healthy' });
          await vi.waitFor(() => {
            expect(tailWarnings(healthyLog, file)).toHaveLength(1);
          });

          await append(file, { stage: 'deduplicated' });
          const marker = 'healthy debug sink settled';
          debugLogger.createDebugLogger('JSONL_TEST').warn(marker);
          await vi.waitFor(() => {
            expect(fs.existsSync(healthyLog)).toBe(true);
            expect(fs.readFileSync(healthyLog, 'utf8')).toContain(marker);
          });
          expect(tailWarnings(healthyLog, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"stage":"blocked"}\n\n' +
              '{"stage":"healthy"}\n\n{"stage":"deduplicated"}\n',
          );
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('warns once after the blocked sink recovers at the same path', async () => {
      const sessionId = `jsonl-tail-log-same-sink-${name}`;
      await withDebugLog(sessionId, true, async () => {
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const runtime = tmpPath('same-sink-runtime');
        fs.writeFileSync(runtime, 'not a directory');
        Storage.setRuntimeBaseDir(runtime);
        const logPath = Storage.getDebugLogPath(sessionId);
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          await append(file, { stage: 'blocked' });
          await vi.waitFor(() => {
            expect(debugLogger.isDebugLoggingDegraded()).toBe(true);
            expect(attempts).toHaveLength(1);
          });
          await settleDelivery(attempts[0]);
          expect(tailWarnings(logPath, file)).toHaveLength(0);

          fs.unlinkSync(runtime);
          fs.mkdirSync(runtime);
          expect(Storage.getDebugLogPath(sessionId)).toBe(logPath);

          await append(file, { stage: 'recovered' });
          await vi.waitFor(() => {
            expect(attempts).toHaveLength(2);
          });
          await settleDelivery(attempts[1]);
          expect(tailWarnings(logPath, file)).toHaveLength(1);

          const marker = `${name}: positive sink health control`;
          debugLogger.createDebugLogger('JSONL_TEST').warn(marker);
          await vi.waitFor(() => {
            expect(fs.readFileSync(logPath, 'utf8')).toContain(marker);
          });
          await settleDelivery(attempts[2]);

          await append(file, { stage: 'deduplicated' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(attempts).toHaveLength(3);
          expect(tailWarnings(logPath, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"stage":"blocked"}\n\n' +
              '{"stage":"recovered"}\n\n{"stage":"deduplicated"}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    it('reports delivery when the debug directory recovers before the append', async () => {
      const sessionId = `jsonl-tail-log-dir-recovery-${name}`;
      await withDebugLog(sessionId, true, async () => {
        const file = tmpFile('{"partial":');
        const runtime = tmpPath('dir-recovery-runtime');
        fs.writeFileSync(runtime, 'not a directory');
        Storage.setRuntimeBaseDir(runtime);
        const logPath = Storage.getDebugLogPath(sessionId);
        let recovered = false;
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath, () => {
          if (recovered) return;
          recovered = true;
          fs.unlinkSync(runtime);
          fs.mkdirSync(path.dirname(logPath), { recursive: true });
        });
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );

        try {
          await append(file, { stage: 'blocked' });
          await vi.waitFor(() => {
            expect(debugLogger.isDebugLoggingDegraded()).toBe(true);
            expect(attempts).toHaveLength(1);
          });
          expect(await settleDelivery(attempts[0])).toBe(true);
          expect(tailWarnings(logPath, file)).toHaveLength(1);

          await append(file, { stage: 'deduplicated' });
          await flushDebugSink(logPath, `dir-recovery-${name}`);
          expect(attempts).toHaveLength(2);
          expect(tailWarnings(logPath, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"stage":"blocked"}\n\n' +
              '{"stage":"deduplicated"}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    it('bounds tail diagnostics at three attempts for a broken sink', async () => {
      const sessionId = `jsonl-tail-log-attempt-bound-${name}`;
      await withDebugLog(sessionId, true, async () => {
        const logPath = Storage.getDebugLogPath(sessionId);
        fs.mkdirSync(logPath, { recursive: true });
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          for (let index = 0; index < 3; index++) {
            await append(file, { index });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(index + 1);
            });
            await settleDelivery(attempts[index]);
          }
          expect(await Promise.all(attempts)).toEqual([false, false, false]);
          expect(debugLogger.isDebugLoggingDegraded()).toBe(true);

          for (let index = 3; index < 6; index++) {
            await append(file, { index });
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(attempts).toHaveLength(3);
          }

          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"index":0}\n\n{"index":1}\n\n{"index":2}\n\n' +
              '{"index":3}\n\n{"index":4}\n\n{"index":5}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    it.each(['EACCES', 'EPERM'])(
      'restores the record boundary after an %s tail-read denial',
      async (code) => {
        const file = tmpFile('{"existing":true}');
        const error = Object.assign(new Error('read denied'), { code });
        const spy = denyTailProbe(error);

        try {
          await append(file, { next: true });
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"existing":true}\n{"next":true}\n',
          );
        } finally {
          spy.mockRestore();
        }
      },
    );

    it('restores the record boundary when the read probe is temporarily unavailable', async () => {
      const file = tmpFile('{"existing":true}');
      const error = Object.assign(new Error('temporarily unavailable'), {
        code: 'EAGAIN',
      });
      const spy = denyTailProbe(error);

      try {
        await append(file, { next: true });
        expect(
          spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
        ).toHaveLength(1);
        expect(fs.readFileSync(file, 'utf8')).toBe(
          '{"existing":true}\n{"next":true}\n',
        );
      } finally {
        spy.mockRestore();
      }
    });

    it.each([
      { platform: 'win32', shouldAppend: true },
      { platform: 'linux', shouldAppend: false },
    ] as const)(
      '$platform EBUSY tail-probe handling',
      async ({ platform, shouldAppend }) => {
        const original = '{"existing":true}';
        const file = tmpFile(original);
        const error = Object.assign(new Error('sharing violation'), {
          code: 'EBUSY',
        });
        const platformSpy = vi
          .spyOn(process, 'platform', 'get')
          .mockReturnValue(platform);
        const spy = denyTailProbe(error);

        try {
          const result = Promise.resolve().then(() =>
            append(file, { next: true }),
          );
          if (shouldAppend) {
            await result;
            expect(fs.readFileSync(file, 'utf8')).toBe(
              '{"existing":true}\n{"next":true}\n',
            );
          } else {
            await expect(result).rejects.toBe(error);
            expect(fs.readFileSync(file, 'utf8')).toBe(original);
          }
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(1);
        } finally {
          spy.mockRestore();
          platformSpy.mockRestore();
        }
      },
    );

    it('restores the record boundary under the Node permission model', async () => {
      const file = tmpFile('{"existing":true}');
      const error = Object.assign(new Error('read denied'), {
        code: 'ERR_ACCESS_DENIED',
        permission: 'FileSystemRead',
      });
      const spy = denyTailProbe(error);

      try {
        await append(file, { next: true });
        expect(
          spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
        ).toHaveLength(1);
        expect(fs.readFileSync(file, 'utf8')).toBe(
          '{"existing":true}\n{"next":true}\n',
        );
      } finally {
        spy.mockRestore();
      }
    });

    it('rethrows other probe failures without changing the file', async () => {
      const original = '{"existing":true}';
      const file = tmpFile(original);
      const error = Object.assign(new Error('read failed'), { code: 'EIO' });
      const spy = denyTailProbe(error);

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(error);
        expect(
          spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
        ).toHaveLength(1);
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
      } finally {
        spy.mockRestore();
      }
    });

    it('rethrows a non-read permission denial without changing the file', async () => {
      const original = '{"existing":true}';
      const file = tmpFile(original);
      const error = Object.assign(new Error('write denied'), {
        code: 'ERR_ACCESS_DENIED',
        permission: 'FileSystemWrite',
      });
      const spy = denyTailProbe(error);

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(error);
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
      } finally {
        spy.mockRestore();
      }
    });

    it.each([
      { name: 'empty', original: '', expected: '\n{"next":true}\n' },
      {
        name: 'newline-terminated',
        original: '{"existing":true}\n',
        expected: '{"existing":true}\n\n{"next":true}\n',
      },
    ])(
      'uses a conservative separator for an unreadable $name file',
      async ({ original, expected }) => {
        const file = tmpFile(original);
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const spy = denyTailProbe(error);

        try {
          await append(file, { next: true });
          expect(fs.readFileSync(file, 'utf8')).toBe(expected);
        } finally {
          spy.mockRestore();
        }
      },
    );

    it('warns once for each denied path and keeps new files silent', async () => {
      const sessionId = `jsonl-tail-probe-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        const files = [tmpFile('{"first":'), tmpFile('{"second":')];
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const newFile = tmpPath('new-file');
        await append(newFile, { first: true });
        expect(fs.readFileSync(newFile, 'utf8')).toBe('{"first":true}\n');
        const spy = denyTailProbe(error);

        try {
          for (const [index, file] of files.entries()) {
            await append(file, { next: index });
            await vi.waitFor(() => {
              expect(tailWarnings(logPath, file)).toHaveLength(1);
            });
          }
          for (const [index, file] of files.entries()) {
            await append(file, { repeated: index });
          }
          await flushDebugSink(logPath, `denied-path-${name}`);

          expect(tailWarnings(logPath)).toHaveLength(2);
          expect(tailWarnings(logPath, files[0])).toHaveLength(1);
          expect(tailWarnings(logPath, files[1])).toHaveLength(1);
          expect(tailWarnings(logPath, newFile)).toHaveLength(0);
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(4);
          expect(fs.readFileSync(files[0], 'utf8')).toBe(
            '{"first":\n{"next":0}\n\n{"repeated":0}\n',
          );
          expect(fs.readFileSync(files[1], 'utf8')).toBe(
            '{"second":\n{"next":1}\n\n{"repeated":1}\n',
          );
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('warns once per debug session for the same denied path', async () => {
      const sessionA = `jsonl-tail-log-session-a-${name}`;
      const sessionB = `jsonl-tail-log-session-b-${name}`;
      await withDebugLog(sessionA, true, async (logPathA) => {
        const logPathB = Storage.getDebugLogPath(sessionB);
        const file = tmpFile('{"partial":');
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const spy = denyTailProbe(error);
        const appendFor = (sessionId: string, record: unknown) =>
          debugLogger.runWithDebugLogSession(
            { getSessionId: () => sessionId },
            () => append(file, record),
          );

        try {
          await appendFor(sessionA, { write: 'a1' });
          await vi.waitFor(() => {
            expect(tailWarnings(logPathA, file)).toHaveLength(1);
          });
          await appendFor(sessionA, { write: 'a2' });
          await flushDebugSink(logPathA, `session-a-${name}`, sessionA);
          expect(tailWarnings(logPathA, file)).toHaveLength(1);
          expect(tailWarnings(logPathB, file)).toHaveLength(0);

          await appendFor(sessionB, { write: 'b1' });
          await vi.waitFor(() => {
            expect(tailWarnings(logPathB, file)).toHaveLength(1);
          });
          await appendFor(sessionB, { write: 'b2' });
          await flushDebugSink(logPathB, `session-b-${name}`, sessionB);

          expect(tailWarnings(logPathA, file)).toHaveLength(1);
          expect(tailWarnings(logPathB, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"write":"a1"}\n\n{"write":"a2"}\n\n' +
              '{"write":"b1"}\n\n{"write":"b2"}\n',
          );
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('defers dedup until session and file logging are both enabled', async () => {
      const sessionId = `jsonl-tail-log-activation-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        const withoutSession = tmpFile('{"session":');
        const withoutFileOutput = tmpFile('{"output":');
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const spy = denyTailProbe(error);

        try {
          debugLogger.setDebugLogSession(null);
          await append(withoutSession, { inactive: true });
          debugLogger.setDebugLogSession({ getSessionId: () => sessionId });
          await append(withoutSession, { active: true });
          await vi.waitFor(() => {
            expect(tailWarnings(logPath, withoutSession)).toHaveLength(1);
          });
          await append(withoutSession, { deduplicated: true });
          await flushDebugSink(logPath, `activation-session-${name}`);
          expect(tailWarnings(logPath, withoutSession)).toHaveLength(1);

          process.env['QWEN_DEBUG_LOG_FILE'] = '0';
          await append(withoutFileOutput, { disabled: true });
          process.env['QWEN_DEBUG_LOG_FILE'] = '1';
          await append(withoutFileOutput, { enabled: true });
          await vi.waitFor(() => {
            expect(tailWarnings(logPath, withoutFileOutput)).toHaveLength(1);
          });
          await flushDebugSink(logPath, `activation-output-${name}`);

          expect(tailWarnings(logPath)).toHaveLength(2);
          expect(tailWarnings(logPath, withoutSession)).toHaveLength(1);
          expect(tailWarnings(logPath, withoutFileOutput)).toHaveLength(1);
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(5);
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('keeps delivered suppressions when the diagnostic cache is full', async () => {
      const sessionId = `jsonl-tail-log-bound-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        const files = Array.from({ length: 129 }, () => tmpFile(''));
        const error = Object.assign(new Error('read denied'), {
          code: 'EACCES',
        });
        const spy = denyTailProbe(error);

        try {
          // A burst with no delivery settled in between: an in-flight slot owns
          // its suppression just as a delivered one does, so the bound must not
          // depend on delivery timing.
          for (const [index, file] of files.entries()) {
            await append(file, { index });
          }
          await vi.waitFor(() => {
            expect(tailWarnings(logPath)).toHaveLength(128);
          });
          await flushDebugSink(logPath, `bound-${name}`);

          expect(tailWarnings(logPath)).toHaveLength(128);
          expect(tailWarnings(logPath, files[128])).toHaveLength(0);

          await append(files[0], { again: true });
          await append(files[128], { again: true });
          await flushDebugSink(logPath, `bound-recheck-${name}`);

          expect(tailWarnings(logPath)).toHaveLength(128);
          expect(tailWarnings(logPath, files[0])).toHaveLength(1);
          expect(
            spy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(files.length + 2);
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('evicts an undelivered entry to admit a new path', async () => {
      const sessionId = `jsonl-tail-log-evict-undelivered-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        // A directory at the log path makes every debug append fail, so no
        // entry is ever retained and eviction stays observable.
        fs.mkdirSync(logPath, { recursive: true });
        const files = Array.from({ length: 129 }, () => tmpFile(''));
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          for (const [index, file] of files.entries()) {
            await append(file, { index });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(index + 1);
            });
            await settleDelivery(attempts[index]);
          }
          expect(await Promise.all(attempts)).toEqual(
            Array.from({ length: 129 }, () => false),
          );

          // files[0] was reclaimed to admit files[128], so it comes back with a
          // fresh three-attempt budget. A cache that never evicted would still
          // hold its spent entry and admit only two more attempts, so counting
          // one re-delivery alone would not pin eviction.
          for (let round = 0; round < 3; round++) {
            await append(files[0], { again: round });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(130 + round);
            });
            await settleDelivery(attempts[129 + round]);
          }
          expect(await Promise.all(attempts.slice(129))).toEqual([
            false,
            false,
            false,
          ]);

          // The sink is still a directory, so no warning could land.
          expect(fs.statSync(logPath).isDirectory()).toBe(true);
          expect(debugLogger.isDebugLoggingDegraded()).toBe(true);
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    it('delivers one warning after the cooldown window when the sink recovers', async () => {
      const sessionId = `jsonl-tail-log-cooldown-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
        vi.setSystemTime(new Date('2026-11-20T00:00:00.000Z'));
        fs.mkdirSync(logPath, { recursive: true });
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          for (let index = 0; index < 3; index++) {
            await append(file, { index });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(index + 1);
            });
            await settleDelivery(attempts[index]);
          }
          expect(await Promise.all(attempts)).toEqual([false, false, false]);

          // Repaired at the same path, but still inside the cooldown window.
          fs.rmdirSync(logPath);
          await append(file, { stage: 'inside-window' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(attempts).toHaveLength(3);

          vi.advanceTimersByTime(60_001);
          await append(file, { stage: 'recovered' });
          await vi.waitFor(() => {
            expect(attempts).toHaveLength(4);
          });
          expect(await settleDelivery(attempts[3])).toBe(true);
          expect(tailWarnings(logPath, file)).toHaveLength(1);

          // Delivered: neither further appends nor a later window re-warn.
          await append(file, { stage: 'deduplicated' });
          vi.advanceTimersByTime(120_000);
          await append(file, { stage: 'later-window' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(attempts).toHaveLength(4);

          // The sink-health marker is itself a debug append, so drain it only
          // after the diagnostic attempt count is pinned.
          await flushDebugSink(logPath, `cooldown-${name}`);
          expect(tailWarnings(logPath, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"index":0}\n\n{"index":1}\n\n{"index":2}\n\n' +
              '{"stage":"inside-window"}\n\n{"stage":"recovered"}\n\n' +
              '{"stage":"deduplicated"}\n\n{"stage":"later-window"}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
          vi.useRealTimers();
        }
      });
    });

    it('admits at most one retry attempt per cooldown window', async () => {
      const sessionId = `jsonl-tail-log-cooldown-bound-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
        vi.setSystemTime(new Date('2026-11-20T00:00:00.000Z'));
        fs.mkdirSync(logPath, { recursive: true });
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const { spy: appendSpy, attempts } = trackDebugAppends(logPath);

        try {
          for (let index = 0; index < 3; index++) {
            await append(file, { index });
            await vi.waitFor(() => {
              expect(attempts).toHaveLength(index + 1);
            });
            await settleDelivery(attempts[index]);
          }

          vi.advanceTimersByTime(60_001);
          await append(file, { probe: 1 });
          await vi.waitFor(() => {
            expect(attempts).toHaveLength(4);
          });
          await settleDelivery(attempts[3]);

          // Same window: the spent budget admits no second probe.
          await append(file, { probe: 2 });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(attempts).toHaveLength(4);

          vi.advanceTimersByTime(60_001);
          await append(file, { probe: 3 });
          await vi.waitFor(() => {
            expect(attempts).toHaveLength(5);
          });
          await settleDelivery(attempts[4]);

          expect(await Promise.all(attempts)).toEqual([
            false,
            false,
            false,
            false,
            false,
          ]);
          expect(fs.statSync(logPath).isDirectory()).toBe(true);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"index":0}\n\n{"index":1}\n\n{"index":2}\n\n' +
              '{"probe":1}\n\n{"probe":2}\n\n{"probe":3}\n',
          );
        } finally {
          appendSpy.mockRestore();
          denySpy.mockRestore();
          vi.useRealTimers();
        }
      });
    });

    it('does not let a replaced pending delivery settle a newer entry', async () => {
      const sessionId = `jsonl-tail-log-stale-${name}`;
      await withDebugLog(sessionId, true, async (logPath) => {
        const file = tmpFile('{"partial":');
        const denySpy = denyTailProbe(
          Object.assign(new Error('read denied'), { code: 'EACCES' }),
        );
        const realAppend = fs.promises.appendFile.bind(fs.promises);
        const gates: Array<{
          open: () => void;
          fail: (error: Error) => void;
        }> = [];
        // Only tail diagnostics are held back; sink-health markers flow.
        const appendSpy = vi
          .spyOn(fs.promises, 'appendFile')
          .mockImplementation((async (
            ...args: Parameters<typeof fs.promises.appendFile>
          ) => {
            if (
              args[0] !== logPath ||
              !String(args[1]).includes('Cannot inspect JSONL tail')
            ) {
              return realAppend(...args);
            }
            let open!: () => void;
            let fail!: (error: Error) => void;
            const gate = new Promise<void>((resolve, reject) => {
              open = resolve;
              fail = reject;
            });
            gates.push({ open, fail });
            await gate;
            return realAppend(...args);
          }) as typeof fs.promises.appendFile);

        try {
          await append(file, { stage: 'first' });
          await vi.waitFor(() => {
            expect(gates).toHaveLength(1);
          });
          // Eviction never reclaims an in-flight slot, so the remaining way an
          // entry is replaced mid-delivery is the test-only cache reset. The
          // guard must still keep the orphaned completion out of the new entry.
          _resetEnsuredDirsCacheForTest();
          await append(file, { stage: 'second' });
          await vi.waitFor(() => {
            expect(gates).toHaveLength(2);
          });

          // The orphaned attempt now fails. Its completion must not settle the
          // newer entry, which is still in flight.
          gates[0].fail(
            Object.assign(new Error('sink failed'), { code: 'EIO' }),
          );
          await new Promise<void>((resolve) => setImmediate(resolve));
          await append(file, { stage: 'still-pending' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(gates).toHaveLength(2);

          gates[1].open();
          await vi.waitFor(() => {
            expect(tailWarnings(logPath, file)).toHaveLength(1);
          });
          await append(file, { stage: 'retained' });
          await flushDebugSink(logPath, `stale-${name}`);

          expect(gates).toHaveLength(2);
          expect(tailWarnings(logPath, file)).toHaveLength(1);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"partial":\n{"stage":"first"}\n\n{"stage":"second"}\n\n' +
              '{"stage":"still-pending"}\n\n{"stage":"retained"}\n',
          );
        } finally {
          for (const gate of gates) gate.open();
          appendSpy.mockRestore();
          denySpy.mockRestore();
        }
      });
    });

    it.runIf(process.platform !== 'win32')(
      'matches the native append outcome for a real FIFO',
      async () => {
        const fifo = tmpPath('fifo');
        const record = Buffer.from('{"next":true}\n', 'utf8');
        execFileSync('mkfifo', [fifo]);
        const reader = fs.openSync(fifo, tailProbeFlags);
        const drainRecord = () => {
          const received = Buffer.alloc(record.length);
          const bytesRead = fs.readSync(
            reader,
            received,
            0,
            received.length,
            null,
          );
          expect(bytesRead).toBe(record.length);
          expect(received).toEqual(record);
        };
        try {
          let nativeError: NodeJS.ErrnoException | undefined;
          try {
            if (name === 'writeLine') {
              await fs.promises.appendFile(fifo, record, { flush: true });
            } else {
              fs.appendFileSync(fifo, record, { flush: true });
            }
          } catch (error) {
            nativeError = error as NodeJS.ErrnoException;
          }
          drainRecord();

          const result = Promise.resolve().then(() =>
            append(fifo, { next: true }),
          );
          if (nativeError) {
            await expect(result).rejects.toMatchObject({
              code: nativeError.code,
            });
          } else {
            await expect(result).resolves.toBeUndefined();
          }
          drainRecord();
        } finally {
          fs.closeSync(reader);
        }
      },
    );

    it.runIf(process.platform !== 'win32')(
      'delimits a torn file created after a missing-path stat',
      async () => {
        const file = tmpPath('created-after-missing-stat');
        const createAfterStat = () => {
          fs.writeFileSync(file, '{"old":');
        };
        const statSpy =
          name === 'writeLine'
            ? (() => {
                const stat = fs.promises.stat.bind(fs.promises);
                return vi
                  .spyOn(fs.promises, 'stat')
                  .mockImplementation(async (...args) => {
                    try {
                      return await stat(...args);
                    } catch (error) {
                      if (args[0] === file) createAfterStat();
                      throw error;
                    }
                  });
              })()
            : (() => {
                const stat = fs.statSync.bind(fs);
                return vi
                  .spyOn(fs, 'statSync')
                  .mockImplementation((...args) => {
                    try {
                      return stat(...args);
                    } catch (error) {
                      if (args[0] === file) createAfterStat();
                      throw error;
                    }
                  });
              })();

        try {
          await append(file, { next: true });
          expect(statSpy).toHaveBeenCalledWith(file);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"old":\n{"next":true}\n',
          );
        } finally {
          statSpy.mockRestore();
        }
      },
    );

    it.runIf(process.platform !== 'win32')(
      'delimits a torn file that replaces a non-regular path after stat',
      async () => {
        const file = tmpPath('type-replaced-after-stat');
        fs.mkdirSync(file);
        const replaceAfterStat = () => {
          fs.rmdirSync(file);
          fs.writeFileSync(file, '{"old":');
        };
        const statSpy =
          name === 'writeLine'
            ? (() => {
                const stat = fs.promises.stat.bind(fs.promises);
                return vi
                  .spyOn(fs.promises, 'stat')
                  .mockImplementation(async (...args) => {
                    const stats = await stat(...args);
                    if (args[0] === file) replaceAfterStat();
                    return stats;
                  });
              })()
            : (() => {
                const stat = fs.statSync.bind(fs);
                return vi
                  .spyOn(fs, 'statSync')
                  .mockImplementation((...args) => {
                    const stats = stat(...args);
                    if (args[0] === file) replaceAfterStat();
                    return stats;
                  });
              })();

        try {
          await append(file, { next: true });
          expect(statSpy).toHaveBeenCalledWith(file);
          expect(fs.readFileSync(file, 'utf8')).toBe(
            '{"old":\n{"next":true}\n',
          );
        } finally {
          statSpy.mockRestore();
        }
      },
    );

    it.runIf(process.platform !== 'win32')(
      'does not open a FIFO just to inspect its tail',
      async () => {
        const fifo = tmpPath('fifo-no-probe');
        execFileSync('mkfifo', [fifo]);
        const reader = fs.openSync(fifo, tailProbeFlags);
        const asyncStatSpy = vi.spyOn(fs.promises, 'stat');
        const syncStatSpy = vi.spyOn(fs, 'statSync');
        const probeSpy = denyTailProbe(new Error('unexpected FIFO probe'));
        const appendSpy =
          name === 'writeLine'
            ? vi.spyOn(fs.promises, 'appendFile').mockImplementation(() => {
                throw new Error('append without probe');
              })
            : vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
                throw new Error('append without probe');
              });

        try {
          await expect(
            Promise.resolve().then(() => append(fifo, { next: true })),
          ).rejects.toThrow('append without probe');
          expect(
            probeSpy.mock.calls.filter(([, flags]) => flags === tailProbeFlags),
          ).toHaveLength(0);
          expect(
            (name === 'writeLine' ? asyncStatSpy : syncStatSpy).mock.calls,
          ).toContainEqual([fifo]);
          expect(appendSpy).toHaveBeenCalledOnce();
        } finally {
          appendSpy.mockRestore();
          probeSpy.mockRestore();
          asyncStatSpy.mockRestore();
          syncStatSpy.mockRestore();
          fs.closeSync(reader);
        }
      },
    );

    it('closes the append descriptor when fstat fails', async () => {
      const file = tmpPath('append-stat-fails');
      const error = Object.assign(new Error('fstat failed'), { code: 'EIO' });
      const fstatSync = fs.fstatSync.bind(fs);
      let descriptor: number | undefined;

      if (name === 'writeLine') {
        const open = fs.promises.open.bind(fs.promises);
        let writer: fs.promises.FileHandle | undefined;
        const openSpy = vi
          .spyOn(fs.promises, 'open')
          .mockImplementation(async (...args) => {
            const handle = await open(...args);
            if (args[0] === file && args[1] === 'a') {
              writer = handle;
              descriptor = handle.fd;
              vi.spyOn(handle, 'stat').mockRejectedValue(error);
              vi.spyOn(handle, 'close');
            }
            return handle;
          });

        try {
          await expect(append(file, { next: true })).rejects.toMatchObject({
            code: 'EIO',
          });
          // This fstat runs inside the ENOENT recovery catch, so it reaches the
          // caller only through the recovery rethrow's file context.
          expect(error.message).toBe(`fstat failed (file: ${file})`);
          expect(writer?.close).toHaveBeenCalledOnce();
          expect(writer?.fd).toBe(-1);
        } finally {
          openSpy.mockRestore();
          if (writer && writer.fd >= 0) await writer.close();
        }
      } else {
        const openSync = fs.openSync.bind(fs);
        const openSpy = vi
          .spyOn(fs, 'openSync')
          .mockImplementation((...args) => {
            const result = openSync(...args);
            if (args[0] === file && args[1] === 'a') descriptor = result;
            return result;
          });
        const fstatSpy = vi
          .spyOn(fs, 'fstatSync')
          .mockImplementation((...args) => {
            if (args[0] === descriptor) throw error;
            return fstatSync(...args);
          });
        const closeSpy = vi.spyOn(fs, 'closeSync');

        try {
          await expect(
            Promise.resolve().then(() => append(file, { next: true })),
          ).rejects.toMatchObject({ code: 'EIO' });
          expect(error.message).toBe(`fstat failed (file: ${file})`);
          expect(closeSpy).toHaveBeenCalledWith(descriptor);
          let closeError: unknown;
          try {
            fstatSync(descriptor!);
          } catch (error) {
            closeError = error;
          }
          expect(closeError).toMatchObject({ code: 'EBADF' });
        } finally {
          fstatSpy.mockRestore();
          closeSpy.mockRestore();
          openSpy.mockRestore();
        }
      }
    });

    it('appends through the validated writer, then syncs and closes it', async () => {
      // A missing path takes the ENOENT branch, which keeps an explicit writer.
      const file = tmpPath('writer-lifecycle');
      let writer: fs.promises.FileHandle | undefined;
      let descriptor: number | undefined;
      const open = fs.promises.open.bind(fs.promises);
      const openSync = fs.openSync.bind(fs);
      const openSpy =
        name === 'writeLine'
          ? vi
              .spyOn(fs.promises, 'open')
              .mockImplementation(async (...args) => {
                const handle = await open(...args);
                if (args[0] === file && args[1] === 'a') {
                  writer = handle;
                  vi.spyOn(handle, 'sync');
                  vi.spyOn(handle, 'close');
                }
                return handle;
              })
          : vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
              const result = openSync(...args);
              if (args[0] === file && args[1] === 'a') descriptor = result;
              return result;
            });
      const appendSpy =
        name === 'writeLine'
          ? vi.spyOn(fs.promises, 'appendFile')
          : vi.spyOn(fs, 'appendFileSync');
      const closeSpy =
        name === 'writeLine' ? undefined : vi.spyOn(fs, 'closeSync');

      try {
        await append(file, { next: true });
        const target = name === 'writeLine' ? writer : descriptor;
        expect(target).toBeDefined();
        expect(appendSpy.mock.calls[0]?.[0]).toBe(target);
        if (name === 'writeLine') {
          expect(writer?.sync).toHaveBeenCalled();
          expect(writer?.close).toHaveBeenCalledOnce();
          expect(writer?.fd).toBe(-1);
        } else {
          expect(closeSpy).toHaveBeenCalledWith(descriptor);
          let closeError: unknown;
          try {
            fs.fstatSync(descriptor!);
          } catch (error) {
            closeError = error;
          }
          expect(closeError).toMatchObject({ code: 'EBADF' });
        }
        expect(fs.readFileSync(file, 'utf8')).toBe('{"next":true}\n');
      } finally {
        openSpy.mockRestore();
        appendSpy.mockRestore();
        closeSpy?.mockRestore();
      }
    });

    it('propagates a writer flush failure and still closes the writer', async () => {
      const file = tmpPath('writer-flush-fails');
      const failure = Object.assign(new Error('flush failed'), { code: 'EIO' });
      let writer: fs.promises.FileHandle | undefined;
      let descriptor: number | undefined;
      const open = fs.promises.open.bind(fs.promises);
      const openSync = fs.openSync.bind(fs);
      const openSpy =
        name === 'writeLine'
          ? vi
              .spyOn(fs.promises, 'open')
              .mockImplementation(async (...args) => {
                const handle = await open(...args);
                if (args[0] === file && args[1] === 'a') {
                  writer = handle;
                  vi.spyOn(handle, 'sync').mockRejectedValue(failure);
                  vi.spyOn(handle, 'close');
                }
                return handle;
              })
          : vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
              const result = openSync(...args);
              if (args[0] === file && args[1] === 'a') descriptor = result;
              return result;
            });
      // Async flushes through the explicit sync(); sync flushes inside
      // appendFileSync's flush:true.
      const flushSpy =
        name === 'writeLine'
          ? undefined
          : vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
              throw failure;
            });
      const closeSpy =
        name === 'writeLine' ? undefined : vi.spyOn(fs, 'closeSync');

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(failure);
        if (name === 'writeLine') {
          expect(writer?.close).toHaveBeenCalledOnce();
          expect(writer?.fd).toBe(-1);
          // The record reached the file before the flush failed. The failure
          // still propagates instead of being reported as a durable write.
          expect(fs.readFileSync(file, 'utf8')).toBe('{"next":true}\n');
        } else {
          expect(closeSpy).toHaveBeenCalledWith(descriptor);
          expect(fs.readFileSync(file, 'utf8')).toBe('');
        }
      } finally {
        openSpy.mockRestore();
        flushSpy?.mockRestore();
        closeSpy?.mockRestore();
      }
    });

    it('appends by pathname without retaining a writer for a readable file', async () => {
      const file = tmpFile('{"existing":true}\n');
      const appendSpy =
        name === 'writeLine'
          ? vi.spyOn(fs.promises, 'appendFile')
          : vi.spyOn(fs, 'appendFileSync');

      try {
        await append(file, { next: true });
        // A retained writer would appear here as a handle/descriptor, so the
        // pathname proves the explicit sync()/close() path did not run.
        expect(appendSpy.mock.calls[0]?.[0]).toBe(file);
        expect(fs.readFileSync(file, 'utf8')).toBe(
          '{"existing":true}\n{"next":true}\n',
        );
      } finally {
        appendSpy.mockRestore();
      }
    });

    it.runIf(process.platform !== 'win32')(
      'targets the FIFO writer handle and closes it after a failed append',
      async () => {
        const fifo = tmpPath('fifo-writer-handle');
        execFileSync('mkfifo', [fifo]);
        // A reader must exist so the append-only open does not block.
        const reader = fs.openSync(fifo, tailProbeFlags);
        const failure = Object.assign(new Error('append failed'), {
          code: 'EIO',
        });
        let writer: fs.promises.FileHandle | undefined;
        let descriptor: number | undefined;
        const open = fs.promises.open.bind(fs.promises);
        const openSync = fs.openSync.bind(fs);
        const openSpy =
          name === 'writeLine'
            ? vi
                .spyOn(fs.promises, 'open')
                .mockImplementation(async (...args) => {
                  const handle = await open(...args);
                  if (args[0] === fifo && args[1] === 'a') {
                    writer = handle;
                    vi.spyOn(handle, 'close');
                  }
                  return handle;
                })
            : vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
                const result = openSync(...args);
                if (args[0] === fifo && args[1] === 'a') descriptor = result;
                return result;
              });
        const appendSpy =
          name === 'writeLine'
            ? vi.spyOn(fs.promises, 'appendFile').mockRejectedValue(failure)
            : vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
                throw failure;
              });
        const closeSpy =
          name === 'writeLine' ? undefined : vi.spyOn(fs, 'closeSync');

        try {
          await expect(
            Promise.resolve().then(() => append(fifo, { next: true })),
          ).rejects.toBe(failure);
          expect(appendSpy.mock.calls[0]?.[0]).toBe(
            name === 'writeLine' ? writer : descriptor,
          );
          if (name === 'writeLine') {
            expect(writer?.close).toHaveBeenCalledOnce();
            expect(writer?.fd).toBe(-1);
          } else {
            expect(closeSpy).toHaveBeenCalledWith(descriptor);
          }
        } finally {
          openSpy.mockRestore();
          appendSpy.mockRestore();
          closeSpy?.mockRestore();
          fs.closeSync(reader);
        }
      },
    );

    it('names the file when a descriptor-based tail read fails fatally', async () => {
      const original = '{"existing":true}';
      const file = tmpFile(original);
      const failure = Object.assign(new Error('read failed'), { code: 'EIO' });
      const open = fs.promises.open.bind(fs.promises);
      const openSpy =
        name === 'writeLine'
          ? vi
              .spyOn(fs.promises, 'open')
              .mockImplementation(async (...args) => {
                const handle = await open(...args);
                if (args[1] === tailProbeFlags) {
                  vi.spyOn(handle, 'read').mockRejectedValue(failure);
                }
                return handle;
              })
          : undefined;
      const readSpy =
        name === 'writeLine'
          ? undefined
          : vi.spyOn(fs, 'readSync').mockImplementation(() => {
              throw failure;
            });

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(failure);
        expect(failure.message).toBe(`read failed (file: ${file})`);
        expect(failure.code).toBe('EIO');
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
      } finally {
        openSpy?.mockRestore();
        readSpy?.mockRestore();
      }
    });

    it('does not restate a path the error already names', async () => {
      const file = tmpFile('{"existing":true}');
      const message = `EIO: i/o error, open '${file}'`;
      const failure = Object.assign(new Error(message), { code: 'EIO' });
      const spy = denyTailProbe(failure);

      try {
        await expect(
          Promise.resolve().then(() => append(file, { next: true })),
        ).rejects.toBe(failure);
        expect(failure.message).toBe(message);
        expect(fs.readFileSync(file, 'utf8')).toBe('{"existing":true}');
      } finally {
        spy.mockRestore();
      }
    });

    it('does not prepend a newline to an existing empty file', async () => {
      const file = tmpFile('');

      await append(file, { empty: true });

      expect(fs.readFileSync(file, 'utf8')).toBe('{"empty":true}\n');
    });
  });

  it('writeLine round-trips through read() with flush:true appended records', async () => {
    const file = tmpPath('wl');
    await writeLine(file, { kind: 'a', n: 1 });
    await writeLine(file, { kind: 'b', n: 2 });
    await writeLine(file, { kind: 'c', n: 3 });

    const records = await read(file);
    expect(records).toEqual([
      { kind: 'a', n: 1 },
      { kind: 'b', n: 2 },
      { kind: 'c', n: 3 },
    ]);
    // No `}{` glue: each line is its own well-formed record.
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toBe(
      '{"kind":"a","n":1}\n{"kind":"b","n":2}\n{"kind":"c","n":3}\n',
    );
  });

  it('writeLine preserves the next record after an interrupted append', async () => {
    const parent = { uuid: 'parent' };
    const file = tmpFile(
      `${JSON.stringify(parent)}\n{"uuid":"partial","sessionId":"sess`,
    );
    const next = { uuid: 'next', parentUuid: 'parent' };

    await writeLine(file, next);
    await writeLine(file, { uuid: 'last', parentUuid: 'next' });

    expect(fs.readFileSync(file, 'utf8')).toBe(
      `${JSON.stringify(parent)}\n{"uuid":"partial","sessionId":"sess\n` +
        '{"uuid":"next","parentUuid":"parent"}\n' +
        '{"uuid":"last","parentUuid":"next"}\n',
    );
    await expect(read(file)).resolves.toEqual([
      parent,
      next,
      { uuid: 'last', parentUuid: 'next' },
    ]);
  });

  it('writeLineSync appends well-formed records with trailing newlines', () => {
    const file = tmpPath('wls');
    writeLineSync(file, { sync: true, i: 0 });
    writeLineSync(file, { sync: true, i: 1 });

    expect(fs.readFileSync(file, 'utf8')).toBe(
      '{"sync":true,"i":0}\n{"sync":true,"i":1}\n',
    );
  });

  it('writeLineSync preserves the next record after an interrupted append', () => {
    const file = tmpFile(
      '{"uuid":"parent"}\n{"uuid":"partial","sessionId":"sess',
    );
    const next = { uuid: 'next', parentUuid: 'parent' };

    writeLineSync(file, next);

    expect(fs.readFileSync(file, 'utf8')).toBe(
      '{"uuid":"parent"}\n{"uuid":"partial","sessionId":"sess\n' +
        '{"uuid":"next","parentUuid":"parent"}\n',
    );
  });

  it('write() full-file replaces existing content via atomic write', async () => {
    const file = tmpPath('wf');
    await writeLine(file, { v: 1 });
    await writeLine(file, { v: 2 });
    expect((await read(file)).length).toBe(2);

    // Replace the entire file via the sync write() helper.
    write(file, [{ v: 10 }, { v: 20 }, { v: 30 }]);

    expect(await read(file)).toEqual([{ v: 10 }, { v: 20 }, { v: 30 }]);
    // No tmp residue from atomicWriteFileSync.
    const dirEntries = fs
      .readdirSync(tmpRoot)
      .filter((f) => f.startsWith(path.basename(file)));
    expect(dirEntries).toEqual([path.basename(file)]);
  });

  // The other write() tests target the pre-created tmpRoot, so only the
  // parent-dirs case exercises the mkdirSync branch; dropping it would make
  // write() fail with ENOENT only for a brand-new subdirectory.
  it('write() with an empty array leaves a genuinely empty file', async () => {
    const file = tmpPath('we');
    await writeLine(file, { v: 1 });
    expect(exists(file)).toBe(true);

    // Clearing the file must not leave a stray newline behind: a 1-byte file
    // makes exists() (size > 0) disagree with read() (no records).
    write(file, []);

    expect(fs.readFileSync(file, 'utf8')).toBe('');
    expect(fs.statSync(file).size).toBe(0);
    expect(await read(file)).toEqual([]);
    expect(exists(file)).toBe(false);
  });

  it('does not salvage orphan record whose parentUuid was torn and missing from file', async () => {
    // Witness R4-1: u1(root) / a1(parent u1) / <torn u2 mid-string glued with complete a2; a2.parentUuid = u2>
    const file = tmpFile(
      '{"uuid":"u1","parentUuid":null,"type":"user"}\n' +
        '{"uuid":"a1","parentUuid":"u1","type":"assistant"}\n' +
        '{"uuid":"u2","content":"torn mid-str{"uuid":"a2","parentUuid":"u2","type":"assistant"}',
    );

    const records = await read<{ uuid?: string }>(file);
    expect(records.map((r) => r.uuid)).toEqual(['u1', 'a1']);
  });

  it('salvages complete sibling whose parentUuid resolves to an earlier record in the file', async () => {
    // Issue #17747: sibling whose parent resolves in file closes the parent-chain gap
    const file = tmpFile(
      '{"uuid":"u1","parentUuid":null,"type":"user"}\n' +
        '{"uuid":"a1","parentUuid":"u1","type":"assistant"}\n' +
        '{"backgroundTurn":{"sess{"uuid":"a2","parentUuid":"a1","type":"assistant"}',
    );

    const records = await read<{ uuid?: string }>(file);
    expect(records.map((r) => r.uuid)).toEqual(['u1', 'a1', 'a2']);
  });

  it('does not salvage sibling carrying parentUuid: null when earlier records exist', async () => {
    const file = tmpFile(
      '{"uuid":"u1","parentUuid":null,"type":"user"}\n' +
        '{"uuid":"a1","parentUuid":"u1","type":"assistant"}\n' +
        '{"torn_prefix":"unclosed{"uuid":"b1","parentUuid":null,"type":"assistant"}',
    );

    const records = await read<{ uuid?: string }>(file);
    expect(records.map((r) => r.uuid)).toEqual(['u1', 'a1']);
  });

  it('preserves clean mid-file root when glued to torn tail', async () => {
    // Witness R5-1: line carries complete mid-file root (such as /rewind) glued to torn tail
    const file = tmpFile(
      '{"uuid":"u1","parentUuid":null,"type":"user"}\n' +
        '{"uuid":"a1","parentUuid":"u1","type":"assistant"}\n' +
        '{"uuid":"r2","parentUuid":null,"type":"rewind"}{"uuid":"u3","content":"unclosed...\n' +
        '{"uuid":"u4","parentUuid":"r2","type":"user"}',
    );

    const records = await read<{ uuid?: string }>(file);
    expect(records.map((r) => r.uuid)).toEqual(['u1', 'a1', 'r2', 'u4']);

    const lineRecords = await readLinesWithIntegrity<{ uuid?: string }>(
      file,
      Infinity,
    );
    expect(lineRecords.records.map((r) => r.uuid)).toEqual([
      'u1',
      'a1',
      'r2',
      'u4',
    ]);
  });

  it('write() creates parent dirs when missing', () => {
    const nested = path.join(tmpRoot, 'a', 'b', 'c', 'file.jsonl');
    write(nested, [{ x: 1 }]);
    expect(fs.readFileSync(nested, 'utf-8')).toBe('{"x":1}\n');
  });
});
