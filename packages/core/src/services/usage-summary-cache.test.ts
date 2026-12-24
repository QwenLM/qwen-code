/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { resolveSessionScanner } from './session-scanner.js';

const usageDebugLines = vi.hoisted(() => [] as string[]);
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...original,
    createDebugLogger: (tag?: string) => {
      const logger = original.createDebugLogger(tag);
      return {
        ...logger,
        debug: (...args: unknown[]) => {
          if (tag === 'USAGE_HISTORY') {
            usageDebugLines.push(args.map(String).join(' '));
          }
          logger.debug(...args);
        },
      };
    },
  };
});
import {
  resetUsageScannerForTesting,
  setUsageScannerSpawnForTesting,
  mergeRustUsageDelta,
  type RustUsageDeltaData,
  type RustUsageTranscriptData,
} from './usage-scanner.js';
import {
  getUsageSummaryCacheDir,
  getUsageSummaryCachePath,
  readPersistedUsageSummaryCache,
  usageFileStampMatches,
  writePersistedUsageSummaryCache,
  setUsageSummaryCacheLimitsForTest,
  DISK_HYDRATION_STAMP_POLICY,
  REPLAY_STAMP_POLICY,
  RUST_CHECKPOINT_STAMP_POLICY,
  type PersistedUsageSummaryCacheEntry,
  type UsageFileStamp,
} from './usage-summary-cache.js';
import {
  _resetReplayCacheForTest,
  loadUsageHistoryWithLive,
  loadPersistedUsageHistory,
  loadUsageHistory,
} from './usageHistoryService.js';

