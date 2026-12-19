/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import { SessionService } from './sessionService.js';
import {
  getTokenUsageFilePath,
  MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
} from './tokenUsageService.js';
import {
  buildUsageDashboard,
  loadUsageDashboardSources,
} from './usage-dashboard-service.js';
import {
  buildTranscriptSummaryFromRustData,
  type RustUsageTranscriptData,
} from './usage-scanner.js';
import {
  _resetReplayCacheForTest,
  loadUsageHistoryWithLive,
  persistUsageBeforeTranscriptDeletion,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import {
  canonicalizeWorktreePersistedRecords,
  indexArchivedTranscriptPaths,
  resolveTranscriptStorageProject,
} from './usage-worktree-paths.js';

function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function writeTranscriptFile(
  filePath: string,
  params: {
    sessionId: string;
    cwd: string;
    timestamp: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    executionId: string;
  },
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const header = {
    uuid: `u-hdr-${params.sessionId}`,
    parentUuid: null,
    sessionId: params.sessionId,
    timestamp: params.timestamp,
    type: 'user',
    cwd: params.cwd,
    version: '1.0.0',
    message: { role: 'user', parts: [{ text: 'hello' }] },
  };
  const telemetry = {
    uuid: `u-tel-${params.executionId}`,
    parentUuid: header.uuid,
    sessionId: params.sessionId,
    timestamp: params.timestamp,
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: params.cwd,
    version: '1.0.0',
    systemPayload: {
      uiEvent: {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': params.timestamp,
        model: params.model,
        duration_ms: 50,
        input_token_count: params.inputTokens,
        output_token_count: params.outputTokens,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        tool_token_count: 0,
        total_token_count: params.inputTokens + params.outputTokens,
        execution_id: params.executionId,
      },
    },
  };
  fs.writeFileSync(
    filePath,
    `${JSON.stringify(header)}\n${JSON.stringify(telemetry)}\n`,
  );
}

function makeRunScopedRecord(params: {
  sessionId: string;
  project: string;
  startTime: number;
  endTime: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  executionId: string;
}): UsageSummaryRecord {
  return {
    version: 1,
    sessionId: params.sessionId,
    timestamp: params.endTime,
    startTime: params.startTime,
    project: params.project,
    durationMs: Math.max(0, params.endTime - params.startTime),
    totalLatencyMs: 50,
    models: {
      [params.model]: {
        requests: 1,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: params.inputTokens + params.outputTokens,
        totalLatencyMs: 50,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
    skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    runScoped: true,
    requestExecutionIds: [params.executionId],
    successfulRequestExecutionIds: [params.executionId],
  };
}

function writeLedgerWithOverBudgetFillers(
  root: string,
  realRows: Array<{
    sessionId: string;
    executionId: string;
    timestamp: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
  }>,
  fillerTimestamp: string,
): void {
  const fillerDate = localDateKey(Date.parse(fillerTimestamp));
  const byMonth = new Map<string, string[]>();
  const pushRow = (row: Record<string, unknown>) => {
    const month = String(row['localMonth']);
    const list = byMonth.get(month) ?? [];
    list.push(JSON.stringify(row));
    byMonth.set(month, list);
  };
  for (const row of realRows) {
    const localDate = localDateKey(Date.parse(row.timestamp));
    pushRow({
      schemaVersion: 1,
      id: `row-${row.executionId}`,
      executionId: row.executionId,
      timestamp: row.timestamp,
      localDate,
      localMonth: localDate.slice(0, 7),
      sessionId: row.sessionId,
      model: row.model,
      authType: 'openai',
      source: 'main',
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: row.inputTokens + row.outputTokens,
      apiDurationMs: 50,
    });
  }
  // Exceed MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS so the table drops per-row
  // execution evidence and exercises the session/transcript fallback path.
  const fillerCount = MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS + 1;
  for (let i = 0; i < fillerCount; i++) {
    pushRow({
      schemaVersion: 1,
      id: `filler-${i}`,
      executionId: `filler-exec-${i}`,
      timestamp: fillerTimestamp,
      localDate: fillerDate,
      localMonth: fillerDate.slice(0, 7),
      sessionId: 'filler-session',
      model: 'filler-model',
      authType: 'openai',
      source: 'main',
      inputTokens: 1,
      outputTokens: 0,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 1,
      apiDurationMs: 1,
    });
  }
  Storage.runWithResolvedRuntimeBaseDir(root, () => {
    for (const [month, lines] of byMonth) {
      const file = getTokenUsageFilePath(month);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${lines.join('\n')}\n`);
    }
  });
}

describe('usage worktree and archived-transcript deduplication', () => {
  let tmpHome: string;
  let origHome: string | undefined;
  let origQwenHome: string | undefined;
  let origDiskCache: string | undefined;
  let origDisableSummaryCache: string | undefined;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-wt-dedup-'));
    origHome = process.env['HOME'];
    origQwenHome = process.env['QWEN_HOME'];
    origDiskCache = process.env['QWEN_USAGE_DISK_CACHE'];
    origDisableSummaryCache = process.env['QWEN_DISABLE_USAGE_SUMMARY_CACHE'];
    process.env['HOME'] = tmpHome;
    process.env['QWEN_HOME'] = tmpHome;
    process.env['QWEN_USAGE_DISK_CACHE'] = '0';
    delete process.env['QWEN_DISABLE_USAGE_SUMMARY_CACHE'];
    _resetReplayCacheForTest();
  });

  afterEach(() => {
    _resetReplayCacheForTest();
    if (origHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = origHome;
    if (origQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = origQwenHome;
    if (origDiskCache === undefined)
      delete process.env['QWEN_USAGE_DISK_CACHE'];
    else process.env['QWEN_USAGE_DISK_CACHE'] = origDiskCache;
    if (origDisableSummaryCache === undefined)
      delete process.env['QWEN_DISABLE_USAGE_SUMMARY_CACHE'];
    else
      process.env['QWEN_DISABLE_USAGE_SUMMARY_CACHE'] = origDisableSummaryCache;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('canonicalizes worktree transcript cwd only when the transcript lives in the parent repo project directory', () => {
    const repo = path.join(tmpHome, 'repo');
    const worktree = path.join(repo, '.qwen', 'worktrees', 'keen-owl-111111');
    const nested = path.join(worktree, '.qwen', 'worktrees', 'child-222222');

    const repoTranscript = new SessionService(repo, {
      runtimeBaseDir: tmpHome,
    }).getSessionTranscriptPath('sess-1');
    const standaloneWorktreeTranscript = new SessionService(worktree, {
      runtimeBaseDir: tmpHome,
    }).getSessionTranscriptPath('sess-2');
    const unrelatedTranscript = new SessionService(
      path.join(tmpHome, 'other-repo'),
      { runtimeBaseDir: tmpHome },
    ).getSessionTranscriptPath('sess-3');

    expect(resolveTranscriptStorageProject(worktree, repoTranscript)).toBe(
      repo,
    );
    expect(resolveTranscriptStorageProject(nested, repoTranscript)).toBe(repo);
    expect(
      resolveTranscriptStorageProject(worktree, standaloneWorktreeTranscript),
    ).toBe(worktree);
    expect(resolveTranscriptStorageProject(worktree, unrelatedTranscript)).toBe(
      worktree,
    );

    const repoService = new SessionService(repo, {
      runtimeBaseDir: tmpHome,
    });
    const worktreeService = new SessionService(worktree, {
      runtimeBaseDir: tmpHome,
    });
    const archivedRepoTranscript = path.join(
      repoService.getChatsDirForArchiveState('archived'),
      'sess-4.jsonl',
    );
    const archivedStandaloneWorktreeTranscript = path.join(
      worktreeService.getChatsDirForArchiveState('archived'),
      'sess-2.jsonl',
    );
    expect(
      resolveTranscriptStorageProject(worktree, archivedRepoTranscript),
    ).toBe(repo);
    expect(
      resolveTranscriptStorageProject(
        worktree,
        archivedStandaloneWorktreeTranscript,
      ),
    ).toBe(worktree);
  });

  it('salvages an archived worktree-anchored session under its owning repo', async () => {
    const repo = path.join(tmpHome, 'git', 'qwen-code');
    const worktree = path.join(repo, '.qwen', 'worktrees', 'archived-owl-1');
    const sid = 'sess-archived-worktree-salvage';
    const archivePath = path.join(
      new SessionService(repo, {
        runtimeBaseDir: tmpHome,
      }).getChatsDirForArchiveState('archived'),
      `${sid}.jsonl`,
    );
    writeTranscriptFile(archivePath, {
      sessionId: sid,
      cwd: worktree,
      timestamp: new Date(Date.now() - 5_000).toISOString(),
      model: 'qwen-max',
      inputTokens: 100,
      outputTokens: 20,
      executionId: 'exec-salvage',
    });

    expect(await persistUsageBeforeTranscriptDeletion(archivePath)).toBe(true);
    const records = fs
      .readFileSync(path.join(tmpHome, 'usage_record.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as UsageSummaryRecord);
    expect(records.at(-1)?.project).toBe(repo);
  });

  it('propagates canonicalProject override in buildTranscriptSummaryFromRustData', () => {
    const data: RustUsageTranscriptData = {
      sessionId: 'sess-rust-wt',
      cwd: '/repo/.qwen/worktrees/bold-fox-abc123',
      headerTimestamp: '2026-12-17T10:00:00.000Z',
      endTimestamp: '2026-12-17T10:05:00.000Z',
      lastTsFallback: '2026-12-17T10:05:00.000Z',
      firstEventTime: Date.parse('2026-12-17T10:01:00.000Z'),
      latestEventTime: Date.parse('2026-12-17T10:05:00.000Z'),
      maxObservedTime: Date.parse('2026-12-17T10:05:00.000Z'),
      hasUnreadableTime: false,
      hasEvents: true,
      models: [
        {
          name: 'qwen-max',
          requests: 1,
          errors: 0,
          inputTokens: 100,
          outputTokens: 20,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 120,
          totalLatencyMs: 50,
          errorLatencyMs: 0,
        },
      ],
      toolsByName: [],
      toolTotalCalls: 0,
      toolTotalSuccess: 0,
      toolTotalFail: 0,
      linesAdded: 0,
      linesRemoved: 0,
      postRunApiEvents: [
        {
          isError: false,
          effectiveTime: Date.parse('2026-12-17T10:06:00.000Z'),
          model: 'qwen-max',
          inputTokens: 50,
          outputTokens: 10,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 60,
          durationMs: 30,
          executionId: 'post-1',
        },
      ],
    };

    const summary = buildTranscriptSummaryFromRustData(
      data,
      'sess-rust-wt\0/repo',
      Date.parse('2026-12-17T10:05:00.000Z'),
      undefined,
      '/repo',
    );
    expect(summary.record?.project).toBe('/repo');
    expect(summary.supplements?.[0]?.project).toBe('/repo');
  });

  it('deduplicates a split worktree runScoped record with its main-repo transcript rebuild even past the 10k ledger evidence cap', async () => {
    const repo = path.join(tmpHome, 'git', 'qwen-code');
    const worktree = path.join(repo, '.qwen', 'worktrees', 'quick-elm-4c35b0');
    const now = Date.now();
    const tsIso = new Date(now - 5_000).toISOString();
    const fillerIso = new Date(now - 2 * 86_400_000).toISOString();

    // Case 1: Session started in main repo (header.cwd = repo), later moved into
    // a worktree, and persisted a historical runScoped record with project = worktree.
    const splitSid = 'sess-worktree-split';
    const splitTxPath = new SessionService(repo, {
      runtimeBaseDir: tmpHome,
    }).getSessionTranscriptPath(splitSid);
    writeTranscriptFile(splitTxPath, {
      sessionId: splitSid,
      cwd: repo,
      timestamp: tsIso,
      model: 'qwen-max',
      inputTokens: 400,
      outputTokens: 100,
      executionId: 'exec-split-1',
    });

    // Case 2: Session started directly inside a worktree (header.cwd = worktree),
    // while its transcript is anchored in the parent repo's project directory.
    const directWtSid = 'sess-worktree-direct';
    const directWtTxPath = new SessionService(repo, {
      runtimeBaseDir: tmpHome,
    }).getSessionTranscriptPath(directWtSid);
    writeTranscriptFile(directWtTxPath, {
      sessionId: directWtSid,
      cwd: worktree,
      timestamp: tsIso,
      model: 'qwen-max',
      inputTokens: 250,
      outputTokens: 50,
      executionId: 'exec-direct-1',
    });

    const persisted = [
      makeRunScopedRecord({
        sessionId: splitSid,
        project: worktree,
        startTime: now - 10_000,
        endTime: now - 1_000,
        model: 'qwen-max',
        inputTokens: 400,
        outputTokens: 100,
        executionId: 'exec-split-1',
      }),
      makeRunScopedRecord({
        sessionId: directWtSid,
        project: worktree,
        startTime: now - 10_000,
        endTime: now - 1_000,
        model: 'qwen-max',
        inputTokens: 250,
        outputTokens: 50,
        executionId: 'exec-direct-1',
      }),
    ];
    fs.writeFileSync(
      path.join(tmpHome, 'usage_record.jsonl'),
      `${persisted.map((r) => JSON.stringify(r)).join('\n')}\n`,
    );

    // Without ledger, live history must deduplicate each session to 1 record.
    const liveRecords = await loadUsageHistoryWithLive({
      qwenHomeDir: tmpHome,
    });
    expect(liveRecords.filter((r) => r.sessionId === splitSid)).toHaveLength(1);
    expect(liveRecords.filter((r) => r.sessionId === directWtSid)).toHaveLength(
      1,
    );
    expect(liveRecords.every((r) => r.project === repo)).toBe(true);

    // With an over-budget (>10,000 rows) ledger, dashboard must count each
    // session exactly once (800 tokens total, NOT 1600 or 2400).
    writeLedgerWithOverBudgetFillers(
      tmpHome,
      [
        {
          sessionId: splitSid,
          executionId: 'exec-split-1',
          timestamp: tsIso,
          model: 'qwen-max',
          inputTokens: 400,
          outputTokens: 100,
        },
        {
          sessionId: directWtSid,
          executionId: 'exec-direct-1',
          timestamp: tsIso,
          model: 'qwen-max',
          inputTokens: 250,
          outputTokens: 50,
        },
      ],
      fillerIso,
    );

    const sources = await loadUsageDashboardSources([tmpHome]);
    const todayDash = buildUsageDashboard(
      sources.records,
      { range: 'today' },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(todayDash.summary).toMatchObject({
      totalTokens: 800,
      requests: 2,
    });
  });

  it('canonicalizes sibling worktree records after transcript deletion and dedupes overlapping copies', async () => {
    const repo = path.join(tmpHome, 'git', 'qwen-code');
    const worktree = path.join(
      repo,
      '.qwen',
      'worktrees',
      'deleted-transcript-123456',
    );
    const sid = 'sess-deleted-transcript-siblings';
    const now = Date.now();
    const repoRecord = makeRunScopedRecord({
      sessionId: sid,
      project: repo,
      startTime: now - 10_000,
      endTime: now - 1_000,
      model: 'qwen-max',
      inputTokens: 120,
      outputTokens: 30,
      executionId: 'exec-shared',
    });
    const worktreeRecord = makeRunScopedRecord({
      sessionId: sid,
      project: worktree,
      startTime: now - 10_000,
      endTime: now - 1_000,
      model: 'qwen-max',
      inputTokens: 120,
      outputTokens: 30,
      executionId: 'exec-shared',
    });

    const normalized = await canonicalizeWorktreePersistedRecords(
      [repoRecord, worktreeRecord],
      tmpHome,
    );
    expect(normalized.every((r) => r.project === repo)).toBe(true);

    fs.writeFileSync(
      path.join(tmpHome, 'usage_record.jsonl'),
      `${[repoRecord, worktreeRecord].map((r) => JSON.stringify(r)).join('\n')}\n`,
    );
    const sources = await loadUsageDashboardSources([tmpHome]);
    const todayDash = buildUsageDashboard(
      sources.records,
      { range: 'today' },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(todayDash.summary).toMatchObject({
      totalTokens: 150,
      requests: 1,
    });
  });

  it('indexes archived transcripts in the scoped session-id fast path without enumerating the archive dir', async () => {
    const repo = path.join(tmpHome, 'git', 'qwen-code');
    const service = new SessionService(repo, { runtimeBaseDir: tmpHome });
    const activePath = service.getSessionTranscriptPath('scoped-archived');
    const chatsDir = path.dirname(activePath);
    const archivedPath = path.join(
      service.getChatsDirForArchiveState('archived'),
      'scoped-archived.jsonl',
    );
    fs.mkdirSync(path.dirname(archivedPath), { recursive: true });
    fs.writeFileSync(archivedPath, '');
    const activeAlreadyRegistered =
      service.getSessionTranscriptPath('scoped-active');
    fs.writeFileSync(activeAlreadyRegistered, '');
    const pathsBySessionId = new Map<string, Set<string>>([
      ['scoped-active', new Set([activeAlreadyRegistered])],
    ]);

    await indexArchivedTranscriptPaths(
      [chatsDir],
      pathsBySessionId,
      4,
      new Set(['scoped-archived', 'scoped-active', 'scoped-missing']),
    );

    expect(pathsBySessionId.get('scoped-archived')).toEqual(
      new Set([archivedPath]),
    );
    expect(pathsBySessionId.get('scoped-active')).toEqual(
      new Set([activeAlreadyRegistered]),
    );
    expect(pathsBySessionId.has('scoped-missing')).toBe(false);
  });

  it('does not double-count archived sessions (normal or worktree) or transient active+archive overlap past the 10k cap', async () => {
    const repo = path.join(tmpHome, 'git', 'qwen-code');
    const worktree = path.join(repo, '.qwen', 'worktrees', 'swift-elm-999999');
    const now = Date.now();
    const tsIso = new Date(now - 5_000).toISOString();
    const fillerIso = new Date(now - 2 * 86_400_000).toISOString();
    const service = new SessionService(repo, { runtimeBaseDir: tmpHome });
    const archiveDir = service.getChatsDirForArchiveState('archived');

    // 1. Normal repo session archived into chats/archive/<sid>.jsonl.
    const archivedNormalSid = 'sess-archived-normal';
    writeTranscriptFile(path.join(archiveDir, `${archivedNormalSid}.jsonl`), {
      sessionId: archivedNormalSid,
      cwd: repo,
      timestamp: tsIso,
      model: 'qwen-max',
      inputTokens: 300,
      outputTokens: 100,
      executionId: 'exec-arch-normal',
    });

    // 2. Worktree session archived into parent repo's chats/archive/<sid>.jsonl.
    const archivedWtSid = 'sess-archived-wt';
    writeTranscriptFile(path.join(archiveDir, `${archivedWtSid}.jsonl`), {
      sessionId: archivedWtSid,
      cwd: worktree,
      timestamp: tsIso,
      model: 'qwen-max',
      inputTokens: 500,
      outputTokens: 100,
      executionId: 'exec-arch-wt',
    });

    // 3. Transient overlap within the SAME project: file present in both chats/ and chats/archive/.
    const overlapSid = 'sess-same-proj-overlap';
    writeTranscriptFile(service.getSessionTranscriptPath(overlapSid), {
      sessionId: overlapSid,
      cwd: repo,
      timestamp: tsIso,
      model: 'qwen-max',
      inputTokens: 150,
      outputTokens: 50,
      executionId: 'exec-overlap',
    });
    writeTranscriptFile(path.join(archiveDir, `${overlapSid}.jsonl`), {
      sessionId: overlapSid,
      cwd: repo,
      timestamp: tsIso,
      model: 'qwen-max',
      inputTokens: 150,
      outputTokens: 50,
      executionId: 'exec-overlap',
    });

    const persisted = [
      makeRunScopedRecord({
        sessionId: archivedNormalSid,
        project: repo,
        startTime: now - 10_000,
        endTime: now - 1_000,
        model: 'qwen-max',
        inputTokens: 300,
        outputTokens: 100,
        executionId: 'exec-arch-normal',
      }),
      makeRunScopedRecord({
        sessionId: archivedWtSid,
        project: worktree,
        startTime: now - 10_000,
        endTime: now - 1_000,
        model: 'qwen-max',
        inputTokens: 500,
        outputTokens: 100,
        executionId: 'exec-arch-wt',
      }),
      makeRunScopedRecord({
        sessionId: overlapSid,
        project: repo,
        startTime: now - 10_000,
        endTime: now - 1_000,
        model: 'qwen-max',
        inputTokens: 150,
        outputTokens: 50,
        executionId: 'exec-overlap',
      }),
    ];
    fs.writeFileSync(
      path.join(tmpHome, 'usage_record.jsonl'),
      `${persisted.map((r) => JSON.stringify(r)).join('\n')}\n`,
    );

    const normalized = await canonicalizeWorktreePersistedRecords(
      persisted,
      tmpHome,
    );
    expect(normalized.find((r) => r.sessionId === archivedWtSid)?.project).toBe(
      repo,
    );

    writeLedgerWithOverBudgetFillers(
      tmpHome,
      [
        {
          sessionId: archivedNormalSid,
          executionId: 'exec-arch-normal',
          timestamp: tsIso,
          model: 'qwen-max',
          inputTokens: 300,
          outputTokens: 100,
        },
        {
          sessionId: archivedWtSid,
          executionId: 'exec-arch-wt',
          timestamp: tsIso,
          model: 'qwen-max',
          inputTokens: 500,
          outputTokens: 100,
        },
        {
          sessionId: overlapSid,
          executionId: 'exec-overlap',
          timestamp: tsIso,
          model: 'qwen-max',
          inputTokens: 150,
          outputTokens: 50,
        },
      ],
      fillerIso,
    );

    const sources = await loadUsageDashboardSources([tmpHome]);
    const todayDash = buildUsageDashboard(
      sources.records,
      { range: 'today' },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    // 400 + 600 + 200 = 1200 tokens, 3 requests (0 double-counting).
    expect(todayDash.summary).toMatchObject({
      totalTokens: 1200,
      requests: 3,
    });
  });

  it('preserves cross-project collision fail-closed guard when one project is active and another is archived', async () => {
    const projectA = path.join(tmpHome, 'proj-a');
    const projectB = path.join(tmpHome, 'proj-b');
    const now = Date.now();
    const tsIso = new Date(now - 5_000).toISOString();
    const fillerIso = new Date(now - 2 * 86_400_000).toISOString();
    const sharedSid = 'colliding-active-and-archived';

    const serviceA = new SessionService(projectA, { runtimeBaseDir: tmpHome });
    const serviceB = new SessionService(projectB, { runtimeBaseDir: tmpHome });
    writeTranscriptFile(serviceA.getSessionTranscriptPath(sharedSid), {
      sessionId: sharedSid,
      cwd: projectA,
      timestamp: tsIso,
      model: 'qwen-max',
      inputTokens: 100,
      outputTokens: 0,
      executionId: 'exec-a',
    });
    writeTranscriptFile(
      path.join(
        serviceB.getChatsDirForArchiveState('archived'),
        `${sharedSid}.jsonl`,
      ),
      {
        sessionId: sharedSid,
        cwd: projectB,
        timestamp: tsIso,
        model: 'qwen-max',
        inputTokens: 200,
        outputTokens: 0,
        executionId: 'exec-b',
      },
    );

    // Only projectB has a persisted runScoped record, and only projectA's
    // response is in the over-budget ledger: projectB's 200 tokens must NOT be
    // silently dropped by projectA's ledger row.
    fs.writeFileSync(
      path.join(tmpHome, 'usage_record.jsonl'),
      `${JSON.stringify(
        makeRunScopedRecord({
          sessionId: sharedSid,
          project: projectB,
          startTime: now - 10_000,
          endTime: now - 1_000,
          model: 'qwen-max',
          inputTokens: 200,
          outputTokens: 0,
          executionId: 'exec-b',
        }),
      )}\n`,
    );

    writeLedgerWithOverBudgetFillers(
      tmpHome,
      [
        {
          sessionId: sharedSid,
          executionId: 'exec-a',
          timestamp: tsIso,
          model: 'qwen-max',
          inputTokens: 100,
          outputTokens: 0,
        },
      ],
      fillerIso,
    );

    const sources = await loadUsageDashboardSources([tmpHome]);
    const todayDash = buildUsageDashboard(
      sources.records,
      { range: 'today' },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    // Fail-closed on the ambiguous session: ledger 100 (projA) + rebuilt
    // projA transcript 100 + persisted projB 200. The ledger-covered projA
    // copy is deliberately re-added rather than risk dropping projB's
    // unlogged 200; pin the exact ceiling so a further duplication regresses.
    expect(todayDash.summary).toMatchObject({
      totalTokens: 400,
      requests: 3,
    });
  });

  it('assigns multi-root worktree and archived records to the runtime root owning the parent repo transcript', async () => {
    const rootA = path.join(tmpHome, 'runtime-a');
    const rootB = path.join(tmpHome, 'runtime-b');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });

    const repo = path.join(tmpHome, 'git', 'multi-root-repo');
    const worktree = path.join(repo, '.qwen', 'worktrees', 'calm-leaf-777777');
    const now = Date.now();
    const tsIso = new Date(now - 5_000).toISOString();
    const fillerIso = new Date(now - 2 * 86_400_000).toISOString();
    const sid = 'sess-multi-root-wt-archived';

    // Transcript lives archived in rootB under parent repo; global root (tmpHome)
    // holds usage_record.jsonl with the worktree project path.
    const serviceB = new SessionService(repo, { runtimeBaseDir: rootB });
    writeTranscriptFile(
      path.join(
        serviceB.getChatsDirForArchiveState('archived'),
        `${sid}.jsonl`,
      ),
      {
        sessionId: sid,
        cwd: worktree,
        timestamp: tsIso,
        model: 'qwen-max',
        inputTokens: 600,
        outputTokens: 100,
        executionId: 'exec-rootb-1',
      },
    );

    fs.writeFileSync(
      path.join(tmpHome, 'usage_record.jsonl'),
      `${JSON.stringify(
        makeRunScopedRecord({
          sessionId: sid,
          project: worktree,
          startTime: now - 10_000,
          endTime: now - 1_000,
          model: 'qwen-max',
          inputTokens: 600,
          outputTokens: 100,
          executionId: 'exec-rootb-1',
        }),
      )}\n`,
    );

    writeLedgerWithOverBudgetFillers(
      rootB,
      [
        {
          sessionId: sid,
          executionId: 'exec-rootb-1',
          timestamp: tsIso,
          model: 'qwen-max',
          inputTokens: 600,
          outputTokens: 100,
        },
      ],
      fillerIso,
    );

    const sources = await loadUsageDashboardSources([rootA, rootB]);
    const todayDash = buildUsageDashboard(
      sources.records,
      { range: 'today' },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(todayDash.summary).toMatchObject({
      totalTokens: 700,
      requests: 1,
    });
  });
});
