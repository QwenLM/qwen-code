/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveSessionScanner } from './session-scanner.js';
import {
  resetUsageScannerForTesting,
  setUsageScannerSpawnForTesting,
  mergeRustUsageDelta,
  type RustUsageTranscriptData,
} from './usage-scanner.js';
import {
  getUsageSummaryCacheDir,
  getUsageSummaryCachePath,
  readPersistedUsageSummaryCache,
  writePersistedUsageSummaryCache,
  setUsageSummaryCacheLimitsForTest,
  type PersistedUsageSummaryCacheEntry,
} from './usage-summary-cache.js';
import {
  _resetReplayCacheForTest,
  loadUsageHistoryWithLive,
  loadPersistedUsageHistory,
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
    expect(readPersistedUsageSummaryCache(root).size).toBe(0);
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
      if (!omit) {
        _resetReplayCacheForTest();
        vi.stubEnv('QWEN_DISABLE_RUST_USAGE_SCAN', '1');
        expect(await load()).toEqual(incremental);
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
    const first = await load(true);
    expect(first[0]?.requestExecutionIds).toBeUndefined();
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
    expect(readPersistedUsageSummaryCache(root).size).toBe(0);
    expect(fs.existsSync(cache)).toBe(false);
    vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '1');
    _resetReplayCacheForTest();
    expect((await load())[0]?.models['m']?.inputTokens).toBe(10);
    expect(fs.existsSync(cache)).toBe(false);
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
  () => {
    const dir = getUsageSummaryCacheDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const victim = path.join(root, 'victim');
    fs.writeFileSync(victim, 'untouched');
    const refuse = () => {
      expect(readPersistedUsageSummaryCache(root).size).toBe(0);
      expect(
        writePersistedUsageSummaryCache(root, new Map(), { force: true }),
      ).toBe(false);
    };
    fs.symlinkSync(victim, cache);
    refuse();
    expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
    fs.unlinkSync(cache);
    fs.mkdirSync(cache);
    refuse();
    fs.rmdirSync(cache);
    expect(spawnSync('mkfifo', [cache]).status).toBe(0);
    refuse();
    fs.unlinkSync(cache);
    fs.rmdirSync(dir);
    fs.symlinkSync(root, dir);
    refuse();
    expect(fs.existsSync(path.join(root, path.basename(cache)))).toBe(false);
  },
);
it.skipIf(process.platform === 'win32')(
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
    expect(readPersistedUsageSummaryCache(root).size).toBe(0);
    fs.unlinkSync(alias);
    expect(readPersistedUsageSummaryCache(root).size).toBe(1);
    // Group/other write or read access means the snapshot is no longer private.
    for (const mode of [0o644, 0o666, 0o606]) {
      fs.chmodSync(cache, mode);
      expect(readPersistedUsageSummaryCache(root).size).toBe(0);
    }
    fs.writeFileSync(cache, payload);
    fs.chmodSync(cache, 0o600);
    expect(readPersistedUsageSummaryCache(root).size).toBe(1);
  },
);
it('ignores checkpoint keys outside this runtime root', async () => {
  fs.writeFileSync(file, header + row('a', 10));
  await load();
  const lines = fs.readFileSync(cache, 'utf8').slice(65).split('\n');
  const [goodKey, entry] = JSON.parse(lines[1]!);
  const foreign = JSON.stringify(['/etc/passwd', entry]);
  const traversal = JSON.stringify([
    path.join(root, 'projects', '..', '..', 'evil.jsonl'),
    entry,
  ]);
  const payload = [lines[0], foreign, traversal, lines[1]].join('\n');
  fs.writeFileSync(
    cache,
    `${createHash('sha256').update(payload).digest('hex')}\n${payload}`,
    { mode: 0o600 },
  );
  const loaded = readPersistedUsageSummaryCache(root);
  expect([...loaded.keys()]).toEqual([goodKey]);
});
it('keeps wide-window checkpoints when a narrower window is queried', async () => {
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
  expect(readPersistedUsageSummaryCache(root).size).toBe(2);
  _resetReplayCacheForTest();
  await loadUsageHistoryWithLive({
    qwenHomeDir: root,
    sinceMs: Date.now() - 86_400_000,
  });
  expect(readPersistedUsageSummaryCache(root).size).toBe(2);
  _resetReplayCacheForTest();
  expect(await load()).toEqual(wide);
});
it('bounds the serialized cache and rejects unsafe siblings', () => {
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
  expect(writePersistedUsageSummaryCache(root, entries, { force: true })).toBe(
    true,
  );
  setUsageSummaryCacheLimitsForTest();
  expect([...readPersistedUsageSummaryCache(root).keys()]).toEqual([
    file + '4',
    file + '3',
    file + '2',
  ]);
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
  first[0]!.sessionId = 'mutated cold result';
  expect(await ids()).toEqual(['one', 'two']);
  const second = await loadPersistedUsageHistory(root);
  second[0]!.sessionId = 'mutated warm result';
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
