/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  _flushPendingUsageSummaryCacheWritesForTest,
  _resetReplayCacheForTest,
  loadPersistedUsageHistory,
  loadUsageHistoryWithLive,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import {
  readPersistedUsageSummaryCache,
  setUsageSummaryCacheLimitsForTest,
} from './usage-summary-cache.js';
import {
  appendUsageRecordsLockedSync,
  pruneZombieSummaryCacheEntries,
} from './usage-record-incremental-cache.js';

function makeUsageRecord(sessionId: string, tokens = 100): UsageSummaryRecord {
  return {
    version: 1,
    sessionId,
    timestamp: Date.parse('2026-12-18T10:00:00.000Z'),
    startTime: Date.parse('2026-12-18T09:59:00.000Z'),
    project: '/tmp/proj',
    durationMs: 60_000,
    models: {
      'qwen-max': {
        requests: 1,
        inputTokens: tokens,
        outputTokens: 10,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: tokens + 10,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
    runScoped: true,
  };
}

describe('usage_record.jsonl incremental cache & zombie cleanup', () => {
  let root: string;
  let origHome: string | undefined;
  let origRuntime: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-usage-record-inc-'));
    origHome = process.env['QWEN_HOME'];
    origRuntime = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_HOME'] = root;
    process.env['QWEN_RUNTIME_DIR'] = root;
    Storage.setRuntimeBaseDir(root);
    _resetReplayCacheForTest();
    setUsageSummaryCacheLimitsForTest();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    _resetReplayCacheForTest();
    setUsageSummaryCacheLimitsForTest();
    if (origHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = origHome;
    if (origRuntime === undefined) delete process.env['QWEN_RUNTIME_DIR'];
    else process.env['QWEN_RUNTIME_DIR'] = origRuntime;
    Storage.setRuntimeBaseDir(origRuntime);
    await rm(root, { recursive: true, force: true });
  });

  it('incrementally reads only appended tail bytes of usage_record.jsonl and tolerates malformed/glued/half lines', async () => {
    const ledger = path.join(root, 'usage_record.jsonl');
    const r1 = makeUsageRecord('s1', 100);
    const r2 = makeUsageRecord('s2', 200);
    const r3 = makeUsageRecord('s3', 300);
    const r4 = makeUsageRecord('s4', 400);
    const r4Json = JSON.stringify(r4);
    const split = Math.floor(r4Json.length / 2);

    // Seed with valid line, corrupt line, glued line, and trailing half-line.
    fs.writeFileSync(
      ledger,
      `${JSON.stringify(r1)}\n{corrupt-json-line\n${JSON.stringify(r2)}${JSON.stringify(r3)}\n${r4Json.slice(0, split)}`,
      'utf8',
    );

    const streamStarts: number[] = [];
    const origOpen = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      if (String(args[0]) === ledger) {
        const origCreate = handle.createReadStream.bind(handle);
        handle.createReadStream = (opts) => {
          streamStarts.push(
            typeof opts === 'object' && opts && 'start' in opts
              ? Number(opts.start ?? 0)
              : 0,
          );
          return origCreate(opts);
        };
      }
      return handle;
    });

    const first = await loadPersistedUsageHistory(root);
    expect(first.map((r) => r.sessionId)).toEqual(['s1', 's2', 's3']);
    expect(Object.isFrozen(first)).toBe(true);
    expect(streamStarts).toEqual([0]);

    const committedOffset = Buffer.byteLength(
      `${JSON.stringify(r1)}\n{corrupt-json-line\n${JSON.stringify(r2)}${JSON.stringify(r3)}\n`,
      'utf8',
    );

    // Complete r4 with newline and append r5.
    const r5 = makeUsageRecord('s5', 500);
    fs.appendFileSync(
      ledger,
      `${r4Json.slice(split)}\n${JSON.stringify(r5)}\n`,
      'utf8',
    );

    const second = await loadPersistedUsageHistory(root);
    expect(second.map((r) => r.sessionId)).toEqual([
      's1',
      's2',
      's3',
      's4',
      's5',
    ]);
    // Resumed strictly from the committed newline boundary rather than byte 0.
    expect(streamStarts).toEqual([0, committedOffset]);
    // Previously parsed frozen objects are reused by reference.
    expect(second[0]).toBe(first[0]);
    expect(second[2]).toBe(first[2]);

    // Unchanged read hits cache without opening any stream.
    const third = await loadPersistedUsageHistory(root);
    expect(third).toBe(second);
    expect(streamStarts).toHaveLength(2);
  });

  it('falls back to full re-read of usage_record.jsonl on truncation, inode replacement, or in-place prefix rewrite', async () => {
    const ledger = path.join(root, 'usage_record.jsonl');
    fs.writeFileSync(
      ledger,
      `${JSON.stringify(makeUsageRecord('a'))}\n${JSON.stringify(makeUsageRecord('b'))}\n`,
      'utf8',
    );
    expect(
      (await loadPersistedUsageHistory(root)).map((r) => r.sessionId),
    ).toEqual(['a', 'b']);

    // Truncate to smaller file.
    fs.writeFileSync(
      ledger,
      `${JSON.stringify(makeUsageRecord('c'))}\n`,
      'utf8',
    );
    expect(
      (await loadPersistedUsageHistory(root)).map((r) => r.sessionId),
    ).toEqual(['c']);

    // Replace inode via rename.
    const tmp = `${ledger}.new`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify(makeUsageRecord('d'))}\n${JSON.stringify(makeUsageRecord('e'))}\n`,
      'utf8',
    );
    fs.renameSync(tmp, ledger);
    expect(
      (await loadPersistedUsageHistory(root)).map((r) => r.sessionId),
    ).toEqual(['d', 'e']);

    // In-place prefix overwrite growing the file on the same inode (anchor mismatch).
    fs.writeFileSync(
      ledger,
      `${JSON.stringify(makeUsageRecord('x'))}\n${JSON.stringify(makeUsageRecord('y'))}\n${JSON.stringify(makeUsageRecord('z'))}\n`,
      'utf8',
    );
    expect(
      (await loadPersistedUsageHistory(root)).map((r) => r.sessionId),
    ).toEqual(['x', 'y', 'z']);

    // Same-size middle-byte rewrite while a trailing half-line is present (beyond head/tail anchors).
    const half = '{"version":1,"sessionId":"half';
    const mk = (midId: string) =>
      `${JSON.stringify(makeUsageRecord('head-fixed-id-1234567890'))}\n${JSON.stringify(makeUsageRecord(midId))}\n${JSON.stringify(makeUsageRecord('tail-fixed-id-1234567890-padding'))}\n${half}`;
    const v1 = mk('mid-AAA');
    const v2 = mk('mid-BBB');
    expect(Buffer.byteLength(v2)).toBe(Buffer.byteLength(v1));
    fs.writeFileSync(ledger, v1, 'utf8');
    expect(
      (await loadPersistedUsageHistory(root)).map((r) => r.sessionId),
    ).toEqual([
      'head-fixed-id-1234567890',
      'mid-AAA',
      'tail-fixed-id-1234567890-padding',
    ]);
    fs.writeFileSync(ledger, v2, 'utf8');
    const futureSec = Math.floor(Date.now() / 1000) + 10;
    await utimes(ledger, futureSec, futureSec);
    expect(
      (await loadPersistedUsageHistory(root)).map((r) => r.sessionId),
    ).toEqual([
      'head-fixed-id-1234567890',
      'mid-BBB',
      'tail-fixed-id-1234567890-padding',
    ]);
  });

  it('serializes appends with advisory lockfile and reclaims stale locks without leaving residue', async () => {
    const ledger = path.join(root, 'usage_record.jsonl');
    const lockPath = `${ledger}.lock`;

    // Plant a stale lockfile older than 5 seconds.
    fs.writeFileSync(lockPath, '', 'utf8');
    const staleSec = Math.floor(Date.now() / 1000) - 30;
    await utimes(lockPath, staleSec, staleSec);

    appendUsageRecordsLockedSync(ledger, [
      makeUsageRecord('locked-1', 11),
      makeUsageRecord('locked-2', 22),
    ]);

    expect(fs.existsSync(lockPath)).toBe(false);
    const lines = fs
      .readFileSync(ledger, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as UsageSummaryRecord);
    expect(lines.map((r) => r.sessionId)).toEqual(['locked-1', 'locked-2']);
  });

  it('prunes zombie usage-summary.v2.json entries even when another project directory lacks chats/', async () => {
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '9999');
    const now = Date.now();
    const makeTranscript = (sessionId: string) =>
      [
        JSON.stringify({
          sessionId,
          cwd: '/tmp/proj',
          type: 'user',
          timestamp: new Date(now - 5_000).toISOString(),
        }),
        JSON.stringify({
          sessionId,
          cwd: '/tmp/proj',
          type: 'system',
          subtype: 'ui_telemetry',
          timestamp: new Date(now - 1_000).toISOString(),
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': new Date(now - 1_000).toISOString(),
              model: 'qwen-max',
              duration_ms: 10,
              input_token_count: 10,
              output_token_count: 5,
              cached_content_token_count: 0,
              thoughts_token_count: 0,
              total_token_count: 15,
            },
          },
        }),
      ].join('\n') + '\n';

    const activeChats = path.join(root, 'projects', 'p-active', 'chats');
    const emptyProjectDir = path.join(root, 'projects', 'p-no-chats');
    fs.mkdirSync(activeChats, { recursive: true });
    // Project dir without a chats/ subdirectory triggers ENOENT on readdir(chatsDir).
    fs.mkdirSync(emptyProjectDir, { recursive: true });

    const keepFile = path.join(activeChats, 'keep.jsonl');
    const zombieFile = path.join(activeChats, 'zombie.jsonl');
    fs.writeFileSync(keepFile, makeTranscript('keep'), 'utf8');
    fs.writeFileSync(zombieFile, makeTranscript('zombie'), 'utf8');

    // Seed enough entries or touch cache file so writePersistedUsageSummaryCache writes on disk.
    const cacheDir = path.join(root, 'cache', 'usage-summary');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'usage-summary.v2.json'), '', 'utf8');

    await loadUsageHistoryWithLive({ qwenHomeDir: root, readAt: now });
    await _flushPendingUsageSummaryCacheWritesForTest();
    const seeded = await readPersistedUsageSummaryCache(root);
    expect(seeded.has(keepFile)).toBe(true);
    expect(seeded.has(zombieFile)).toBe(true);

    // Delete zombie transcript and reload from cold cache.
    fs.unlinkSync(zombieFile);
    _resetReplayCacheForTest();
    await loadUsageHistoryWithLive({ qwenHomeDir: root, readAt: now + 1000 });
    await _flushPendingUsageSummaryCacheWritesForTest();

    const pruned = await readPersistedUsageSummaryCache(root);
    expect(pruned.has(keepFile)).toBe(true);
    expect(pruned.has(zombieFile)).toBe(false);
  });

  it('pruneZombieSummaryCacheEntries retains entries in existing failed dirs while pruning deleted dirs and readable dirs', async () => {
    const readableDir = path.join(root, 'projects', 'p-ok', 'chats');
    const unreadableExistingDir = path.join(
      root,
      'projects',
      'p-eacces',
      'chats',
    );
    const deletedDir = path.join(root, 'projects', 'p-deleted', 'chats');
    fs.mkdirSync(readableDir, { recursive: true });
    fs.mkdirSync(unreadableExistingDir, { recursive: true });

    const livePath = path.join(readableDir, 'live.jsonl');
    const deletedInReadable = path.join(readableDir, 'gone.jsonl');
    const insideEacces = path.join(unreadableExistingDir, 'protected.jsonl');
    const insideDeletedDir = path.join(deletedDir, 'orphan.jsonl');

    const map = new Map<string, unknown>([
      [livePath, {}],
      [deletedInReadable, {}],
      [insideEacces, {}],
      [insideDeletedDir, {}],
    ]);

    const changed = await pruneZombieSummaryCacheEntries(
      map,
      new Set([livePath]),
      new Set([unreadableExistingDir, deletedDir]),
    );
    expect(changed).toBe(true);
    expect([...map.keys()].sort()).toEqual([insideEacces, livePath].sort());
  });

  it('pruneZombieSummaryCacheEntries follows symlinked chats dirs instead of treating them as missing', async () => {
    if (process.platform === 'win32') return;
    const targetDir = path.join(root, 'external-chats');
    const symlinkProjectDir = path.join(root, 'projects', 'p-symlink');
    const symlinkChatsDir = path.join(symlinkProjectDir, 'chats');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(symlinkProjectDir, { recursive: true });
    fs.symlinkSync(targetDir, symlinkChatsDir, 'dir');
    const retainedPath = path.join(symlinkChatsDir, 'secret.jsonl');

    const loopProjectDir = path.join(root, 'projects', 'p-loop');
    const loopChatsDir = path.join(loopProjectDir, 'chats');
    fs.mkdirSync(loopProjectDir, { recursive: true });
    fs.symlinkSync(loopChatsDir, loopChatsDir);
    const loopPath = path.join(loopChatsDir, 'loop.jsonl');

    const danglingProjectDir = path.join(root, 'projects', 'p-dangling');
    const danglingChatsDir = path.join(danglingProjectDir, 'chats');
    fs.mkdirSync(danglingProjectDir, { recursive: true });
    fs.symlinkSync(path.join(root, 'missing-target'), danglingChatsDir, 'dir');
    const danglingPath = path.join(danglingChatsDir, 'dangling.jsonl');

    const map = new Map<string, unknown>([
      [retainedPath, {}],
      [loopPath, {}],
      [danglingPath, {}],
    ]);

    const changed = await pruneZombieSummaryCacheEntries(
      map,
      new Set(),
      new Set([symlinkChatsDir, loopChatsDir, danglingChatsDir]),
    );
    expect(changed).toBe(true);
    expect([...map.keys()].sort()).toEqual([loopPath, retainedPath].sort());
  });
});
