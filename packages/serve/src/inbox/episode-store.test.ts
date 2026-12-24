/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  type InboxAgentLearningSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeInboxEpisodeDedupKey,
  createInboxEpisodeRecorder,
  createInboxEpisodeStore,
  InboxEpisodeError,
  MAX_INBOX_EPISODE_SUMMARY_CODE_POINTS,
  resolveInboxEpisodesFilePath,
  sanitizeInboxEpisodeSummary,
  type InboxEpisodeInput,
} from './episode-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function baseEpisode(
  overrides: Partial<InboxEpisodeInput> = {},
): InboxEpisodeInput {
  return {
    source: 'live',
    workspaceId: 'ws-a',
    correlationKey: JSON.stringify(['ws-a', 'pr', 'github.com/o/r', 42]),
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
    sessionOwnership: 'developer',
    hadActiveWatch: false,
    proposedAction: 'dispatch_playbook',
    proposedPlaybook: 'investigate_pr_ci',
    proposedMode: 'assist',
    policyIds: ['p-ci'],
    humanAction: 'accept',
    selectedTargetKind: 'agent_private',
    outcome: 'readonly_diagnosis_ready',
    caseId: 'case-1',
    decisionId: 'dec-1',
    summary: 'CI failed on unit test',
    recordedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('episode-store', () => {
  it('resolves private sibling episodes path outside project roots', () => {
    expect(
      resolveInboxEpisodesFilePath('/tmp/qwen/serve/inbox/abc.audit.json'),
    ).toBe('/tmp/qwen/serve/inbox/abc.episodes.json');
    expect(resolveInboxEpisodesFilePath('/tmp/qwen/serve/inbox/state')).toBe(
      '/tmp/qwen/serve/inbox/state.episodes.json',
    );
  });

  it('sanitizes control characters, redacts credentials, and truncates by Unicode code points <= 256', () => {
    const raw =
      'Line1\r\n\tLine2\u0000\u001b[31m Bearer secret_token_1234567890 ghp_abcdefghijklmnopqrstuvwxyz123456 sk-proj-abcdefghijklmnop AKIAIOSFODNN7EXAMPLE';
    const sanitized = sanitizeInboxEpisodeSummary(raw);
    expect(/\p{Cc}/u.test(sanitized)).toBe(false);
    expect(sanitized).not.toContain('secret_token_1234567890');
    expect(sanitized).not.toContain('ghp_');
    expect(sanitized).not.toContain('sk-proj-');
    expect(sanitized).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(sanitized).toContain('[REDACTED]');

    const emojiLong = '🚀'.repeat(300);
    const truncated = sanitizeInboxEpisodeSummary(emojiLong);
    expect(Array.from(truncated).length).toBe(
      MAX_INBOX_EPISODE_SUMMARY_CODE_POINTS,
    );
    expect(truncated.endsWith('…')).toBe(true);

    expect(
      sanitizeInboxEpisodeSummary(
        'before -----BEGIN PRIVATE KEY----- secret -----END PRIVATE KEY----- after',
      ),
    ).toBe('before [REDACTED] after');
    expect(
      sanitizeInboxEpisodeSummary(
        `-----BEGIN PRIVATE KEY----- ${'A'.repeat(200_000)}`,
      ),
    ).toBe('[REDACTED]');
  });

  it('persists with 0600 mode, reloads cleanly, and rejects unsafe or corrupt files', () => {
    const dir = makeTempDir('episodes-store-');
    const file = join(dir, 'nested', 'episodes.json');
    let nowMs = 1_700_000_000_000;
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
    };

    const store = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    expect(existsSync(file)).toBe(false);

    const first = store.append(baseEpisode({ recordedAt: nowMs }));
    expect(first.added).toBe(true);
    expect(first.episode).toBeDefined();
    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') {
      expect(lstatSync(file).mode & 0o777).toBe(0o600);
    }

    // Deduplicates identically by (source, workspaceId, correlationKey, recordedAt).
    const dup = store.append(baseEpisode({ recordedAt: nowMs }));
    expect(dup.added).toBe(false);
    expect(store.size()).toBe(1);
    expect(computeInboxEpisodeDedupKey(first.episode!)).toBe(
      computeInboxEpisodeDedupKey(baseEpisode({ recordedAt: nowMs })),
    );

    // Reload from disk preserves persisted record.
    const reloaded = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    expect(reloaded.list().items).toEqual([first.episode]);

    // Overly permissive mode is refused on load.
    if (process.platform !== 'win32') {
      chmodSync(file, 0o644);
      expect(() =>
        createInboxEpisodeStore({
          file,
          visible: () => true,
          learning: () => learning,
          now: () => nowMs,
        }),
      ).toThrowError(InboxEpisodeError);
      chmodSync(file, 0o600);
    }

    // Symlink target is refused on load.
    const link = join(dir, 'episodes-link.json');
    symlinkSync(file, link);
    expect(() =>
      createInboxEpisodeStore({
        file: link,
        visible: () => true,
        learning: () => learning,
        now: () => nowMs,
      }),
    ).toThrowError(InboxEpisodeError);

    // Corrupt JSON is refused on load.
    writeFileSync(file, '{broken', { mode: 0o600 });
    expect(() =>
      createInboxEpisodeStore({
        file,
        visible: () => true,
        learning: () => learning,
        now: () => nowMs,
      }),
    ).toThrowError(InboxEpisodeError);
    nowMs += 1000;
  });

  it('evicts old entries by retentionDays and FIFO maxEpisodes', () => {
    const dir = makeTempDir('episodes-evict-');
    const file = join(dir, 'episodes.json');
    const dayMs = 86_400_000;
    let nowMs = 1_700_000_000_000;
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      maxEpisodes: 3,
      retentionDays: 10,
    };
    const store = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });

    // Add 4 episodes with same timestamp to verify FIFO eviction order.
    for (let i = 1; i <= 4; i++) {
      store.append(
        baseEpisode({
          correlationKey: `k-${i}`,
          summary: `entry-${i}`,
          recordedAt: nowMs,
        }),
      );
    }
    expect(store.size()).toBe(3);
    const summaries = store.list().items.map((e) => e.summary);
    expect(summaries).not.toContain('entry-1');
    expect(summaries.sort()).toEqual(['entry-2', 'entry-3', 'entry-4']);

    // Advance time beyond retentionDays; read hides expired records without mutating file.
    const beforeMtime = lstatSync(file).mtimeMs;
    nowMs += 11 * dayMs;
    expect(store.list().items).toEqual([]);
    expect(lstatSync(file).mtimeMs).toBe(beforeMtime);

    // Explicit prune persists eviction.
    expect(store.prune()).toEqual({ evictedCount: 3 });
    expect(store.size()).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).episodes).toEqual([]);
  });

  it('enforces immediate workspace revocation visibility, cursor pagination, and clear', () => {
    const dir = makeTempDir('episodes-page-');
    const file = join(dir, 'episodes.json');
    const nowMs = 1_700_000_000_000;
    const visibleWorkspaces = new Set(['ws-a', 'ws-b']);
    const store = createInboxEpisodeStore({
      file,
      visible: (ws) => visibleWorkspaces.has(ws),
      learning: () => ({ ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true }),
      now: () => nowMs,
    });

    for (let i = 0; i < 5; i++) {
      store.append(
        baseEpisode({
          workspaceId: i % 2 === 0 ? 'ws-a' : 'ws-b',
          correlationKey: `c-${i}`,
          eventKind: i === 4 ? 'pr_merged_cleanup' : 'pr_attention',
          recordedAt: nowMs - (4 - i) * 1000,
        }),
      );
    }

    // Cursor pagination walks deterministically in recordedAt desc order.
    const p1 = store.list({ limit: 2 });
    expect(p1.items).toHaveLength(2);
    expect(p1.nextCursor).toBeDefined();
    const p2 = store.list({ limit: 2, cursor: p1.nextCursor });
    expect(p2.items).toHaveLength(2);
    expect(p2.nextCursor).toBeDefined();
    const p3 = store.list({ limit: 2, cursor: p2.nextCursor });
    expect(p3.items).toHaveLength(1);
    expect(p3.nextCursor).toBeUndefined();
    const seenIds = [...p1.items, ...p2.items, ...p3.items].map((e) => e.id);
    expect(new Set(seenIds).size).toBe(5);

    // Filter by eventKind.
    expect(store.list({ eventKind: 'pr_merged_cleanup' }).items).toHaveLength(
      1,
    );

    // Invalid cursor / limit rejected with 400.
    expect(() => store.list({ cursor: 'bad-cursor' })).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
    expect(() => store.list({ limit: 101 })).toThrowError(
      expect.objectContaining({ status: 400 }),
    );

    // Revoking ws-b hides its episodes immediately and rejects scoped query with 403.
    visibleWorkspaces.delete('ws-b');
    expect(store.list().items.every((e) => e.workspaceId === 'ws-a')).toBe(
      true,
    );
    expect(() => store.list({ workspaceId: 'ws-b' })).toThrowError(
      expect.objectContaining({ status: 403 }),
    );

    // Clear per-workspace and global.
    expect(store.clear('ws-a')).toEqual({ deletedCount: 3 });
    expect(store.size()).toBe(2);
    expect(store.clear()).toEqual({ deletedCount: 2 });
    expect(store.size()).toBe(0);
  });

  it('canonicalizes prSignals, accepts long correlation keys, and refuses hard-linked or control-char stores', () => {
    const dir = makeTempDir('episodes-canonical-');
    const file = join(dir, 'episodes.json');
    const nowMs = 1_700_000_000_000;
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
    };
    const store = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });

    const first = store.append(
      baseEpisode({
        prSignals: ['unresolvedThreads', 'failingCi', 'failingCi', 'conflict'],
        recordedAt: nowMs,
      }),
    );
    expect(first.episode?.prSignals).toEqual([
      'conflict',
      'failingCi',
      'unresolvedThreads',
    ]);

    const longAuditKey = JSON.stringify([
      'w'.repeat(512),
      'audit',
      's'.repeat(512),
      'e'.repeat(512),
    ]);
    expect(longAuditKey.length).toBeGreaterThan(1024);
    const longKey = store.append(
      baseEpisode({
        correlationKey: longAuditKey,
        recordedAt: nowMs + 1,
      }),
    );
    expect(longKey.added).toBe(true);
    expect(longKey.episode?.correlationKey).toBe(longAuditKey);

    expect(() =>
      store.append(
        baseEpisode({
          correlationKey: 'k'.repeat(4097),
          recordedAt: nowMs + 2,
        }),
      ),
    ).toThrowError(expect.objectContaining({ status: 400 }));

    const reload = () =>
      createInboxEpisodeStore({
        file,
        visible: () => true,
        learning: () => learning,
        now: () => nowMs,
      });
    expect(reload().size()).toBe(2);

    if (process.platform !== 'win32') {
      const hardLink = join(dir, 'episodes-hardlink.json');
      linkSync(file, hardLink);
      expect(() =>
        createInboxEpisodeStore({
          file: hardLink,
          visible: () => true,
          learning: () => learning,
          now: () => nowMs,
        }),
      ).toThrowError(InboxEpisodeError);
      unlinkSync(hardLink);
    }

    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as {
      version: number;
      episodes: Array<Record<string, unknown>>;
    };
    snapshot.episodes[0]!['summary'] = 'bad\u0007summary';
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    expect(reload).toThrowError(
      expect.objectContaining({
        status: 503,
        message: 'Corrupt inbox episode store',
      }),
    );
  });

  it('live recorder writes nothing when disabled or unauthorized and never throws on write failure', () => {
    const dir = makeTempDir('episodes-recorder-');
    const file = join(dir, 'episodes.json');
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: false,
    };
    const visible = new Set(['ws-a']);
    const store = createInboxEpisodeStore({
      file,
      visible: (ws) => visible.has(ws),
      learning: () => learning,
      now: () => 1_700_000_000_000,
    });
    const onError = vi.fn();
    const recorder = createInboxEpisodeRecorder({
      store,
      learning: () => learning,
      visible: (ws) => visible.has(ws),
      now: () => 1_700_000_000_000,
      onError,
    });

    // Disabled -> zero writes, no file created.
    expect(
      recorder.recordCaseDecision({
        workspaceId: 'ws-a',
        correlationKey: 'k-1',
        eventKind: 'pr_attention',
        sessionOwnership: 'developer',
        hadActiveWatch: false,
        choice: 'accept',
        caseId: 'c-1',
        decisionId: 'd-1',
        summary: 'accepted',
      }),
    ).toBeUndefined();
    expect(existsSync(file)).toBe(false);

    // Enabled, unauthorized workspace -> zero writes.
    learning.enabled = true;
    expect(
      recorder.recordCaseDecision({
        workspaceId: 'ws-denied',
        correlationKey: 'k-2',
        eventKind: 'pr_attention',
        sessionOwnership: 'developer',
        hadActiveWatch: false,
        choice: 'reject',
        caseId: 'c-2',
        decisionId: 'd-2',
        summary: 'rejected',
      }),
    ).toBeUndefined();
    expect(existsSync(file)).toBe(false);

    // Enabled, authorized workspace -> captures decision, undo, and outcome hooks.
    const decided = recorder.recordCaseDecision({
      workspaceId: 'ws-a',
      correlationKey: 'k-3',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'agent_private',
      hadActiveWatch: false,
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'investigate_pr_ci',
      proposedMode: 'assist',
      policyIds: ['pol-1'],
      choice: 'reject',
      caseId: 'c-3',
      decisionId: 'd-3',
      summary: 'Operator rejected diagnosis',
      recordedAt: 1_700_000_000_001,
    });
    expect(decided).toMatchObject({
      source: 'live',
      humanAction: 'reject',
      outcome: 'escalated',
    });

    const undone = recorder.recordExecutorAction({
      workspaceId: 'ws-a',
      correlationKey: 'k-4',
      eventKind: 'pr_merged_cleanup',
      kind: 'undo',
      summary: 'Undid archive',
      recordedAt: 1_700_000_000_002,
    });
    expect(undone).toMatchObject({
      source: 'live',
      humanAction: 'undo',
      outcome: 'reverted',
    });

    const settled = recorder.recordCaseOutcome({
      workspaceId: 'ws-a',
      correlationKey: 'k-5',
      eventKind: 'pr_attention',
      sessionOwnership: 'agent_private',
      hadActiveWatch: false,
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'investigate_pr_ci',
      outcome: 'readonly_diagnosis_ready',
      caseId: 'c-5',
      summary: 'Diagnosis ready',
      recordedAt: 1_700_000_000_003,
    });
    expect(settled).toMatchObject({
      source: 'live',
      humanAction: 'none',
      outcome: 'readonly_diagnosis_ready',
    });
    expect(store.size()).toBe(3);

    // Disk failure must never throw and must notify onError.
    const failingRecorder = createInboxEpisodeRecorder({
      store: {
        append: () => {
          throw new Error('ENOSPC');
        },
      },
      learning: () => learning,
      visible: () => true,
      onError,
    });
    expect(() =>
      failingRecorder.recordCaseOutcome({
        workspaceId: 'ws-a',
        correlationKey: 'k-6',
        eventKind: 'pr_attention',
        sessionOwnership: 'developer',
        hadActiveWatch: false,
        outcome: 'completed',
        caseId: 'c-6',
        summary: 'Completed',
      }),
    ).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('evicts oldest episodes to keep the serialized store within the UTF-8 byte limit and reloads', () => {
    const dir = makeTempDir('episodes-size-cap-');
    const file = join(dir, 'episodes.json');
    const nowMs = 1_800_000_000_000;
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      maxEpisodes: 10000,
      retentionDays: 365,
    };
    const store = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    const policyIds = Array.from(
      { length: 10 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    const episode = (i: number) =>
      baseEpisode({
        correlationKey: JSON.stringify(['ws-a', 'pr', 'github.com/o/r', i + 1]),
        summary: '汉'.repeat(256),
        policyIds,
        recordedAt: nowMs - 10_000 + i,
      });
    expect(
      store.appendBatch(Array.from({ length: 9000 }, (_, i) => episode(i)))
        .addedEpisodes,
    ).toBe(9000);
    expect(
      store.appendBatch(
        Array.from({ length: 1000 }, (_, i) => episode(9000 + i)),
      ).addedEpisodes,
    ).toBe(1000);
    const bytes = lstatSync(file).size;
    expect(bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(bytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(store.size()).toBeLessThan(10000);
    const reloaded = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    expect(reloaded.size()).toBe(store.size());
    expect(reloaded.list({ limit: 1 }).items).toHaveLength(1);
  });

  it('rejects a single oversized episode without rewriting the store', () => {
    const dir = makeTempDir('episodes-single-oversized-');
    const file = join(dir, 'episodes.json');
    const nowMs = 1_800_000_000_000;
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      maxEpisodes: 10_000,
      retentionDays: 365,
    };
    const store = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    const base = store.append(baseEpisode({ recordedAt: nowMs }));
    expect(base.added).toBe(true);
    const sizeBefore = lstatSync(file).size;
    const policyIds = Array.from({ length: 34_000 }, (_, i) =>
      `p${String(i).padStart(8, '0')}`.padEnd(512, 'a'),
    );

    expect(() =>
      store.append(
        baseEpisode({
          correlationKey: 'k-oversized',
          policyIds,
          recordedAt: nowMs + 1,
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        status: 503,
        message: 'Inbox episode store is too large',
      }),
    );
    expect(store.size()).toBe(1);
    expect(lstatSync(file).size).toBe(sizeBefore);
    const reloaded = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    expect(reloaded.list().items).toEqual([base.episode]);
  });

  it('rejects an oversized episode between existing entries without evicting them', () => {
    const dir = makeTempDir('episodes-middle-oversized-');
    const file = join(dir, 'episodes.json');
    const nowMs = 1_800_000_000_000;
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      maxEpisodes: 10_000,
      retentionDays: 365,
    };
    const store = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    const earlier = store.append(
      baseEpisode({ correlationKey: 'k-earlier', recordedAt: nowMs - 2 }),
    );
    const later = store.append(
      baseEpisode({ correlationKey: 'k-later', recordedAt: nowMs }),
    );
    const sizeBefore = lstatSync(file).size;
    const policyIds = Array.from({ length: 34_000 }, (_, i) =>
      `p${String(i).padStart(8, '0')}`.padEnd(512, 'a'),
    );

    expect(() =>
      store.append(
        baseEpisode({
          correlationKey: 'k-middle',
          policyIds,
          recordedAt: nowMs - 1,
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        status: 503,
        message: 'Inbox episode store is too large',
      }),
    );
    expect(store.size()).toBe(2);
    expect(lstatSync(file).size).toBe(sizeBefore);
    const reloaded = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => nowMs,
    });
    expect(
      reloaded
        .list()
        .items.map((episode) => episode.id)
        .sort(),
    ).toEqual([earlier.episode!.id, later.episode!.id].sort());
  });

  it('keeps live records and retained ids when replaying mixed-source capacity backfill', () => {
    const dir = makeTempDir('episodes-mixed-capacity-');
    const file = join(dir, 'episodes.json');
    const timestamp = 1_800_000_000_000;
    const learning: InboxAgentLearningSettings = {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      maxEpisodes: 2,
      retentionDays: 365,
    };
    const store = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => timestamp + 1000,
    });
    const firstBackfill = store.appendBatch([
      baseEpisode({
        source: 'backfill',
        correlationKey: 'bf-102',
        summary: 'backfill 102',
        recordedAt: timestamp,
      }),
    ]);
    expect(firstBackfill.addedEpisodes).toBe(1);
    const live = store.append(
      baseEpisode({
        source: 'live',
        correlationKey: 'live-103',
        summary: 'live reject',
        humanAction: 'reject',
        outcome: 'escalated',
        recordedAt: timestamp,
      }),
    );
    expect(live.added).toBe(true);
    const liveId = live.episode!.id;
    const backfillInputs = [
      baseEpisode({
        source: 'backfill',
        correlationKey: 'bf-101',
        summary: 'backfill 101',
        recordedAt: timestamp,
      }),
      baseEpisode({
        source: 'backfill',
        correlationKey: 'bf-102',
        summary: 'backfill 102',
        recordedAt: timestamp,
      }),
    ];

    store.appendBatch(backfillInputs);
    const retainedAfterFirst = store
      .list()
      .items.map((episode) => episode.id)
      .sort();
    expect(retainedAfterFirst).toContain(liveId);
    for (let round = 0; round < 2; round++) {
      const repeat = store.appendBatch(backfillInputs);
      expect(repeat.addedEpisodes).toBe(0);
      const retained = store
        .list()
        .items.map((episode) => episode.id)
        .sort();
      expect(retained).toEqual(retainedAfterFirst);
      expect(retained).toContain(liveId);
    }
    const reloaded = createInboxEpisodeStore({
      file,
      visible: () => true,
      learning: () => learning,
      now: () => timestamp + 1000,
    });
    expect(
      reloaded
        .list()
        .items.map((episode) => episode.id)
        .sort(),
    ).toEqual(retainedAfterFirst);
  });
});