let root: string;
let file: string;
let cache: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), 'w8-'));
  file = path.join(root, 'projects', 'p', 'chats', 's.jsonl');
  cache = getUsageSummaryCachePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  vi.stubEnv('QWEN_HOME', root);
  vi.stubEnv('QWEN_RUNTIME_DIR', root);
  vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '0');
  vi.stubEnv('QWEN_USAGE_REPLAY_MIN_BYTES', '0');
  vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '0');
});
afterEach(() => {
  usageDebugLines.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetUsageScannerForTesting();
  _resetReplayCacheForTest();
  setUsageSummaryCacheLimitsForTest();
  fs.rmSync(root, { recursive: true, force: true });
});
const session = {
  sessionId: 's',
  cwd: '/p',
  timestamp: '2026-01-01T00:00:00.000Z',
};
const header = JSON.stringify({ ...session, type: 'user' }) + '\n';
function row(id: string, tokens: number, duration = 20) {
  return (
    JSON.stringify({
      ...session,
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': session.timestamp,
          execution_id: id,
          model: 'm',
          duration_ms: duration,
          input_token_count: tokens,
          output_token_count: 1,
          total_token_count: tokens + 1,
          cached_content_token_count: 0,
          thoughts_token_count: 0,
        },
      },
    }) + '\n'
  );
}
function load(omit = false) {
  return loadUsageHistoryWithLive({
    qwenHomeDir: root,
    sinceMs: 0,
    omitUnneededExecutionIds: omit,
  });
}
function trace() {
  const frames: string[] = [];
  setUsageScannerSpawnForTesting(((
    cmd: string,
    args: string[],
    options: Parameters<typeof spawn>[2],
  ) => {
    const child = spawn(cmd, args, options);
    child.stdout?.on('data', (chunk: Buffer) => frames.push(chunk.toString()));
    return child;
  }) as typeof spawn);
  return () => frames.join('');
}
const native = resolveSessionScanner() !== undefined;
describe.skipIf(!native)('native usage checkpoints', () => {
  it('observes unchanged in a fresh process and prunes deleted transcripts', async () => {
    fs.writeFileSync(file, header + row('a', 10));
    const expected = await load();
    expect(expected[0]?.models['m']?.totalTokens).toBe(11);
    const before = fs.statSync(cache);
    expect(before.mode & 0o777).toBe(0o600);
    const service = new URL(
      '../../dist/src/services/usageHistoryService.js',
      import.meta.url,
    ).href;
    const scanner = new URL('./usage-scanner.js', service).href;
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
 import fs from 'node:fs';import {spawn} from 'node:child_process';
 import {loadUsageHistoryWithLive} from ${JSON.stringify(service)};
 import {setUsageScannerSpawnForTesting} from ${JSON.stringify(scanner)};
 let wire='',opens=0;const open=fs.promises.open;
 fs.promises.open=(p,...args)=>{if(String(p)===${JSON.stringify(file)}) opens++; return open(p,...args)};
 setUsageScannerSpawnForTesting((...args)=>{const child=spawn(...args);child.stdout.on('data',b=>wire+=b);return child});
 const records=await loadUsageHistoryWithLive({qwenHomeDir:process.env.QWEN_HOME,sinceMs:0});
 console.log(JSON.stringify({wire,opens,records}));`,
      ],
      { encoding: 'utf8', timeout: 10000 },
    );
    expect(child.status).toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result.records).toEqual(expected);
    expect(result.opens).toBe(0);
    expect(result.wire).toContain('"st":"unchanged"');
    expect(result.wire).not.toContain('"type":"file"');
    expect(fs.statSync(cache).ino).toBe(before.ino);
    fs.unlinkSync(file);
    expect(await load()).toEqual([]);
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
  });
  it.each([
    ['0', false],
    ['9999', true],
  ] as const)(
    'merges a large append with discovery threshold %s',
    async (threshold, omit) => {
      vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', threshold);
      fs.writeFileSync(
        file,
        header + row('a', 10) + (' '.repeat(65535) + '\n').repeat(260),
      );
      const first = await load(omit);
      expect(first[0]?.models['m']?.requests).toBe(1);
      _resetReplayCacheForTest();
      fs.appendFileSync(file, row('b', 30));
      const wire = trace();
      const incremental = await load(omit);
      expect(wire()).toContain('"status":"delta"');
      expect(incremental[0]?.models['m']?.totalTokens).toBe(42);
      _resetReplayCacheForTest();
      vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '1');
      expect(await load(omit)).toEqual(incremental);
      _resetReplayCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_USAGE_SCAN', '1');
      const js = await load(omit);
      if (omit) {
        // The JS fallback does not implement execution-ID omission, so compare
        // the counters the dashboard renders rather than the ID arrays.
        expect(js[0]?.models).toEqual(incremental[0]?.models);
        expect(js[0]?.tools).toEqual(incremental[0]?.tools);
        expect(js[0]?.files).toEqual(incremental[0]?.files);
      } else {
        expect(js).toEqual(incremental);
      }
    },
  );
  it.each(['0', '9999'])(
    'rejects an in-place edit with restored mtime at threshold %s',
    async (threshold) => {
      vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', threshold);
      const write = (n: number) => {
        fs.writeFileSync(file, header + row('a', n));
        fs.utimesSync(file, 1700000000, 1700000000);
        return fs.statSync(file, { bigint: true });
      };
      const before = write(10);
      expect((await load())[0]?.models['m']?.totalTokens).toBe(11);
      _resetReplayCacheForTest();
      const after = write(90);
      expect([after.ino, after.size, after.mtimeNs]).toEqual([
        before.ino,
        before.size,
        before.mtimeNs,
      ]);
      expect(after.ctimeNs).not.toBe(before.ctimeNs);
      const wire = trace();
      expect((await load())[0]?.models['m']?.totalTokens).toBe(91);
      expect(wire()).toContain('"status":"ok"');
    },
  );
  it.each(['rewrite', 'truncate', 'replace', 'fork', 'fraction', 'partial'])(
    'rescans after %s',
    async (kind) => {
      const initial =
        header +
        ' '.repeat(6000) +
        '\n' +
        row('a', 10) +
        ' '.repeat(15000) +
        '\n';
      fs.writeFileSync(file, initial);
      fs.utimesSync(file, 1700000000, 1700000000);
      await load();
      _resetReplayCacheForTest();
      const wire = trace();
      const changed = initial.replace(row('a', 10), row('a', 90));
      if (kind === 'replace') {
        fs.writeFileSync(file + '.new', changed);
        fs.utimesSync(file + '.new', 1700000000, 1700000000);
        fs.renameSync(file + '.new', file);
      } else if (kind === 'truncate')
        fs.writeFileSync(file, header + row('a', 50));
      else if (kind === 'rewrite')
        fs.writeFileSync(file, changed + row('b', 1));
      else if (kind === 'fork')
        fs.appendFileSync(
          file,
          JSON.stringify({ ...session, forkedFrom: 'parent' }) + '\n',
        );
      else if (kind === 'partial')
        fs.appendFileSync(file, row('b', 20).trimEnd());
      else fs.appendFileSync(file, row('b', 20, 0.1));
      const actual = await load();
      expect(wire()).toContain('"status":"ok"');
      expect(actual).toHaveLength(1);
      _resetReplayCacheForTest();
      vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '1');
      expect(actual).toEqual(await load());
    },
  );
  it('keeps a files-stdin checkpoint usable after switching to native discovery', async () => {
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '9999');
    fs.writeFileSync(file, header + row('a', 10));
    const firstWire = trace();
    const first = await load(true);
    expect(first[0]?.requestExecutionIds).toBeUndefined();
    // Both modes emit "type":"file"; only native discovery adds "discovered".
    expect(firstWire()).not.toContain('"discovered"');
    resetUsageScannerForTesting();
    _resetReplayCacheForTest();
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '0');
    const wire = trace();
    const open = vi.spyOn(fs.promises, 'open');
    expect(await load(true)).toEqual(first);
    expect(wire()).toContain('"st":"unchanged"');
    expect(open.mock.calls.some(([p]) => p === file)).toBe(false);
  });
  it.each(['0', '9999'])(
    'respects execution-ID mode changes at discovery threshold %s',
    async (threshold) => {
      vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', threshold);
      fs.writeFileSync(file, header + row('a', 10));
      const full = await load(false);
      expect(full[0]?.requestExecutionIds).toEqual(['a']);
      _resetReplayCacheForTest();
      const omitted = await load(true);
      expect(omitted[0]?.models['m']?.totalTokens).toBe(11);
      expect(omitted[0]?.requestExecutionIds).toBeUndefined();
      expect(omitted[0]?.successfulRequestExecutionIds).toBeUndefined();
      _resetReplayCacheForTest();
      expect(await load(false)).toEqual(full);
    },
  );
  it('retains forced IDs without rescanning duplicate session paths', async () => {
    const other = path.join(root, 'projects', 'other', 'chats', 's.jsonl');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(file, header + row('a', 10));
    fs.writeFileSync(other, header + row('b', 20));
    const first = await load(true);
    expect(first[0]?.requestExecutionIds?.length).toBeGreaterThan(0);
    _resetReplayCacheForTest();
    const wire = trace();
    expect(await load(true)).toEqual(first);
    expect(wire().match(/"st":"unchanged"/g)).toHaveLength(2);
    fs.unlinkSync(other);
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_BYTES', '262144');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '16');
    _resetReplayCacheForTest();
    const [remaining] = await load(true);
    expect(remaining?.models['m']?.totalTokens).toBe(11);
    expect(remaining?.requestExecutionIds).toBeUndefined();
  });
  it('isolates returned replay rows on both cold and warm reads', async () => {
    fs.writeFileSync(file, header + row('a', 10));
    for (const n of [42, 84]) {
      const [record] = await load();
      expect(record!.models['m']!.totalTokens).toBe(11);
      record!.models['m']!.totalTokens = n;
    }
    expect((await load())[0]!.models['m']!.totalTokens).toBe(11);
  });
  it('ignores a damaged checkpoint and honors the disk opt-out', async () => {
    fs.writeFileSync(file, header + row('a', 10));
    await load();
    fs.writeFileSync(
      cache,
      fs
        .readFileSync(cache, 'utf8')
        .replace('"inputTokens":10', '"inputTokens":99'),
    );
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
    expect(fs.existsSync(cache)).toBe(false);
    // Rebuild a valid checkpoint, then opt out: the reader must refuse it
    // while leaving the file in place, not merely observe an absent file.
    _resetReplayCacheForTest();
    await load();
    expect(fs.existsSync(cache)).toBe(true);
    vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '1');
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
    expect(fs.existsSync(cache)).toBe(true);
    _resetReplayCacheForTest();
    expect((await load())[0]?.models['m']?.inputTokens).toBe(10);
  });
});
it('keeps blank timestamps and drops IDs only above 10,000 distinct IDs', () => {
  const prefix: RustUsageTranscriptData = {
    ...session,
    headerTimestamp: session.timestamp,
    endTimestamp: session.timestamp,
    lastTsFallback: session.timestamp,
    hasEvents: true,
    hasUnreadableTime: false,
    maxObservedTime: 1,
    firstEventTime: 1,
    latestEventTime: 1,
    models: [],
    toolTotalCalls: 0,
    toolTotalSuccess: 0,
    toolTotalFail: 0,
    toolsByName: [],
    linesAdded: 0,
    linesRemoved: 0,
    requestExecutionIds: Array.from({ length: 10000 }, (_, i) => String(i)),
    floatInputAbs: 0,
  };
  const tail = {
    ...prefix,
    hasRows: false,
    endTimestamp: null,
    lastTsFallback: null,
    requestExecutionIds: ['0'],
    deltaFloatInputAbs: 0,
  };
  const same = mergeRustUsageDelta(prefix, tail);
  expect(same?.requestExecutionIds).toHaveLength(10000);
  expect(same?.endTimestamp).toBe(session.timestamp);
  const over = mergeRustUsageDelta(prefix, {
    ...tail,
    hasRows: true,
    requestExecutionIds: ['new'],
  });
  expect(over?.execIdsOverflowed).toBe(true);
  expect(over?.requestExecutionIds).toBeUndefined();
  expect(over?.endTimestamp).toBeNull();
  expect(over?.lastTsFallback).toBe(session.timestamp);
});
it.skipIf(process.platform === 'win32')(
  'rejects symlinks, FIFO and directories without altering targets',
  async () => {
    const dir = getUsageSummaryCacheDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const victim = path.join(root, 'victim');
    fs.writeFileSync(victim, 'untouched');
    const refuse = async () => {
      expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
      expect(
        await writePersistedUsageSummaryCache(root, new Map(), { force: true }),
      ).toBe(false);
    };
    fs.symlinkSync(victim, cache);
    await refuse();
    expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
    fs.unlinkSync(cache);
    fs.mkdirSync(cache);
    await refuse();
    fs.rmdirSync(cache);
    expect(spawnSync('mkfifo', [cache]).status).toBe(0);
    await refuse();
    fs.unlinkSync(cache);
    fs.rmdirSync(dir);
    fs.symlinkSync(root, dir);
    await refuse();
    expect(fs.existsSync(path.join(root, path.basename(cache)))).toBe(false);
  },
);
it.skipIf(!native || process.platform === 'win32')(
  'refuses a checkpoint another link or a wider mode could rewrite',
  async () => {
    fs.writeFileSync(file, header + row('a', 10));
    await load();
    const payload = fs.readFileSync(cache);
    // A second hard link lets an outsider replace the bytes through a path the
    // cache directory guard never inspects, so nlink alone must disqualify it.
    const alias = path.join(root, 'alias.json');
    fs.linkSync(cache, alias);
    expect(fs.statSync(cache).nlink).toBe(2);
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
    fs.unlinkSync(alias);
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(1);
    // Group/other write or read access means the snapshot is no longer private.
    for (const mode of [0o644, 0o666, 0o606]) {
      fs.chmodSync(cache, mode);
      expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
    }
    fs.writeFileSync(cache, payload);
    fs.chmodSync(cache, 0o600);
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(1);
  },
);
it.skipIf(!native)(
  'ignores checkpoint keys outside this runtime root',
  async () => {
    fs.writeFileSync(file, header + row('a', 10));
    await load();
    const lines = fs.readFileSync(cache, 'utf8').slice(65).split('\n');
    const [goodKey, entry] = JSON.parse(lines[1]!);
    const foreign = JSON.stringify(['/etc/passwd', entry]);
    // Built by concatenation so path.resolve(key) !== key is actually reached;
    // path.join would normalise the traversal away before the reader sees it.
    const traversal = JSON.stringify([
      root + '/projects/p/chats/../../evil.jsonl',
      entry,
    ]);
    const mismatched = JSON.stringify([
      goodKey + '.mismatch',
      { ...entry, projectKey: 'someone-else\u0000/other' },
    ]);
    // Reach the fp* stamp-consistency block: without a disagreeing stamp no
    // row in this payload gets past the earlier arms.
    expect(entry.rawRustData?.prefixFingerprint).toBeDefined();
    const staleStamp = JSON.stringify([
      goodKey + '.stale-stamp',
      {
        ...entry,
        rawRustData: { ...entry.rawRustData, fpSize: entry.size - 1 },
      },
    ]);
    const payload = [
      lines[0],
      foreign,
      traversal,
      mismatched,
      staleStamp,
      lines[1],
    ].join('\n');
    fs.writeFileSync(
      cache,
      `${createHash('sha256').update(payload).digest('hex')}\n${payload}`,
      { mode: 0o600 },
    );
    const loaded = await readPersistedUsageSummaryCache(root);
    expect([...loaded.keys()]).toEqual([goodKey]);
  },
);
it.skipIf(!native)(
  'keeps wide-window checkpoints when a narrower window is queried',
  async () => {
    const other = path.join(root, 'projects', 'p', 'chats', 'aged.jsonl');
    fs.writeFileSync(file, header + row('a', 10));
    fs.writeFileSync(
      other,
      header.replaceAll('"s"', '"aged"') +
        row('b', 20).replaceAll('"s"', '"aged"'),
    );
    const past = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(other, past, past);
    const wide = await load();
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(2);
    _resetReplayCacheForTest();
    await loadUsageHistoryWithLive({
      qwenHomeDir: root,
      sinceMs: Date.now() - 86_400_000,
    });
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(2);
    _resetReplayCacheForTest();
    expect(await load()).toEqual(wide);
  },
);
it('bounds the serialized cache and rejects unsafe siblings', async () => {
  setUsageSummaryCacheLimitsForTest({ maxEntries: 3, maxEntryBytes: 1024 });
  const entries = new Map<string, PersistedUsageSummaryCacheEntry>();
  for (let i = 0; i < 5; i++)
    entries.set(file + i, {
      size: 1,
      dev: '1',
      ino: '2',
      mtimeMs: i,
      summarized: null,
    });
  entries.set(file + 'huge', {
    size: 3,
    dev: '1',
    ino: '2',
    mtimeMs: 8,
    summarized: null,
    projectKey: 'x'.repeat(2000),
  });
  expect(
    await writePersistedUsageSummaryCache(root, entries, { force: true }),
  ).toBe(true);
  setUsageSummaryCacheLimitsForTest();
  expect([...(await readPersistedUsageSummaryCache(root)).keys()]).toEqual([
    file + '4',
    file + '3',
    file + '2',
  ]);
  const dir = getUsageSummaryCacheDir(root);
  const obsolete = path.join(dir, 'usage-summary.v1.json');
  const freshTmp = path.join(
    dir,
    'usage-summary.v2.tmp.11111111-1111-4111-8111-111111111111',
  );
  const agedTmp = path.join(
    dir,
    'usage-summary.v2.tmp.22222222-2222-4222-8222-222222222222',
  );
  const unrelated = path.join(dir, 'unrelated.txt');
  for (const f of [obsolete, freshTmp, agedTmp, unrelated])
    fs.writeFileSync(f, 'x');
  const aged = new Date(Date.now() - 600_000);
  fs.utimesSync(agedTmp, aged, aged);
  expect(
    await writePersistedUsageSummaryCache(root, entries, { force: true }),
  ).toBe(true);
  expect(fs.existsSync(obsolete)).toBe(false);
  expect(fs.existsSync(agedTmp)).toBe(false);
  expect(fs.existsSync(freshTmp)).toBe(true);
  expect(fs.existsSync(unrelated)).toBe(true);
});
it('reuses parsed history until mutation, recovers glued lines and retries open failures', async () => {
  const history = path.join(root, 'usage_record.jsonl');
  const record = (sessionId: string) =>
    JSON.stringify({
      version: 1,
      sessionId,
      project: '/p',
      timestamp: 1,
      startTime: 1,
    });
  fs.writeFileSync(history, record('one') + record('two') + '\n{bad\n');
  const open = fs.promises.open;
  let reads = 0;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const create = handle.createReadStream.bind(handle);
    handle.createReadStream = (opts) => {
      reads++;
      return create(opts);
    };
    return handle;
  });
  const ids = async () =>
    (await loadPersistedUsageHistory(root)).map((r) => r.sessionId);
  const first = await loadPersistedUsageHistory(root);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first[0])).toBe(true);
  expect(() => {
    first[0]!.sessionId = 'mutated cold result';
  }).toThrow(TypeError);
  expect(await ids()).toEqual(['one', 'two']);
  const second = await loadPersistedUsageHistory(root);
  // Warm reads share the frozen rows instead of paying an O(rows) deep clone.
  expect(second).toBe(first);
  expect(() => {
    second[0]!.sessionId = 'mutated warm result';
  }).toThrow(TypeError);
  expect(await ids()).toEqual(['one', 'two']);
  expect(reads).toBe(1);
  fs.appendFileSync(history, record('three') + '\n');
  expect(await ids()).toEqual(['one', 'two', 'three']);
  expect(reads).toBe(2);
  vi.mocked(fs.promises.open).mockRejectedValueOnce(new Error('transient'));
  expect(await ids()).toEqual([]);
  expect(await ids()).toEqual(['one', 'two', 'three']);
  expect(reads).toBe(3);
});

it('keeps each stamp gate tolerance separate while sharing one field rule', () => {
  const base: UsageFileStamp = {
    size: 10,
    dev: '7',
    ino: '9',
    mtimeSecs: 5,
    mtimeNanos: 123_456_789,
    mtimeMs: 5123.456789,
    ctimeNs: '5123456789',
  };
  const policies = [
    DISK_HYDRATION_STAMP_POLICY,
    RUST_CHECKPOINT_STAMP_POLICY,
    REPLAY_STAMP_POLICY,
  ];
  const matches = (
    stored: UsageFileStamp,
    current: UsageFileStamp,
  ): boolean[] =>
    policies.map((policy) => usageFileStampMatches(stored, current, policy));
  expect(matches(base, { ...base })).toEqual([true, true, true]);
  // Size is a content-version stamp for every gate.
  expect(matches(base, { ...base, size: 11 })).toEqual([false, false, false]);
  // A nanosecond difference is a real change, never rounding.
  expect(matches(base, { ...base, mtimeNanos: 123_456_790 })).toEqual([
    false,
    false,
    false,
  ]);
  expect(matches(base, { ...base, dev: '8' })).toEqual([false, false, false]);
  expect(matches(base, { ...base, ino: '8' })).toEqual([false, false, false]);
  // Unreported identity: only disk hydration insists on it.
  for (const side of ['stored', 'current'] as const) {
    const stored = side === 'stored' ? { ...base, dev: undefined } : base;
    const current = side === 'current' ? { ...base, ino: undefined } : base;
    expect(matches(stored, current)).toEqual([false, true, true]);
  }
  // ctime is compared by replay even when just one side carries it.
  expect(matches(base, { ...base, ctimeNs: undefined })).toEqual([
    true,
    true,
    false,
  ]);
  expect(matches(base, { ...base, ctimeNs: '5123456790' })).toEqual([
    true,
    true,
    false,
  ]);
  // Missing native mtime: disk refuses, replay wants exact ms, the Rust
  // checkpoint tolerates only the rounding of a derived stamp.
  const msOnly = { ...base, mtimeSecs: undefined, mtimeNanos: undefined };
  expect(matches(base, msOnly)).toEqual([false, true, true]);
  expect(matches(base, { ...msOnly, mtimeMs: base.mtimeMs! + 0.5 })).toEqual([
    false,
    true,
    false,
  ]);
  expect(matches(base, { ...msOnly, mtimeMs: base.mtimeMs! + 1 })).toEqual([
    false,
    false,
    false,
  ]);
  expect(matches(msOnly, { ...msOnly, mtimeMs: base.mtimeMs! + 0.5 })).toEqual([
    false,
    true,
    false,
  ]);
  // The real Rust-checkpoint shape: integer parts only, no measured ms. Replay
  // never sees it, so only the checkpoint gate can use the rounding tolerance.
  const checkpoint: UsageFileStamp = {
    size: base.size,
    dev: base.dev,
    ino: base.ino,
    mtimeSecs: base.mtimeSecs,
    mtimeNanos: base.mtimeNanos,
  };
  expect(matches(checkpoint, msOnly)).toEqual([false, true, false]);
  expect(
    matches(checkpoint, { ...msOnly, mtimeMs: base.mtimeMs! + 0.5 }),
  ).toEqual([false, true, false]);
  expect(
    matches(checkpoint, { ...msOnly, mtimeMs: base.mtimeMs! + 1 }),
  ).toEqual([false, false, false]);
});

/** One entry whose serialized line spans many streaming chunks. */
function wideEntry(pad: string): Map<string, PersistedUsageSummaryCacheEntry> {
  return new Map([
    [
      file,
      {
        size: 1,
        dev: '1',
        ino: '2',
        mtimeMs: 1,
        summarized: null,
        projectKey: pad + '日'.repeat(360_000),
      },
    ],
  ]);
}

it('streams a multi-chunk snapshot without splitting characters or blocking timers', async () => {
  // Three paddings guarantee that at least one run of 3-byte characters
  // straddles the chunk boundary, which a per-chunk decode would corrupt.
  for (const pad of ['', 'x', 'xx']) {
    const entries = wideEntry(pad);
    expect(
      await writePersistedUsageSummaryCache(root, entries, { force: true }),
    ).toBe(true);
    expect(fs.statSync(cache).size).toBeGreaterThan(1024 * 1024);
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
    }, 1);
    const loaded = await readPersistedUsageSummaryCache(root);
    clearInterval(timer);
    expect([...loaded.keys()]).toEqual([file]);
    expect(loaded.get(file)?.projectKey).toBe(pad + '日'.repeat(360_000));
    // A synchronous read + hash + validate pass could not let a timer run.
    expect(ticks).toBeGreaterThan(0);
  }
});

it('discards a streamed snapshot whose trailing checksum no longer matches', async () => {
  expect(
    await writePersistedUsageSummaryCache(root, wideEntry(''), { force: true }),
  ).toBe(true);
  const fd = fs.openSync(cache, 'r+');
  fs.writeSync(fd, Buffer.from('z'), 0, 1, 700_000);
  fs.closeSync(fd);
  expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
  expect(fs.existsSync(cache)).toBe(false);
});

it('keeps a snapshot truncated under it mid-read rather than deleting it', async () => {
  expect(
    await writePersistedUsageSummaryCache(root, wideEntry(''), { force: true }),
  ).toBe(true);
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('usage-summary.v2.json')) {
      const read = handle.read.bind(handle);
      let truncated = false;
      handle.read = (async (...readArgs: Parameters<typeof read>) => {
        const result = await read(...readArgs);
        if (!truncated) {
          truncated = true;
          // A concurrent writer replaced the snapshot with a shorter one after
          // the size was sampled, so the next read runs past the new end.
          fs.truncateSync(cache, 75);
        }
        return result;
      }) as typeof handle.read;
    }
    return handle;
  });
  expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
  expect(fs.statSync(cache).size).toBe(75);
});

it('shares one cold hydration between concurrent readers', async () => {
  fs.writeFileSync(file, header + row('a', 10));
  const entries = new Map<string, PersistedUsageSummaryCacheEntry>([
    [
      file,
      {
        size: fs.statSync(file).size,
        dev: '1',
        ino: '2',
        mtimeMs: 1,
        summarized: null,
      },
    ],
  ]);
  expect(
    await writePersistedUsageSummaryCache(root, entries, { force: true }),
  ).toBe(true);
  const open = fs.promises.open;
  let cacheOpens = 0;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    if (String(args[0]).endsWith('usage-summary.v2.json')) {
      cacheOpens++;
      // Hold the first hydration open so the second reader must overlap it.
      await new Promise((resolve) => setImmediate(resolve));
    }
    return open(...args);
  });
  const [first, second] = await Promise.all([load(), load()]);
  expect(cacheOpens).toBe(1);
  expect(first).toEqual(second);
});

it('still verifies the whole payload after the entry cap is reached', async () => {
  const entries = new Map<string, PersistedUsageSummaryCacheEntry>();
  for (let i = 0; i < 8; i++) {
    entries.set(file + i, {
      size: 1,
      dev: '1',
      ino: '2',
      mtimeMs: i,
      summarized: null,
      projectKey: '日'.repeat(120_000),
    });
  }
  expect(
    await writePersistedUsageSummaryCache(root, entries, { force: true }),
  ).toBe(true);
  // Several chunks, so the cap is reached before the final one: stopping
  // there would leave the tail unhashed.
  expect(fs.statSync(cache).size).toBeGreaterThan(2 * 1024 * 1024);
  setUsageSummaryCacheLimitsForTest({ maxEntries: 2 });
  // Stopping the read at the cap would leave the trailing checksum unverified.
  expect((await readPersistedUsageSummaryCache(root)).size).toBe(2);
  expect(fs.existsSync(cache)).toBe(true);
});

it('round-trips a header-only snapshot without treating it as corrupt', async () => {
  expect(
    await writePersistedUsageSummaryCache(root, new Map(), { force: true }),
  ).toBe(true);
  const size = fs.statSync(cache).size;
  expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
  expect(fs.statSync(cache).size).toBe(size);
});

it('does not delete a replacement snapshot when corruption is detected', async () => {
  expect(
    await writePersistedUsageSummaryCache(root, wideEntry(''), { force: true }),
  ).toBe(true);
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('usage-summary.v2.json')) {
      const read = handle.read.bind(handle);
      let swapped = false;
      handle.read = (async (...readArgs: Parameters<typeof read>) => {
        const result = await read(...readArgs);
        if (!swapped) {
          swapped = true;
          // Another process published a fresh snapshot under a new inode while
          // this reader held the old descriptor, whose tail is now damaged.
          const stale = fs.openSync(cache, 'r+');
          fs.unlinkSync(cache);
          fs.writeFileSync(cache, 'replacement', { mode: 0o600 });
          fs.writeSync(
            stale,
            Buffer.from('z'),
            0,
            1,
            fs.fstatSync(stale).size - 100,
          );
          fs.closeSync(stale);
        }
        return result;
      }) as typeof handle.read;
    }
    return handle;
  });
  expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
  expect(fs.readFileSync(cache, 'utf8')).toBe('replacement');
});

it('removes the temporary file when a streamed write fails', async () => {
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).includes('usage-summary.v2.tmp.')) {
      handle.write = (async () => {
        throw new Error('disk full');
      }) as typeof handle.write;
    }
    return handle;
  });
  expect(
    await writePersistedUsageSummaryCache(root, wideEntry(''), { force: true }),
  ).toBe(false);
  expect(fs.existsSync(cache)).toBe(false);
  expect(
    fs
      .readdirSync(getUsageSummaryCacheDir(root))
      .filter((name) => name.includes('.tmp.')),
  ).toEqual([]);
});

it('completes a snapshot whose handle writes are short', async () => {
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).includes('usage-summary.v2.tmp.')) {
      const write = handle.write.bind(handle) as (
        data: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) => Promise<{ bytesWritten: number; buffer: Buffer }>;
      // A single write syscall may transfer less than requested; the caller
      // must keep going or the recorded digest describes bytes never written.
      handle.write = (async (
        data: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) =>
        write(
          data,
          offset,
          Math.min(length, 4096),
          position,
        )) as unknown as typeof handle.write;
    }
    return handle;
  });
  expect(
    await writePersistedUsageSummaryCache(root, wideEntry(''), { force: true }),
  ).toBe(true);
  const loaded = await readPersistedUsageSummaryCache(root);
  expect([...loaded.keys()]).toEqual([file]);
  expect(loaded.get(file)?.projectKey).toBe('日'.repeat(360_000));
});

it('accumulates appended tool, model and file-line statistics into the prefix', () => {
  const model = (
    name: string,
    requests: number,
    input: number,
    output: number,
    latency: number,
  ) => ({
    name,
    requests,
    errors: 0,
    inputTokens: input,
    outputTokens: output,
    cachedTokens: 0,
    thoughtsTokens: 0,
    totalTokens: input + output,
    totalLatencyMs: latency,
    errorLatencyMs: 0,
  });
  const tool = (
    name: string,
    count: number,
    success: number,
    fail: number,
    duration: number,
  ) => ({ name, count, success, fail, totalDurationMs: duration });
  const base = {
    ...session,
    headerTimestamp: session.timestamp,
    endTimestamp: session.timestamp,
    lastTsFallback: null,
    hasEvents: true,
    hasUnreadableTime: false,
    maxObservedTime: 10,
    firstEventTime: 5,
    latestEventTime: 10,
    floatInputAbs: 120,
  };
  const prefix: RustUsageTranscriptData = {
    ...base,
    models: [model('m-a', 2, 100, 20, 40)],
    toolTotalCalls: 3,
    toolTotalSuccess: 2,
    toolTotalFail: 1,
    toolsByName: [tool('read_file', 2, 2, 0, 10), tool('edit', 1, 0, 1, 5)],
    linesAdded: 7,
    linesRemoved: 2,
  };
  const merged = mergeRustUsageDelta(prefix, {
    ...base,
    hasRows: true,
    endTimestamp: '2026-01-01T00:01:00.000Z',
    maxObservedTime: 20,
    firstEventTime: 15,
    latestEventTime: 20,
    models: [model('m-a', 1, 50, 5, 20), model('m-b', 1, 30, 3, 10)],
    toolTotalCalls: 2,
    toolTotalSuccess: 1,
    toolTotalFail: 1,
    toolsByName: [tool('edit', 1, 1, 0, 7), tool('write_file', 1, 0, 1, 3)],
    linesAdded: 4,
    linesRemoved: 1,
    deltaFloatInputAbs: 88,
  });
  expect(merged).not.toBeNull();
  // An existing tool accumulates, a new tool appears, an untouched one survives.
  expect(merged!.toolsByName).toEqual([
    tool('read_file', 2, 2, 0, 10),
    tool('edit', 2, 1, 1, 12),
    tool('write_file', 1, 0, 1, 3),
  ]);
  expect(merged!.toolTotalCalls).toBe(5);
  expect(merged!.toolTotalSuccess).toBe(3);
  expect(merged!.toolTotalFail).toBe(2);
  expect(merged!.linesAdded).toBe(11);
  expect(merged!.linesRemoved).toBe(3);
  expect(merged!.models.map((m) => m.name)).toEqual(['m-a', 'm-b']);
  expect(merged!.models[0]!.requests).toBe(3);
  expect(merged!.models[0]!.totalTokens).toBe(175);
  expect(merged!.models[1]!.totalTokens).toBe(33);
  expect(merged!.floatInputAbs).toBe(208);
  expect(merged!.endTimestamp).toBe('2026-01-01T00:01:00.000Z');
});
it.skipIf(process.platform === 'win32')(
  'reads a symlinked authoritative ledger the way its writer opens it',
  async () => {
    const target = path.join(root, 'real-usage_record.jsonl');
    const record = (id: string) =>
      JSON.stringify({
        version: 1,
        sessionId: id,
        project: '/p',
        timestamp: 1,
        startTime: 1,
      }) + '\n';
    fs.writeFileSync(target, record('old-sess'));
    const ledger = path.join(root, 'usage_record.jsonl');
    fs.symlinkSync(target, ledger);
    const before = fs.statSync(target).size;
    const first = await loadUsageHistory();
    expect(first.map((r) => r.sessionId)).toContain('old-sess');
    await loadUsageHistory();
    // A read policy stricter than the writer's would report zero history and
    // append a rebuilt duplicate on every load.
    expect(fs.statSync(target).size).toBe(before);
    expect(fs.readFileSync(target, 'utf8').trim().split('\n')).toHaveLength(1);
  },
);

it('logs the path when the authoritative ledger cannot be opened', async () => {
  const ledger = path.join(root, 'usage_record.jsonl');
  fs.writeFileSync(
    ledger,
    JSON.stringify({
      version: 1,
      sessionId: 'x',
      project: '/p',
      timestamp: 1,
      startTime: 1,
    }) + '\n',
  );
  const open = fs.promises.open;
  let refused = true;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    if (refused && String(args[0]) === ledger) {
      refused = false;
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return open(...args);
  });
  expect(await loadPersistedUsageHistory(root)).toEqual([]);
  expect(
    usageDebugLines.some(
      (line) =>
        line.includes('loadPersistedUsageHistoryCached') &&
        line.includes(ledger) &&
        line.includes('EACCES'),
    ),
  ).toBe(true);
  expect((await loadPersistedUsageHistory(root)).length).toBe(1);
});

it('does not retain an oversized parsed ledger', async () => {
  const ledger = path.join(root, 'usage_record.jsonl');
  const ledgerRow = (i: number) =>
    JSON.stringify({
      version: 1,
      sessionId: 's' + i,
      project: '/p',
      timestamp: 1,
      startTime: 1,
    }) + '\n';
  fs.writeFileSync(ledger, ledgerRow(0) + ledgerRow(1) + ledgerRow(2));
  setUsageSummaryCacheLimitsForTest({ maxEntries: 2 });
  const first = await loadPersistedUsageHistory(root);
  expect(first).toHaveLength(3);
  const second = await loadPersistedUsageHistory(root);
  expect(second).toHaveLength(3);
  // Above the cap the loader keeps read-and-release instead of pinning the
  // whole append-only ledger for the process lifetime.
  expect(second).not.toBe(first);
});

it.skipIf(!native)(
  'keeps a compact checkpoint that carries post-run API events',
  async () => {
    fs.writeFileSync(file, header + row('a', 10));
    expect((await load()).length).toBe(1);
    const written = await readPersistedUsageSummaryCache(root);
    const entry = written.get(file);
    // Only a compact entry persists rawRustData, so the fixture must start
    // from one rather than from a summarized-only stub.
    expect(entry?.rawRustData).toBeDefined();
    const withPostRun: PersistedUsageSummaryCacheEntry = {
      ...entry!,
      rawRustData: {
        ...entry!.rawRustData!,
        postRunApiEvents: [
          {
            isError: false,
            executionId: 'post-1',
            effectiveTime: 2,
            model: 'm',
            durationMs: 5,
            inputTokens: 7,
            outputTokens: 3,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 10,
          },
        ],
      },
    };
    expect(
      await writePersistedUsageSummaryCache(
        root,
        new Map([[file, withPostRun]]),
        { force: true },
      ),
    ).toBe(true);
    const loaded = await readPersistedUsageSummaryCache(root);
    expect(loaded.size).toBe(1);
    expect(loaded.get(file)?.rawRustData?.postRunApiEvents).toHaveLength(1);
  },
);
it.skipIf(!native)(
  'keeps the persisted entry of a transcript whose stat failed',
  async () => {
    // Force JS discovery: the native helper stats inside Rust, so only this
    // path's failure branch is reachable from a stat mock.
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '999');
    fs.writeFileSync(file, header + row('a', 10));
    expect((await load()).length).toBe(1);
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(1);
    _resetReplayCacheForTest();
    const stat = fs.promises.stat;
    vi.spyOn(fs.promises, 'stat').mockImplementation(((
      p: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (String(p) === file) {
        return Promise.reject(
          Object.assign(new Error('denied'), { code: 'EACCES' }),
        );
      }
      return stat(p, options as never);
    }) as typeof fs.promises.stat);
    await load();
    // A transient stat failure is not a deletion; the resume state must survive.
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(1);
  },
);
it.skipIf(!native)(
  'keeps the resume fingerprint when a transcript grows after the discovery stat',
  async () => {
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '999');
    fs.writeFileSync(file, header + row('a', 10));
    expect((await load()).length).toBe(1);
    // Discovery observes an intermediate size: newer than the checkpoint, so
    // it is not a hit, but older than the EOF Rust will actually read.
    fs.appendFileSync(file, row('b', 20));
    const stale = await fs.promises.stat(file, { bigint: true });
    fs.appendFileSync(file, row('c', 30));
    const stat = fs.promises.stat;
    let servedStale = false;
    vi.spyOn(fs.promises, 'stat').mockImplementation(((
      p: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (String(p) === file && !servedStale) {
        servedStale = true;
        return Promise.resolve(stale);
      }
      return stat(p, options as never);
    }) as typeof fs.promises.stat);
    _resetReplayCacheForTest();
    await load();
    vi.restoreAllMocks();

    const entry = (await readPersistedUsageSummaryCache(root)).get(file);
    expect(entry?.size).toBe(fs.statSync(file).size);
    expect(entry?.rawRustData?.prefixFingerprint).toBeDefined();

    // Identity and fingerprint came from one observation, so the next append
    // resumes instead of re-reading the whole transcript.
    _resetReplayCacheForTest();
    fs.appendFileSync(file, row('d', 40));
    const wire = trace();
    await load();
    expect(wire()).toMatch(/"deltaFloatAbs"/);
  },
);
it('leaves a corrupt snapshot alone when its stamps moved under the read', async () => {
  expect(
    await writePersistedUsageSummaryCache(root, wideEntry(''), { force: true }),
  ).toBe(true);
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('usage-summary.v2.json')) {
      const read = handle.read.bind(handle);
      let touched = false;
      handle.read = (async (...readArgs: Parameters<typeof read>) => {
        const result = await read(...readArgs);
        if (!touched) {
          touched = true;
          // Same inode, but a concurrent writer damaged the tail and appended:
          // the checksum fails while the content stamps have moved on.
          const w = fs.openSync(cache, 'r+');
          fs.writeSync(w, Buffer.from('z'), 0, 1, fs.fstatSync(w).size - 100);
          fs.closeSync(w);
          fs.appendFileSync(cache, '\n');
        }
        return result;
      }) as typeof handle.read;
    }
    return handle;
  });
  const sizeBefore = fs.statSync(cache).size;
  expect((await readPersistedUsageSummaryCache(root)).size).toBe(0);
  expect(fs.existsSync(cache)).toBe(true);
  // Only the injected append changed it; the reader left the file alone.
  expect(fs.statSync(cache).size).toBe(sizeBefore + 1);
});
it.skipIf(process.platform === 'win32')(
  'logs the no-follow refusal when the ledger is a symlink',
  async () => {
    const target = path.join(root, 'real-usage_record.jsonl');
    fs.writeFileSync(
      target,
      JSON.stringify({
        version: 1,
        sessionId: 'old-sess',
        project: '/p',
        timestamp: 1,
        startTime: 1,
      }) + '\n',
    );
    const ledger = path.join(root, 'usage_record.jsonl');
    fs.symlinkSync(target, ledger);
    expect((await loadPersistedUsageHistory(root)).length).toBe(1);
    // The generic EACCES catch is a different line; this pins the refusal one.
    expect(
      usageDebugLines.some(
        (line) =>
          line.includes('refused a no-follow open') && line.includes(ledger),
      ),
    ).toBe(true);
  },
);

it('logs a non-regular file at the ledger path instead of staying silent', async () => {
  const ledger = path.join(root, 'usage_record.jsonl');
  fs.mkdirSync(ledger);
  expect(await loadPersistedUsageHistory(root)).toEqual([]);
  expect(
    usageDebugLines.some(
      (line) => line.includes('is not a regular file') && line.includes(ledger),
    ),
  ).toBe(true);
});

function stubNativeDiscovery(
  frames: Array<Record<string, unknown>>,
): () => number {
  let calls = 0;
  setUsageScannerSpawnForTesting(((
    cmd: string,
    args: string[],
    options: Parameters<typeof spawn>[2],
  ) => {
    if (!args.includes('--projects-dir')) return spawn(cmd, args, options);
    calls += 1;
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      for (const frame of frames) {
        child.stdout.write(`${JSON.stringify(frame)}\n`);
      }
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  }) as unknown as typeof spawn);
  return () => calls;
}

it.skipIf(!native)(
  'keeps the persisted entry when native discovery reports stat_err',
  async () => {
    fs.writeFileSync(file, header + row('a', 10));
    expect((await load()).length).toBe(1);
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(1);
    _resetReplayCacheForTest();
    const calls = stubNativeDiscovery([
      { type: 'header', version: 1 },
      {
        type: 'disc',
        idx: 0,
        path: file,
        reg: true,
        st: 'stat_err',
        err: 'EACCES',
      },
      { type: 'done', discovered: 1 },
    ]);
    await load();
    expect(calls()).toBe(1);
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(1);
  },
);

it.skipIf(!native || process.platform === 'win32')(
  'persists an updated ctime after chmod so the next cold start reuses the snapshot',
  async () => {
    fs.writeFileSync(file, header + row('a', 10));
    expect((await load()).length).toBe(1);
    const before = fs.statSync(file, { bigint: true });
    fs.chmodSync(file, (before.mode & 0o777n) === 0o600n ? 0o644 : 0o600);
    const after = fs.statSync(file, { bigint: true });
    expect(after.ctimeNs).not.toBe(before.ctimeNs);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(after.size).toBe(before.size);

    _resetReplayCacheForTest();
    expect((await load()).length).toBe(1);
    expect((await readPersistedUsageSummaryCache(root)).get(file)?.ctime).toBe(
      after.ctimeNs.toString(),
    );

    _resetReplayCacheForTest();
    const wire = trace();
    expect((await load()).length).toBe(1);
    expect(wire()).toContain('"st":"unchanged"');
    expect(wire()).not.toContain('"status":"ok"');
  },
);

it('refuses to merge a delta whose execution-ID omission mode disagrees', () => {
  const base: RustUsageTranscriptData = {
    sessionId: 's',
    cwd: '/p',
    headerTimestamp: session.timestamp,
    endTimestamp: session.timestamp,
    lastTsFallback: null,
    hasEvents: true,
    hasUnreadableTime: false,
    maxObservedTime: 1,
    firstEventTime: 1,
    latestEventTime: 1,
    models: [],
    toolTotalCalls: 0,
    toolTotalSuccess: 0,
    toolTotalFail: 0,
    toolsByName: [],
    linesAdded: 0,
    linesRemoved: 0,
    floatInputAbs: 0,
  };
  const delta: RustUsageDeltaData = {
    hasRows: true,
    endTimestamp: session.timestamp,
    lastTsFallback: null,
    hasEvents: true,
    hasUnreadableTime: false,
    maxObservedTime: 2,
    firstEventTime: 2,
    latestEventTime: 2,
    models: [],
    toolTotalCalls: 0,
    toolTotalSuccess: 0,
    toolTotalFail: 0,
    toolsByName: [],
    linesAdded: 0,
    linesRemoved: 0,
    deltaFloatInputAbs: 0,
  };
  expect(
    mergeRustUsageDelta(
      { ...base, executionIdsOmitted: true },
      { ...delta, executionIdsOmitted: false },
    ),
  ).toBeNull();
  expect(
    mergeRustUsageDelta(
      { ...base, executionIdsOmitted: false },
      { ...delta, executionIdsOmitted: true },
    ),
  ).toBeNull();
  expect(
    mergeRustUsageDelta(
      { ...base, executionIdsOmitted: true },
      { ...delta, executionIdsOmitted: true },
    ),
  ).not.toBeNull();
});

it.skipIf(!native)(
  'retains persisted checkpoints when a chats directory cannot be read',
  async () => {
    const other = path.join(root, 'projects', 'p2', 'chats', 's2.jsonl');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(file, header + row('a', 10));
    fs.writeFileSync(
      other,
      header.replaceAll('"s"', '"s2"') + row('b', 20).replaceAll('"s"', '"s2"'),
    );
    expect((await load()).length).toBe(2);
    expect((await readPersistedUsageSummaryCache(root)).size).toBe(2);

    // JS discovery readdir error must suppress the disk prune.
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '999');
    _resetReplayCacheForTest();
    const origReaddir = fs.promises.readdir;
    const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation(((
      p: fs.PathLike,
      opts?: unknown,
    ) => {
      if (String(p) === path.dirname(other)) {
        return Promise.reject(
          Object.assign(new Error('denied'), { code: 'EACCES' }),
        );
      }
      return origReaddir(p, opts as never);
    }) as typeof fs.promises.readdir);
    await load();
    readdirSpy.mockRestore();
    expect((await readPersistedUsageSummaryCache(root)).has(other)).toBe(true);

    // Native discovery dir_err must suppress the disk prune too.
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '0');
    _resetReplayCacheForTest();
    const calls = stubNativeDiscovery([
      { type: 'header', version: 1 },
      { type: 'dir_err', dir: path.dirname(other), err: 'EACCES' },
      { type: 'done', discovered: 0 },
    ]);
    await load();
    expect(calls()).toBe(1);
    expect((await readPersistedUsageSummaryCache(root)).has(other)).toBe(true);
  },
);

it.skipIf(!native)(
  'preserves uncached cold replay order when the durable ledger covers a session',
  async () => {
    const chats = path.join(new Storage('/p', root).getProjectDir(), 'chats');
    fs.mkdirSync(chats, { recursive: true });
    const make = (sid: string) => {
      const h =
        JSON.stringify({ ...session, sessionId: sid, type: 'user' }) + '\n';
      const r = row(`${sid}-r`, 10).replaceAll(
        '"sessionId":"s"',
        `"sessionId":"${sid}"`,
      );
      fs.writeFileSync(path.join(chats, `${sid}.jsonl`), h + r);
    };
    make('s-alpha');
    make('s-beta');

    // Observe the filesystem discovery order first, then cover the first
    // session in the durable ledger so the warm shortcut would move it last.
    vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '1');
    const baseline = (await load()).map((r) => r.sessionId);
    expect(baseline).toHaveLength(2);
    const covered = baseline[0]!;
    const laterTs = Date.parse('2026-01-02T00:00:00.000Z');
    fs.writeFileSync(
      path.join(root, 'usage_record.jsonl'),
      JSON.stringify({
        version: 1,
        sessionId: covered,
        project: '/p',
        timestamp: laterTs,
        startTime: laterTs - 1000,
        durationMs: 1000,
        models: {},
        tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        files: { linesAdded: 0, linesRemoved: 0 },
      }) + '\n',
    );
    _resetReplayCacheForTest();
    const expectedOrder = (await load()).map((r) => r.sessionId);
    expect(expectedOrder).toEqual(baseline);

    vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '0');
    _resetReplayCacheForTest();
    await load();
    _resetReplayCacheForTest();
    const hydratedOrder = (await load()).map((r) => r.sessionId);
    expect(hydratedOrder).toEqual(expectedOrder);
  },
);

it.skipIf(!native)(
  'rejects malformed and prototype-polluting disk entries without zod',
  async () => {
    fs.writeFileSync(file, header + row('a', 10));
    await load();
    const lines = fs.readFileSync(cache, 'utf8').slice(65).split('\n');
    const [goodKey, entry] = JSON.parse(lines[1]!);
    const badExtra = JSON.stringify([
      goodKey + '.extra',
      { ...entry, extra: 1 },
    ]);
    const badProto = `["${goodKey}.proto",${JSON.stringify(entry).replace(
      '"name":"m"',
      '"name":"__proto__"',
    )}]`;
    const summarizedBase = {
      size: 1,
      mtimeMs: entry.mtimeMs,
      dev: entry.dev,
      ino: entry.ino,
      lastAccessedAt: entry.lastAccessedAt,
      summarized: null,
    };
    const goodSummarized = JSON.stringify([goodKey + '.sumok', summarizedBase]);
    const badSize = JSON.stringify([
      goodKey + '.size',
      { ...summarizedBase, size: 1.5 },
    ]);
    const badDev = JSON.stringify([goodKey + '.dev', { ...entry, dev: 'abc' }]);
    const badFp = JSON.stringify([
      goodKey + '.fp',
      {
        ...entry,
        rawRustData: { ...entry.rawRustData, prefixFingerprint: 'not-hex' },
      },
    ]);
    const badSeen = JSON.stringify([
      goodKey + '.seen',
      {
        ...entry,
        rawRustData: { ...entry.rawRustData, seenExecIdEvents: 10_001 },
      },
    ]);
    const payload = [
      lines[0],
      badExtra,
      badProto,
      goodSummarized,
      badSize,
      badDev,
      badFp,
      badSeen,
      lines[1],
    ].join('\n');
    fs.writeFileSync(
      cache,
      `${createHash('sha256').update(payload).digest('hex')}\n${payload}`,
      { mode: 0o600 },
    );
    const loaded = await readPersistedUsageSummaryCache(root);
    expect([...loaded.keys()]).toEqual([goodKey + '.sumok', goodKey]);
  },
);

it.skipIf(!native)(
  'resumes a single small append in Rust and keeps its fingerprint below the batch threshold',
  async () => {
    // Match production defaults: 20 transcripts clear the 16-file initial batch
    // gate so every file earns a Rust checkpoint, yet stay below the 32-entry
    // native-discovery threshold. A later 1-file small append then has
    // candidates.length=1 < 16 and totalBytes < 1 MiB, so only bypassing the
    // threshold when incrementalBase is present keeps delta resume alive.
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '32');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '16');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_BYTES', String(1024 * 1024));
    const chats = path.dirname(file);
    const files: string[] = [];
    for (let i = 0; i < 20; i++) {
      const sid = `s${i}`;
      const p = path.join(chats, `${sid}.jsonl`);
      fs.writeFileSync(
        p,
        header.replaceAll('"s"', `"${sid}"`) +
          row(`a${i}`, 10).replaceAll('"s"', `"${sid}"`),
      );
      files.push(p);
    }
    expect((await load()).length).toBe(20);
    const beforeEntry = (await readPersistedUsageSummaryCache(root)).get(
      files[0]!,
    );
    expect(beforeEntry?.rawRustData?.prefixFingerprint).toBeDefined();
    const fpBefore = beforeEntry!.rawRustData!.fpSize!;

    fs.appendFileSync(files[0]!, row('extra', 25).replaceAll('"s"', '"s0"'));
    _resetReplayCacheForTest();
    const wire = trace();
    const after = await load();
    expect(after.length).toBe(20);
    expect(wire()).toContain('"status":"delta"');
    const afterEntry = (await readPersistedUsageSummaryCache(root)).get(
      files[0]!,
    );
    expect(afterEntry?.rawRustData?.prefixFingerprint).toBeDefined();
    expect(afterEntry!.rawRustData!.fpSize!).toBeGreaterThan(fpBefore);
  },
);
