/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { setDebugLogSession } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { ToolCallDecision } from '../telemetry/tool-call-decision.js';
import type { SessionMetrics } from '../telemetry/uiTelemetry.js';
import {
  _flushPendingUsageSummaryCacheWritesForTest,
  _resetReplayCacheForTest,
  loadPersistedUsageHistory,
  loadUsageHistory,
  loadUsageHistoryWithLive,
  persistSessionUsage,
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
import * as usageRecordIncrementalCache from './usage-record-incremental-cache.js';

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

// A summarizable transcript: a user turn plus an api_response telemetry event.
function buildTranscript(sessionId: string, now: number): string {
  return (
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
    ].join('\n') + '\n'
  );
}

function minimalSessionMetrics(): SessionMetrics {
  return {
    models: {
      'qwen-max': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
        tokens: {
          prompt: 100,
          candidates: 20,
          total: 120,
          cached: 0,
          thoughts: 0,
        },
        bySource: {},
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      totalDecisions: {
        [ToolCallDecision.ACCEPT]: 0,
        [ToolCallDecision.REJECT]: 0,
        [ToolCallDecision.MODIFY]: 0,
        [ToolCallDecision.AUTO_ACCEPT]: 0,
      },
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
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
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setDebugLogSession(null);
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

  it('persistSessionUsage acquires the usage-history lock at its call site', () => {
    const lockSpy = vi.spyOn(
      usageRecordIncrementalCache,
      'appendUsageRecordsLockedSync',
    );

    persistSessionUsage({
      sessionId: 'lock-call-site',
      startTime: new Date('2026-12-18T09:59:00.000Z'),
      endTime: new Date('2026-12-18T10:00:00.000Z'),
      project: '/tmp/proj',
      metrics: minimalSessionMetrics(),
    });

    // The caller must route through the locked append helper, not an unlocked
    // write; a call-site bypass would leave this spy uncalled.
    expect(lockSpy).toHaveBeenCalledTimes(1);
    expect(
      String(lockSpy.mock.calls[0]?.[0]).endsWith('usage_record.jsonl'),
    ).toBe(true);
    expect(lockSpy.mock.calls[0]?.[1]).toHaveLength(1);
    expect(lockSpy.mock.calls[0]?.[1]?.[0]?.sessionId).toBe('lock-call-site');
  });

  it('the rebuild batch persists through the usage-history lock at its call site', async () => {
    const now = Date.now();
    const chatsDir = path.join(root, 'projects', 'p-batch', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.writeFileSync(
      path.join(chatsDir, 'batch-session.jsonl'),
      buildTranscript('batch-session', now),
      'utf8',
    );

    const lockSpy = vi.spyOn(
      usageRecordIncrementalCache,
      'appendUsageRecordsLockedSync',
    );
    // loadUsageHistoryWithLive is a read-only caller (persist: false); the
    // one-time migration batch only runs through loadUsageHistory.
    await loadUsageHistory(undefined, { readAt: now });
    await _flushPendingUsageSummaryCacheWritesForTest();

    const batchCall = lockSpy.mock.calls.find((call) => call[1].length > 0);
    expect(batchCall).toBeDefined();
    expect(String(batchCall?.[0]).endsWith('usage_record.jsonl')).toBe(true);
  });

  it('protects cached entries under a chats dir whose discovery genuinely fails (EACCES) through the service caller until a successful discovery clears the failed set', async () => {
    if (process.platform === 'win32') return;
    // root bypasses directory permission checks, so EACCES cannot be provoked.
    if (process.getuid && process.getuid() === 0) return;
    const now = Date.now();
    const activeChats = path.join(root, 'projects', 'p-active', 'chats');
    const protectedChats = path.join(root, 'projects', 'p-protected', 'chats');
    fs.mkdirSync(activeChats, { recursive: true });
    fs.mkdirSync(protectedChats, { recursive: true });
    const keepFile = path.join(activeChats, 'keep.jsonl');
    const zombieFile = path.join(activeChats, 'zombie.jsonl');
    const protectedFile = path.join(protectedChats, 'protected.jsonl');
    fs.writeFileSync(keepFile, buildTranscript('keep', now), 'utf8');
    fs.writeFileSync(zombieFile, buildTranscript('zombie', now), 'utf8');
    fs.writeFileSync(protectedFile, buildTranscript('protected', now), 'utf8');
    const cacheDir = path.join(root, 'cache', 'usage-summary');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'usage-summary.v2.json'), '', 'utf8');

    // Round 1: every dir readable -> all three entries are persisted.
    await loadUsageHistoryWithLive({ qwenHomeDir: root, readAt: now });
    await _flushPendingUsageSummaryCacheWritesForTest();
    const seeded = await readPersistedUsageSummaryCache(root);
    expect(seeded.has(keepFile)).toBe(true);
    expect(seeded.has(zombieFile)).toBe(true);
    expect(seeded.has(protectedFile)).toBe(true);

    // Round 2: the protected dir becomes unreadable (a real EACCES discovery
    // failure) and the zombie transcript is deleted. The failed dir must shield
    // its cached entry from pruning even though it was not discovered.
    fs.chmodSync(protectedChats, 0o000);
    fs.unlinkSync(zombieFile);
    _resetReplayCacheForTest();
    try {
      await loadUsageHistoryWithLive({ qwenHomeDir: root, readAt: now + 1000 });
      await _flushPendingUsageSummaryCacheWritesForTest();
    } finally {
      fs.chmodSync(protectedChats, 0o755);
    }
    const pruned = await readPersistedUsageSummaryCache(root);
    expect(pruned.has(keepFile)).toBe(true);
    expect(pruned.has(zombieFile)).toBe(false);
    expect(pruned.has(protectedFile)).toBe(true);

    // Round 3: the dir is readable again -> a successful discovery clears the
    // failed set and the entry is retained as a live transcript.
    _resetReplayCacheForTest();
    await loadUsageHistoryWithLive({ qwenHomeDir: root, readAt: now + 2000 });
    await _flushPendingUsageSummaryCacheWritesForTest();
    const recovered = await readPersistedUsageSummaryCache(root);
    expect(recovered.has(protectedFile)).toBe(true);
  });

  it('stale-lock reclaim never deletes a fresh lock acquired by a racing reclaimer', async () => {
    // Production resolves the lock path via realpathSync; match it so the
    // spy guards fire on macOS too (/var -> /private/var).
    const ledger = path.join(fs.realpathSync(root), 'usage_record.jsonl');
    const lockPath = `${ledger}.lock`;

    // Plant a stale lock older than the 5s threshold.
    fs.writeFileSync(lockPath, '', 'utf8');
    const staleSec = Math.floor(Date.now() / 1000) - 30;
    await utimes(lockPath, staleSec, staleSec);

    const origUnlink = fs.unlinkSync;
    const origRename = fs.renameSync;
    let raceFired = false;
    let fresh: fs.BigIntStats | undefined;
    // A second reclaimer removes the stale lock and acquires a fresh one at
    // the exact moment this appender is about to destroy the lock it verified
    // stale. Fires once, on whichever destructive call targets the lock path.
    const fireRace = () => {
      if (raceFired) return;
      raceFired = true;
      origUnlink(lockPath);
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fresh = fs.fstatSync(fd, { bigint: true });
      fs.closeSync(fd);
    };
    vi.spyOn(fs, 'unlinkSync').mockImplementation((p) => {
      if (String(p) === lockPath) fireRace();
      return origUnlink(p);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(oldP) === lockPath) fireRace();
      return origRename(oldP, newP);
    });

    const startedAt = Date.now();
    appendUsageRecordsLockedSync(ledger, [makeUsageRecord('race-loser', 7)]);
    const elapsedMs = Date.now() - startedAt;

    // Availability: the loser still appends within the bounded wait.
    expect(elapsedMs).toBeLessThan(2_000);
    const lines = fs
      .readFileSync(ledger, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as UsageSummaryRecord);
    expect(lines.map((r) => r.sessionId)).toEqual(['race-loser']);

    // The fresh holder's lock survives with its identity intact, and no
    // reclaim residue is left behind.
    expect(fresh).toBeDefined();
    expect(fs.existsSync(lockPath)).toBe(true);
    const survivor = fs.lstatSync(lockPath, { bigint: true });
    expect(survivor.dev).toBe(fresh!.dev);
    expect(survivor.ino).toBe(fresh!.ino);
    expect(
      fs.readdirSync(root).filter((n) => n.includes('.reclaim.')),
    ).toHaveLength(0);
  });

  it('leaves a quarantined fresh lock in place when a third appender blocks the restore', async () => {
    const ledger = path.join(fs.realpathSync(root), 'usage_record.jsonl');
    const lockPath = `${ledger}.lock`;

    // Plant a stale lock older than the 5s threshold.
    fs.writeFileSync(lockPath, '', 'utf8');
    const staleSec = Math.floor(Date.now() / 1000) - 30;
    await utimes(lockPath, staleSec, staleSec);

    const origUnlink = fs.unlinkSync;
    const origRename = fs.renameSync;
    const origLink = fs.linkSync;
    let fresh: fs.BigIntStats | undefined;
    let newer: fs.BigIntStats | undefined;
    let quarantinedPath: string | undefined;
    let raceFired = false;
    // The two-party race moves a fresh lock into quarantine; a third appender
    // then wins lockPath before the restore link, so the restore keeps
    // failing with EEXIST until its bounded retry exhausts.
    const fireRace = () => {
      if (raceFired) return;
      raceFired = true;
      origUnlink(lockPath);
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fresh = fs.fstatSync(fd, { bigint: true });
      fs.closeSync(fd);
    };
    vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(oldP) === lockPath) {
        fireRace();
        quarantinedPath = String(newP);
      }
      return origRename(oldP, newP);
    });
    let linkAttempts = 0;
    vi.spyOn(fs, 'linkSync').mockImplementation((src, dest) => {
      if (++linkAttempts === 1) {
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        newer = fs.fstatSync(fd, { bigint: true });
        fs.closeSync(fd);
        const err = new Error('file already exists') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }
      return origLink(src, dest);
    });

    const startedAt = Date.now();
    appendUsageRecordsLockedSync(ledger, [makeUsageRecord('third-party', 5)]);
    const elapsedMs = Date.now() - startedAt;

    // Availability: the append still completes within the bounded waits.
    expect(elapsedMs).toBeLessThan(2_000);
    const lines = fs
      .readFileSync(ledger, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as UsageSummaryRecord);
    expect(lines.map((r) => r.sessionId)).toEqual(['third-party']);

    // The third appender's lock is untouched, and the quarantined fresh lock
    // survives as the live holder's only copy instead of being unlinked.
    expect(quarantinedPath).toBeDefined();
    expect(fresh).toBeDefined();
    expect(newer).toBeDefined();
    const atLockPath = fs.lstatSync(lockPath, { bigint: true });
    expect(atLockPath.dev).toBe(newer!.dev);
    expect(atLockPath.ino).toBe(newer!.ino);
    expect(fs.existsSync(quarantinedPath!)).toBe(true);
    const quarantined = fs.lstatSync(quarantinedPath!, { bigint: true });
    expect(quarantined.dev).toBe(fresh!.dev);
    expect(quarantined.ino).toBe(fresh!.ino);
  });

  it('refreshes the lock mtime during a long batch so a concurrent reclaimer cannot steal it', () => {
    vi.useFakeTimers();
    const start = new Date(2026, 11, 18, 10, 0, 0);
    vi.setSystemTime(start);
    // Match production's realpathSync resolution so the spy guard fires on
    // macOS too (/var -> /private/var).
    const ledger = path.join(fs.realpathSync(root), 'usage_record.jsonl');
    const lockPath = `${ledger}.lock`;
    const records = [
      makeUsageRecord('batch-1', 1),
      makeUsageRecord('batch-2', 2),
      makeUsageRecord('batch-3', 3),
    ];

    let refreshes = 0;
    const origUtimes = fs.utimesSync;
    vi.spyOn(fs, 'utimesSync').mockImplementation((p, atime, mtime) => {
      if (String(p) === lockPath) refreshes++;
      return origUtimes(p, atime, mtime);
    });

    let midBatchAgeMs: number | undefined;
    const origWriteLine = jsonl.writeLineSync;
    let writes = 0;
    vi.spyOn(jsonl, 'writeLineSync').mockImplementation((file, record) => {
      const idx = writes++;
      const result = origWriteLine(file, record);
      if (idx === 0) {
        // Simulate slow storage: the first append spans >5s of wall clock.
        vi.setSystemTime(new Date(start.getTime() + 6_000));
      }
      if (idx === 1) {
        // Past the stale threshold, the refresh must have kept the lock young
        // enough that a concurrent reclaimer's >5s gate cannot reclaim it.
        const st = fs.lstatSync(lockPath, { bigint: true });
        midBatchAgeMs = Date.now() - Number(st.mtimeNs / 1_000_000n);
      }
      return result;
    });

    appendUsageRecordsLockedSync(ledger, records);

    expect(refreshes).toBeGreaterThanOrEqual(1);
    expect(midBatchAgeMs).toBeDefined();
    expect(midBatchAgeMs!).toBeLessThan(5_000);
    expect(fs.existsSync(lockPath)).toBe(false);
    const lines = fs
      .readFileSync(ledger, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as UsageSummaryRecord);
    expect(lines.map((r) => r.sessionId)).toEqual([
      'batch-1',
      'batch-2',
      'batch-3',
    ]);
  });

  it('lock refresh utimes only while the lock identity matches the acquired one', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));
    // Match production's realpathSync resolution so the spy guard fires on
    // macOS too (/var -> /private/var).
    const ledger = path.join(fs.realpathSync(root), 'usage_record.jsonl');
    const lockPath = `${ledger}.lock`;

    let utimesCalls = 0;
    const origUtimes = fs.utimesSync;
    vi.spyOn(fs, 'utimesSync').mockImplementation((p, atime, mtime) => {
      if (String(p) === lockPath) utimesCalls++;
      return origUtimes(p, atime, mtime);
    });

    // Each batch's first write spans >1s so the next record triggers a
    // refresh attempt.
    const origWriteLine = jsonl.writeLineSync;
    let writesInBatch = 0;
    vi.spyOn(jsonl, 'writeLineSync').mockImplementation((file, record) => {
      const result = origWriteLine(file, record);
      if (writesInBatch++ === 0) {
        vi.setSystemTime(new Date(Date.now() + 6_000));
      }
      return result;
    });

    // Identity matches: the refresh must utimes the lock.
    writesInBatch = 0;
    appendUsageRecordsLockedSync(ledger, [
      makeUsageRecord('gate-match-1', 1),
      makeUsageRecord('gate-match-2', 2),
    ]);
    expect(utimesCalls).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(lockPath)).toBe(false);

    // Identity differs: report a different inode for the lock so the refresh
    // gate must refuse to touch it.
    const realLstatSync = fs.lstatSync.bind(fs);
    let gateReads = 0;
    vi.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
      const stats = realLstatSync(target, opts as { bigint: true });
      if (String(target) === lockPath) {
        gateReads++;
        return Object.assign(
          Object.create(Object.getPrototypeOf(stats)),
          stats,
          { ino: stats.ino + 1n },
        );
      }
      return stats;
    });
    const utimesBeforeMismatch = utimesCalls;
    writesInBatch = 0;
    appendUsageRecordsLockedSync(ledger, [
      makeUsageRecord('gate-mismatch-1', 3),
      makeUsageRecord('gate-mismatch-2', 4),
    ]);
    expect(gateReads).toBeGreaterThanOrEqual(1);
    expect(utimesCalls).toBe(utimesBeforeMismatch);

    const lines = fs
      .readFileSync(ledger, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as UsageSummaryRecord);
    expect(lines.map((r) => r.sessionId)).toEqual([
      'gate-match-1',
      'gate-match-2',
      'gate-mismatch-1',
      'gate-mismatch-2',
    ]);
  });

  it('a fresh-lock contender appends within the bounded wait without deleting the holder lock', async () => {
    const ledger = path.join(root, 'usage_record.jsonl');
    const lockPath = `${ledger}.lock`;

    // Hold a live (fresh) lock, as another process would.
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    const holder = fs.fstatSync(fd, { bigint: true });
    fs.closeSync(fd);

    const sessionId = 'usage-record-lock-contention';
    vi.stubEnv('QWEN_DEBUG_LOG_FILE', '1');
    setDebugLogSession({ getSessionId: () => sessionId });

    const startedAt = Date.now();
    appendUsageRecordsLockedSync(ledger, [makeUsageRecord('contender', 9)]);
    const elapsedMs = Date.now() - startedAt;

    // Bounded wait: returns shortly after the 250ms retry budget, not hanging.
    expect(elapsedMs).toBeLessThan(2_000);
    // The record IS persisted despite losing the lock race.
    const lines = fs
      .readFileSync(ledger, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as UsageSummaryRecord);
    expect(lines.map((r) => r.sessionId)).toEqual(['contender']);
    // The loser never deletes the holder's fresh lock.
    expect(fs.existsSync(lockPath)).toBe(true);
    const stillHeld = fs.lstatSync(lockPath, { bigint: true });
    expect(stillHeld.dev).toBe(holder.dev);
    expect(stillHeld.ino).toBe(holder.ino);

    // The bounded-wait failure leaves the acquisition-failure debug trace.
    await vi.waitFor(async () => {
      const log = await readFile(Storage.getDebugLogPath(sessionId), 'utf8');
      expect(log).toContain(
        `appendUsageRecordsLockedSync: could not acquire '${lockPath}'`,
      );
    });
  });
});
