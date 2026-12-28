/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  BridgeSessionSummary,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { startInbox } from './collector.js';
import { InboxEvents } from './events.js';
import { mkColdChats } from './inbox-fixtures.test-helper.js';
const { mkdtemp, readdir, readFile, rm, stat, writeFile } = fsp;

const idle: BridgeSessionSummary = {
  sessionId: 's',
  workspaceCwd: '/project',
  createdAt: '2026-12-01T01:00:00Z',
  clientCount: 0,
  hasActivePrompt: false,
  hasTurnError: false,
  isWaitingForPermission: false,
  isWaitingForUserQuestion: false,
};
const visible = new Set(['a']);
const pr: SessionPrInfo = {
  url: 'https://example.org/secret/pull/1',
  number: 1,
  state: 'open',
  activity: { observedAt: idle.createdAt, checks: 'failing' },
};
const issue = {
  code: 'system_overloaded',
  message: 'secret',
  severity: 'error',
} as const;

describe('InboxEvents', () => {
  it('changes PR attention versions when a stable reason key changes', () => {
    const inbox = new InboxEvents();
    const base = {
      ...pr,
      activity: {
        ...pr.activity!,
        headSha: 'head-a',
        inboxAttention: {
          headSha: 'head-a',
          observedAt: idle.createdAt,
          validUntil: '2026-12-01T01:10:00Z',
          complete: true,
          reasons: [
            {
              kind: 'ci' as const,
              key: 'run-1',
              state: 'action' as const,
              evidence: 'checks_failed',
            },
          ],
        },
      },
    };
    inbox.prs('a', 's', [base]);
    const first = inbox.current(visible, inbox.highWater)[0]!;
    const firstFingerprint = inbox.fingerprintOf(first.id);
    inbox.prs('a', 's', [
      {
        ...base,
        activity: {
          ...base.activity!,
          inboxAttention: {
            ...base.activity!.inboxAttention!,
            reasons: [
              {
                kind: 'ci' as const,
                key: 'run-2',
                state: 'action' as const,
                evidence: 'checks_failed',
              },
            ],
          },
        },
      },
    ]);
    const second = inbox.current(visible, inbox.highWater)[0]!;
    expect(second.version).not.toBe(first.version);
    expect(inbox.fingerprintOf(second.id)).not.toBe(firstFingerprint);
  });

  it('does not create an attention row for a complete waiting-only snapshot', () => {
    const inbox = new InboxEvents();
    inbox.prs('a', 's', [
      {
        ...pr,
        activity: {
          ...pr.activity!,
          headSha: 'head-a',
          checks: 'passing',
          mergeStateStatus: 'clean',
          observedAt: idle.createdAt,
          commentsObservedAt: idle.createdAt,
          reviewDecision: 'changes_requested',
          inboxAttention: {
            headSha: 'head-a',
            observedAt: idle.createdAt,
            validUntil: '2026-12-01T01:10:00Z',
            complete: true,
            reasons: [
              {
                kind: 'review',
                key: 'review-1',
                state: 'waiting',
                evidence: 'rerequested',
              },
            ],
          },
        },
      },
    ]);
    expect(inbox.current(visible, inbox.highWater)).toEqual([]);
  });

  it('requires an observed completion edge, not cold idle, missing rows or reload', () => {
    const inbox = new InboxEvents();
    inbox.session('a', idle);
    inbox.session('a', { ...idle, hasActivePrompt: true });
    inbox.session('b', idle);
    expect(inbox.current(visible, inbox.highWater)).toEqual([]);
    inbox.session('a', idle);
    const completed = inbox.current(visible, inbox.highWater);
    expect(completed).toMatchObject([
      { kind: 'turn_completed', occurredAt: expect.any(Number) },
    ]);
    inbox.session('a', idle);
    expect(inbox.current(visible, inbox.highWater)).toEqual(completed);
    inbox.session('a', { ...idle, hasActivePrompt: true });
    inbox.session('a', { ...idle, createdAt: 'later' });
    expect(inbox.current(visible, inbox.highWater)).toEqual([]);
  });
  it('tracks question identity and failure without retaining private content', () => {
    const inbox = new InboxEvents();
    const question = (requestId: string) =>
      inbox.session('a', {
        ...idle,
        hasActivePrompt: true,
        isWaitingForUserQuestion: true,
        pendingInteractions: [
          {
            requestId,
            kind: 'user_question',
            createdAt: idle.createdAt,
            title: 'secret',
            questions: [],
            options: [],
          },
        ],
      });
    question('secret-1');
    const [first] = inbox.current(visible, inbox.highWater);
    expect(first?.kind).toBe('question_asked');
    question('secret-1');
    expect(inbox.current(visible, inbox.highWater)).toEqual([first]);
    question('secret-2');
    expect(inbox.current(visible, inbox.highWater)).toMatchObject([
      { id: first!.id, version: expect.not.stringMatching(first!.version) },
    ]);
    inbox.session('a', {
      ...idle,
      parentSessionId: 'parent',
      hasTurnError: true,
      turnError: { message: 'secret' },
    });
    expect(inbox.current(visible, inbox.highWater)).toMatchObject([
      { kind: 'sub_session_failed' },
    ]);
    expect(inbox.serialize()).not.toContain('secret');
    inbox.session('a', idle);
    expect(inbox.current(visible, inbox.highWater)).toEqual([]);
  });
  it('deduplicates PR and issue observations and re-versions a recurrence', () => {
    const inbox = new InboxEvents();
    inbox.issues([issue, issue]);
    inbox.prs('a', 's', [pr]);
    const initial = inbox.current(visible, inbox.highWater);
    expect(initial).toMatchObject([
      { kind: 'pr_attention' },
      { kind: 'daemon_issue' },
    ]);
    inbox.issues([{ ...issue, message: 'changed' }]);
    inbox.prs('a', 's', [
      { ...pr, activity: { ...pr.activity!, observedAt: 'later' } },
    ]);
    inbox.prs('a', 's', []);
    expect(inbox.current(visible, inbox.highWater)).toEqual(initial);
    expect(inbox.serialize()).not.toContain('secret');
    inbox.issues([]);
    inbox.issues([issue]);
    expect(inbox.current(new Set(), inbox.highWater)[0]?.version).not.toBe(
      initial[1]!.version,
    );
    inbox.prs('a', 's', [
      {
        ...pr,
        activity: {
          observedAt: idle.createdAt,
          commentsObservedAt: idle.createdAt,
          mergeStateStatus: 'clean',
          checks: 'passing',
        },
      },
    ]);
    expect(inbox.current(visible, inbox.highWater)[0]?.kind).toBe(
      'pr_ready_to_merge',
    );
    inbox.prs('a', 's', [{ ...pr, state: 'merged' }]);
    expect(inbox.current(visible, inbox.highWater)[0]?.kind).toBe(
      'pr_merged_cleanup',
    );
    inbox.prs('a', 's', [{ ...pr, state: 'closed' }]);
    expect(inbox.current(visible, inbox.highWater)).toHaveLength(1);
    expect(inbox.closedIds()).toHaveLength(1);
    const closedRevision = inbox.revision;
    inbox.prs('a', 's', [{ ...pr, state: 'closed' }]);
    expect(inbox.revision).toBe(closedRevision);
    inbox.prs('a', 's', [pr]);
    expect(inbox.closedIds()).toEqual([]);
  });
  it('keeps snapshots restorable when a PR number exceeds the safe range', () => {
    const inbox = new InboxEvents();
    const invalid = { ...pr, number: Number.MAX_SAFE_INTEGER + 1 };
    inbox.prs('a', 's', [{ ...invalid, state: 'merged' }]);
    inbox.prs('a', 's', [{ ...invalid, state: 'closed' }]);
    inbox.prs('a', 'other', [pr]);
    const restored = new InboxEvents(JSON.parse(inbox.serialize()));
    expect(restored.restored).toBe(true);
    expect(restored.current(visible, restored.highWater)).toMatchObject([
      { sessionId: 'other', eventNumber: 1 },
    ]);
    expect(restored.lookup(1, visible)).toEqual(
      inbox.current(visible, inbox.highWater)[0],
    );
    restored.issues([issue]);
    expect(restored.current(visible, restored.highWater)[0]?.eventNumber).toBe(
      2,
    );
  });

  it('drops an invalid legacy PR row so a valid observation can bind again', () => {
    const boundPr = {
      ...pr,
      url: 'https://github.com/o/r/pull/7',
      number: 7,
    };
    const inbox = new InboxEvents();
    const firstOwner = {};
    inbox.prs('a', 's', [boundPr], firstOwner);
    const rows = JSON.parse(inbox.serialize()).rows;
    rows[0].pr = Number.MAX_SAFE_INTEGER + 1;
    const restored = new InboxEvents(rows);
    expect(restored.restored).toBe(true);
    expect(restored.current(visible, restored.highWater)).toEqual([]);
    const owner = {};
    restored.prs('a', 's', [boundPr], owner);
    const [event] = restored.current(visible, restored.highWater);
    expect(event).toMatchObject({
      eventNumber: 1,
      kind: 'pr_attention',
      summary: 'Pull request needs attention #7',
    });
    expect(restored.prBinding(event!, owner)).toEqual(boundPr);
    expect(restored.livePrAttention()).toHaveLength(1);
  });

  it('ignores an invalid PR report without clearing the existing observation', () => {
    const inbox = new InboxEvents();
    const owner = {};
    inbox.prs('a', 's', [pr], owner);
    const event = inbox.current(visible, inbox.highWater)[0]!;
    expect(inbox.prBinding(event, owner)).toEqual(pr);
    inbox.prs(
      'a',
      's',
      [{ ...pr, number: Number.MAX_SAFE_INTEGER + 1 }],
      owner,
    );
    expect(inbox.current(visible, inbox.highWater)).toEqual([event]);
    expect(inbox.prBinding(event, owner)).toEqual(pr);
  });

  it('backfills across workspaces and keeps displaced versions out of active evidence', () => {
    const original = new InboxEvents();
    original.prs('a', 's', [pr]);
    original.prs('b', 's', [{ ...pr, url: 'https://github.com/o/r/pull/1' }]);
    const { rows } = JSON.parse(original.serialize());
    for (const row of rows) delete row.eventNumber;
    const inbox = new InboxEvents(rows);
    expect(inbox.revision).toBeGreaterThan(0);
    const both = new Set(['a', 'b']);
    expect(
      inbox.current(both, inbox.highWater).map((e) => e.eventNumber),
    ).toEqual([2, 1]);
    const first = inbox.current(visible, inbox.highWater)[0]!;
    inbox.prs('a', 's', [pr]);
    expect(inbox.current(visible, inbox.highWater)).toEqual([first]);
    inbox.prs('a', 's', [{ ...pr, state: 'merged' }]);
    expect(inbox.current(visible, inbox.highWater)).toMatchObject([
      {
        id: first.id,
        version: expect.not.stringMatching(first.version),
        eventNumber: 3,
      },
    ]);
    inbox.removeSession('a', 's');
    const restored = new InboxEvents(JSON.parse(inbox.serialize()));
    expect(restored.lookup(1, visible)).toEqual(first);
    expect(restored.lookup(1, new Set())).toBeUndefined();
    expect(restored.lookup(3, visible)?.kind).toBe('pr_merged_cleanup');
    expect(restored.current(visible, restored.highWater)).toEqual([]);
    expect(restored.hasRow(first.id)).toBe(false);
    expect(restored.refs()).toHaveLength(1);
    expect(restored.livePrAttention().map((p) => p.workspaceId)).toEqual(['b']);
    restored.prs('a', 's', [pr]);
    expect(restored.current(visible, restored.highWater)[0]?.eventNumber).toBe(
      4,
    );
  });

  it('bounds retired versions and never recycles even with no active rows', () => {
    const inbox = new InboxEvents();
    for (let i = 0; i <= 1000; i++) {
      inbox.issues([issue]);
      inbox.issues([]);
    }
    const saved = JSON.parse(inbox.serialize());
    const restored = new InboxEvents(saved);
    expect(restored.lookup(1, visible)).toBeUndefined();
    expect(restored.lookup(2, visible)?.eventNumber).toBe(2);
    const historyRow = saved.history[0];
    expect(
      new InboxEvents({
        ...saved,
        rows: [{ ...historyRow, id: 'c'.repeat(64), version: randomUUID() }],
      }).restored,
    ).toBe(false);
    expect(
      new InboxEvents({
        ...saved,
        rows: [{ ...historyRow, eventNumber: 1 }],
      }).restored,
    ).toBe(false);
    restored.issues([issue]);
    expect(restored.current(visible, restored.highWater)[0]?.eventNumber).toBe(
      1002,
    );
    expect(new InboxEvents({ ...saved, highWater: 1 }).restored).toBe(false);
    const exhausted = new InboxEvents({
      ...saved,
      highWater: Number.MAX_SAFE_INTEGER,
    });
    expect(exhausted.restored).toBe(true);
    exhausted.issues([issue]);
    expect(exhausted.current(visible, exhausted.highWater)).toEqual([]);
  });

  it('bounds event count and rejects corrupt or oversized snapshots', () => {
    const inbox = new InboxEvents();
    for (let i = 0; i <= 1000; i++)
      inbox.session('a', { ...idle, sessionId: `s${i}`, hasTurnError: true });
    const { rows } = JSON.parse(inbox.serialize());
    expect(rows).toHaveLength(1000);
    expect(rows[0].sessionId).toBe('s0');
    for (let i = 0; i <= 1000; i++)
      inbox.session('a', { ...idle, sessionId: `s${i}`, hasTurnError: true });
    expect(JSON.parse(inbox.serialize()).rows).toEqual(rows);
    const duplicate = new InboxEvents([...rows, rows[0]]);
    expect(duplicate.current(visible, duplicate.highWater)).toEqual([]);
    const invalid = new InboxEvents([{ ...rows[0], workspaceId: undefined }]);
    expect(invalid.current(visible, invalid.highWater)).toEqual([]);
  });
});

describe('daemon sampling', () => {
  afterEach(() => vi.useRealTimers());
  it('notifies only on changes, including sidecars, visibility and removals', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'notify-'));
    const list = vi.fn<() => BridgeSessionSummary[]>(() => []);
    const { runtime, registry } = makeRegistry(list);
    const inbox = startInbox(
      registry,
      root,
      12345,
      async () => [issue],
      vi.fn(),
    );
    const changed = vi.fn();
    const unsubscribe = inbox.subscribe(changed);
    try {
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 1000; i++)
        inbox.observePrs(runtime as unknown as WorkspaceRuntime, 's', [pr]);
      expect(changed).toHaveBeenCalledTimes(2);
      runtime.trusted = false;
      await vi.advanceTimersByTimeAsync(6000);
      expect(changed).toHaveBeenCalledTimes(3);
      runtime.trusted = true;
      await vi.advanceTimersByTimeAsync(3000);
      list.mockReturnValue([{ ...idle, isArchived: true }]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).toHaveBeenCalledTimes(5);
      unsubscribe();
      list.mockReturnValue([{ ...idle, hasTurnError: true }]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).toHaveBeenCalledTimes(5);
    } finally {
      await inbox.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('collects without GET, keeps missing rows, rechecks trust, drains and restores private snapshots', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'inbox-'));
    const list = vi.fn<() => BridgeSessionSummary[]>(() => [
      { ...idle, isWaitingForPermission: true, prs: [pr] },
    ]);
    const runtime = {
      workspaceId: 'a',
      workspaceCwd: idle.workspaceCwd,
      trusted: true,
      bridge: { listWorkspaceSessions: list },
    };
    let present = true;
    const registry = {
      primary: runtime,
      list: () => (present ? [runtime] : []),
      getByWorkspaceId: () => (present ? runtime : undefined),
    } as unknown as WorkspaceRegistry;
    const warn = vi.fn();
    const health = vi.fn(async () => [issue]);
    const start = () => startInbox(registry, root, 12345, health, warn);
    let collector = start();
    try {
      collector.observePrs(runtime as unknown as WorkspaceRuntime, 's', [
        { ...pr, state: 'merged' },
      ]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(list).toHaveBeenCalledTimes(2);
      expect(collector.current().map((e) => e.kind)).toEqual([
        'daemon_issue',
        'pr_merged_cleanup',
        'permission_requested',
      ]);
      list.mockReturnValue([
        {
          ...idle,
          isWaitingForPermission: true,
          prs: [
            pr,
            { ...pr, url: 'https://example.org/secret/pull/2', number: 2 },
          ],
        },
      ]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(collector.current()[0]?.summary).toContain('#2');
      list.mockReturnValue([]);
      await vi.advanceTimersByTimeAsync(3000);
      const saved = collector.current();
      expect(saved).toHaveLength(4);
      runtime.trusted = false;
      expect(collector.current()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(list).toHaveBeenCalledTimes(4);
      runtime.trusted = true;
      present = false;
      expect(collector.current()).toHaveLength(1);
      await collector.stop();
      expect(vi.getTimerCount()).toBe(0);
      const dir = join(root, 'serve', 'inbox');
      const files = await readdir(dir);
      expect(files).toHaveLength(1);
      const file = join(dir, files[0]!);
      if (process.platform !== 'win32')
        expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await readFile(file, 'utf8')).not.toContain('secret');
      collector = start();
      expect(collector.current()).toHaveLength(1);
      present = true;
      expect(collector.current()).toEqual(saved);
      await collector.stop();
      await writeFile(file, '{broken');
      collector = start();
      expect(collector.current()).toEqual([]);
      expect(warn).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(3000);
      expect(collector.durable()).toBe(false);
      expect(collector.current()[0]?.kind).toBe('daemon_issue');
      expect(collector.current()[0]?.eventNumber).toBeUndefined();
      expect(await readFile(file, 'utf8')).toBe('{broken');
    } finally {
      await collector.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('persists resolved pr_attention tombstones across daemon restart and clears them on recurrence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resolved-pr-'));
    const { runtime, registry } = makeRegistry(() => []);
    const start = () =>
      startInbox(registry, root, 12345, async () => [], vi.fn());
    const r = runtime as unknown as WorkspaceRuntime;
    const first = start();
    try {
      first.observePrs(r, 's', [pr]);
      const ref = first.refs()[0]!;
      expect(first.resolvedPrAttention().size).toBe(0);
      first.observePrs(r, 's', [
        {
          ...pr,
          activity: {
            observedAt: '2099-01-01T00:00:01.000Z',
            commentsObservedAt: '2099-01-01T00:00:01.000Z',
            checks: 'pending',
          },
        },
      ]);
      expect(first.current()).toEqual([]);
      expect(first.resolvedPrAttention().get(ref.id)).toBe(ref.version);
      await first.stop();

      // Simulate daemon restart before daemon-agent reconcile settled the case.
      const second = start();
      expect(second.resolvedPrAttention().get(ref.id)).toBe(ref.version);
      // New sample of clean CI must not erase the restored tombstone.
      second.observePrs(r, 's', [
        {
          ...pr,
          activity: {
            observedAt: '2099-01-01T00:00:02.000Z',
            commentsObservedAt: '2099-01-01T00:00:02.000Z',
            checks: 'pending',
          },
        },
      ]);
      expect(second.resolvedPrAttention().get(ref.id)).toBe(ref.version);
      // Recurring failure clears the tombstone and persists the clear across another restart.
      second.observePrs(r, 's', [pr]);
      expect(second.resolvedPrAttention().size).toBe(0);
      await second.stop();
      const third = start();
      expect(third.resolvedPrAttention().size).toBe(0);
      await third.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('restores a full 1,000-entry tombstone sidecar above 64 KiB and cleans stale sidecars filtered by live rows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resolved-pr-cap-'));
    const { runtime, registry } = makeRegistry(() => []);
    const port = 12345;
    const scope = createHash('sha256')
      .update(JSON.stringify([runtime.workspaceCwd, port]))
      .digest('hex');
    const dir = join(root, 'serve', 'inbox');
    const sidecarFile = join(dir, `${scope}.json.resolved-pr.json`);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });

    const full = Array.from({ length: 1000 }, (_, i) => [
      createHash('sha256').update(`pr-${i}`).digest('hex'),
      randomUUID(),
    ]);
    const fullJson = JSON.stringify(full);
    expect(fullJson.length).toBeGreaterThan(64 * 1024);
    await writeFile(sidecarFile, fullJson, { mode: 0o600 });
    await fsp.chmod(sidecarFile, 0o600);

    const first = startInbox(registry, root, port, async () => [], vi.fn());
    expect(first.resolvedPrAttention().size).toBe(1000);
    await first.stop();

    // Seed a live row X in the main snapshot, then write a stale sidecar tombstone for X on disk.
    await writeFile(sidecarFile, '[]', { mode: 0o600 });
    const seed = startInbox(registry, root, port, async () => [], vi.fn());
    const r = runtime as unknown as WorkspaceRuntime;
    seed.observePrs(r, 's', [pr]);
    const ref = seed.refs()[0]!;
    await seed.stop(); // main snapshot now has row X

    await writeFile(sidecarFile, JSON.stringify([[ref.id, ref.version]]), {
      mode: 0o600,
    });
    await fsp.chmod(sidecarFile, 0o600);
    const second = startInbox(registry, root, port, async () => [], vi.fn());
    expect(second.resolvedPrAttention().size).toBe(0); // skipped: row X is still live
    await second.stop();
    const onDisk = await readFile(sidecarFile, 'utf8');
    expect(JSON.parse(onDisk)).toEqual([]); // disk sidecar reconciled to in-memory map

    const third = startInbox(registry, root, port, async () => [], vi.fn());
    expect(third.resolvedPrAttention().size).toBe(0);
    await third.stop();
    await rm(root, { recursive: true, force: true });
  });

  it('prunes archived live rows, expired completed events, and symlink or missing cold sessions on disk', async () => {
    const ev = new InboxEvents();
    ev.session('a', { ...idle, hasActivePrompt: true });
    ev.session('a', idle);
    expect(ev.current(visible, ev.highWater)).toHaveLength(1);
    ev.pruneCompleted(Date.now() + 86_400_000);
    expect(ev.current(visible, ev.highWater)).toEqual([]);

    let liveRows: BridgeSessionSummary[] = [];
    const f = await mkColdChats('inbox-prune-', {
      workspaceId: 'a',
      bridge: { listWorkspaceSessions: () => liveRows },
    });
    try {
      await f.writeRec('reg');
      await f.linkRec('sym');
      const reg = {
        primary: f.rt,
        list: () => [f.rt],
        getByWorkspaceId: () => f.rt,
      } as unknown as WorkspaceRegistry;
      const open = () =>
        startInbox(reg, f.base, 22222, async () => [], vi.fn());
      const merged = [{ ...pr, state: 'merged' as const }];
      const c = open();
      for (const s of ['reg', 'sym', 'gone']) c.observePrs(f.rt, s, merged);
      expect(c.current().map((e) => e.sessionId)).toEqual(['reg']);
      await c.stop();
      const seeded = new InboxEvents();
      for (const s of ['reg', 'sym', 'gone']) seeded.prs('a', s, merged);
      const dir = join(f.base, 'serve', 'inbox');
      await writeFile(join(dir, (await readdir(dir))[0]!), seeded.serialize(), {
        mode: 0o600,
      });
      const c2 = open();
      await vi.waitFor(() =>
        expect(c2.current().map((e) => e.sessionId)).toEqual(['reg']),
      );
      await c2.stop();
      liveRows = [
        { ...idle, sessionId: 'reg', workspaceCwd: f.ws, isArchived: true },
      ];
      const c3 = open();
      expect(c3.current()).toEqual([]);
      await c3.stop();
    } finally {
      await rm(f.base, { recursive: true, force: true });
    }
  });

  it('purges observedSidecars on removeSession so archive then unarchive re-ingests row.prs on next sample', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'inbox-unarchive-'));
    const other: BridgeSessionSummary = {
      ...idle,
      sessionId: 'other',
      prs: [pr],
    };
    let rows: BridgeSessionSummary[] = [{ ...idle, prs: [pr] }, other];
    const rt = {
      workspaceId: 'a',
      workspaceCwd: idle.workspaceCwd,
      trusted: true,
      bridge: { listWorkspaceSessions: () => rows },
    } as unknown as WorkspaceRuntime;
    const reg = {
      primary: rt,
      list: () => [rt],
      getByWorkspaceId: () => rt,
    } as unknown as WorkspaceRegistry;
    const c = startInbox(reg, root, 33333, async () => [], vi.fn());
    const ids = () =>
      c
        .current()
        .map((e) => `${e.sessionId}:${e.kind}`)
        .sort();
    try {
      const merged = [{ ...pr, state: 'merged' as const }];
      for (const sid of ['s', 'other']) c.observePrs(rt, sid, merged);
      rows = [{ ...idle, isArchived: true, prs: [pr] }, other];
      await vi.advanceTimersByTimeAsync(3000);
      expect(ids()).toEqual(['other:pr_merged_cleanup']);
      rows = [{ ...idle, isArchived: false, prs: [pr] }, other];
      await vi.advanceTimersByTimeAsync(3000);
      expect(ids()).toEqual(['other:pr_merged_cleanup', 's:pr_attention']);
    } finally {
      await c.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('notifies on write failure, trust changes and durable recovery at the same revision', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'notify-failure-'));
    const { runtime, registry } = makeRegistry(() => []);
    const inbox = startInbox(registry, root, 12345, async () => [], vi.fn());
    const changed = vi.fn();
    const unsubscribe = inbox.subscribe(changed);
    const dir = join(root, 'serve', 'inbox');
    try {
      inbox.observePrs(runtime as unknown as WorkspaceRuntime, 's', [pr]);
      expect(changed).toHaveBeenCalledTimes(1);
      await rm(dir, { recursive: true, force: true });
      await writeFile(dir, 'blocked');
      inbox.observePrs(runtime as unknown as WorkspaceRuntime, 's', [
        { ...pr, activity: { ...pr.activity!, headSha: 'b' } },
      ]);
      expect(changed).toHaveBeenCalledTimes(2);
      expect(inbox.current()[0]?.eventNumber).toBeUndefined();
      expect(inbox.lookup(2)).toBeUndefined();
      expect(inbox.lookup(1)?.eventNumber).toBe(1);
      runtime.trusted = false;
      expect(inbox.lookup(1)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).toHaveBeenCalledTimes(3);
      await rm(dir, { force: true });
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).toHaveBeenCalledTimes(4);
      expect(inbox.lookup(2)).toBeUndefined();
      runtime.trusted = true;
      expect(inbox.lookup(2)?.eventNumber).toBe(2);
      expect(inbox.lookup(2)).toEqual(inbox.current()[0]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(3000);
      expect(changed).toHaveBeenCalledTimes(5);
      unsubscribe();
    } finally {
      unsubscribe();
      await inbox.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('defers observePrs snapshot writes until the next sample without subscribers', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'notify-batch-'));
    const { runtime, registry } = makeRegistry(() => []);
    const inbox = startInbox(registry, root, 12345, async () => [], vi.fn());
    const dir = join(root, 'serve', 'inbox');
    try {
      for (let i = 0; i < 5; i++) {
        inbox.observePrs(runtime as unknown as WorkspaceRuntime, `s${i}`, [
          {
            ...pr,
            number: i + 1,
            url: `https://example.org/secret/pull/${i + 1}`,
          },
        ]);
      }
      await expect(readdir(dir)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(3000);
      const files = await readdir(dir);
      expect(files).toHaveLength(1);
      const { rows } = JSON.parse(await readFile(join(dir, files[0]!), 'utf8'));
      expect(rows).toHaveLength(5);
    } finally {
      await inbox.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('repairs a poisoned legacy array during upgrade without reusing numbers', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'inbox-legacy-poison-'));
    const port = 23456;
    const { registry } = makeRegistry(() => []);
    const scope = createHash('sha256')
      .update(JSON.stringify([idle.workspaceCwd, port]))
      .digest('hex');
    const dir = join(root, 'serve', 'inbox');
    const file = join(dir, `${scope}.json`);
    const seed = new InboxEvents();
    seed.prs('a', 's', [pr]);
    seed.issues([issue]);
    const rows = JSON.parse(seed.serialize()).rows;
    rows[0].pr = Number.MAX_SAFE_INTEGER + 1;
    rows.push({ ...rows[1] });
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(rows), { mode: 0o600 });
    let inbox = startInbox(registry, root, port, async () => [issue], vi.fn());
    try {
      expect(inbox.restored).toBe(true);
      expect(inbox.durable()).toBe(true);
      const stored = JSON.parse(await readFile(file, 'utf8'));
      expect(stored.rows).toHaveLength(1);
      expect(
        stored.rows
          .map((row: { eventNumber: number }) => row.eventNumber)
          .sort(),
      ).toEqual([1]);
      expect(JSON.stringify(stored)).not.toContain(
        String(Number.MAX_SAFE_INTEGER + 1),
      );
      expect(
        inbox
          .current()
          .map((e) => e.eventNumber)
          .sort(),
      ).toEqual([1]);
    } finally {
      await inbox.stop();
    }
    inbox = startInbox(registry, root, port, async () => [issue], vi.fn());
    const unsubscribe = inbox.subscribe(() => {});
    try {
      expect(inbox.restored).toBe(true);
      expect(
        inbox
          .current()
          .map((e) => e.eventNumber)
          .sort(),
      ).toEqual([1]);
      inbox.observePrs(registry.primary as unknown as WorkspaceRuntime, 's2', [
        {
          ...pr,
          number: 42,
          url: 'https://github.com/o/r/pull/42',
        },
      ]);
      const added = inbox.current().find((e) => e.sessionId === 's2');
      expect(added?.eventNumber).toBe(2);
      expect(added?.summary).toContain('#42');
      expect(inbox.lookup(2)).toEqual(added);
      expect(inbox.prBinding(added!)).toMatchObject({
        number: 42,
        url: 'https://github.com/o/r/pull/42',
      });
      expect(inbox.livePrAttention()).toHaveLength(1);
    } finally {
      unsubscribe();
      await inbox.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps legacy backfilled numbers unpublished until the upgrade is durable',
    async () => {
      vi.useFakeTimers();
      const root = await mkdtemp(join(tmpdir(), 'inbox-legacy-gate-'));
      const port = 23457;
      const { registry } = makeRegistry(() => []);
      const scope = createHash('sha256')
        .update(JSON.stringify([idle.workspaceCwd, port]))
        .digest('hex');
      const dir = join(root, 'serve', 'inbox');
      const file = join(dir, `${scope}.json`);
      const seed = new InboxEvents();
      seed.issues([issue]);
      const rows = JSON.parse(seed.serialize()).rows;
      for (const row of rows) delete row.eventNumber;
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(file, JSON.stringify(rows), { mode: 0o600 });
      await fsp.chmod(dir, 0o500);
      let inbox = startInbox(
        registry,
        root,
        port,
        async () => [issue],
        vi.fn(),
      );
      try {
        expect(inbox.restored).toBe(true);
        expect(inbox.durable()).toBe(false);
        expect(inbox.current()).toMatchObject([{ kind: 'daemon_issue' }]);
        expect(inbox.current()[0]?.eventNumber).toBeUndefined();
        expect(inbox.lookup(1)).toBeUndefined();
        await fsp.chmod(dir, 0o700);
        await vi.advanceTimersByTimeAsync(3000);
        expect(inbox.durable()).toBe(true);
        expect(inbox.current()[0]?.eventNumber).toBe(1);
        expect(inbox.lookup(1)).toEqual(inbox.current()[0]);
      } finally {
        await fsp.chmod(dir, 0o700).catch(() => {});
        await inbox.stop();
      }
      const stored = JSON.parse(await readFile(file, 'utf8'));
      expect(stored).toMatchObject({
        highWater: 1,
        rows: [{ eventNumber: 1 }],
      });
      inbox = startInbox(registry, root, port, async () => [issue], vi.fn());
      try {
        expect(inbox.restored).toBe(true);
        expect(inbox.current()[0]?.eventNumber).toBe(1);
      } finally {
        await inbox.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'recovers writable after a rejected snapshot file is removed',
    async () => {
      vi.useFakeTimers();
      const root = await mkdtemp(join(tmpdir(), 'inbox-restore-recover-'));
      const port = 23458;
      const { runtime, registry } = makeRegistry(() => []);
      const scope = createHash('sha256')
        .update(JSON.stringify([idle.workspaceCwd, port]))
        .digest('hex');
      const dir = join(root, 'serve', 'inbox');
      const file = join(dir, `${scope}.json`);
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(file, '[]', { mode: 0o600 });
      await fsp.chmod(file, 0o644);
      const warn = vi.fn();
      const inbox = startInbox(registry, root, port, async () => [], warn);
      const unsubscribe = inbox.subscribe(() => {});
      try {
        expect(inbox.restored).toBe(false);
        expect(inbox.durable()).toBe(false);
        expect(warn).toHaveBeenCalled();
        inbox.observePrs(runtime as unknown as WorkspaceRuntime, 's', [pr]);
        expect(inbox.durable()).toBe(false);
        expect(inbox.current()[0]?.eventNumber).toBeUndefined();
        expect(inbox.lookup(1)).toBeUndefined();
        await rm(file);
        await vi.advanceTimersByTimeAsync(3000);
        expect(inbox.durable()).toBe(true);
        expect(inbox.current()[0]?.eventNumber).toBe(1);
        expect(inbox.lookup(1)).toEqual(inbox.current()[0]);
        expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
          highWater: 1,
        });
      } finally {
        unsubscribe();
        await inbox.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('tracks resolved pr_attention versions when CI clears or PR closes and clears on recurrence', () => {
    const inbox = new InboxEvents();
    inbox.prs('a', 's', [pr]);
    const first = inbox.current(visible, inbox.highWater)[0]!;
    expect(first.kind).toBe('pr_attention');
    expect(inbox.resolvedPrAttention().size).toBe(0);

    // Unfresh check refresh must not falsely clear or mark pr_attention resolved.
    inbox.prs('a', 's', [
      {
        ...pr,
        activity: {
          observedAt: '2026-01-01T00:05:00.000Z',
          commentsObservedAt: '2026-01-01T00:01:00.000Z',
          checks: 'pending',
        },
      },
    ]);
    expect(inbox.current(visible, inbox.highWater)).toHaveLength(1);
    expect(inbox.resolvedPrAttention().size).toBe(0);

    // Fresh non-failing observation removes pr_attention and records its version.
    inbox.prs('a', 's', [
      {
        ...pr,
        activity: {
          observedAt: '2026-01-01T00:06:00.000Z',
          commentsObservedAt: '2026-01-01T00:06:00.000Z',
          checks: 'pending',
        },
      },
    ]);
    expect(inbox.current(visible, inbox.highWater)).toEqual([]);
    expect(inbox.resolvedPrAttention().get(first.id)).toBe(first.version);

    // A later CI failure on the same PR clears the resolved marker and emits a new version.
    inbox.prs('a', 's', [
      {
        ...pr,
        activity: {
          observedAt: '2026-01-01T00:07:00.000Z',
          headSha: 'new-head-sha',
          checks: 'failing',
        },
      },
    ]);
    const second = inbox.current(visible, inbox.highWater)[0]!;
    expect(second.kind).toBe('pr_attention');
    expect(second.version).not.toBe(first.version);
    expect(inbox.resolvedPrAttention().has(second.id)).toBe(false);

    // Closing the PR while pr_attention is active records the closed version as resolved.
    inbox.prs('a', 's', [{ ...pr, state: 'closed' }]);
    expect(inbox.current(visible, inbox.highWater)).toEqual([]);
    expect(inbox.resolvedPrAttention().get(second.id)).toBe(second.version);
  });
});

const makeRegistry = (list: () => unknown[]) => {
  const runtime = {
    workspaceId: 'a',
    workspaceCwd: idle.workspaceCwd,
    trusted: true,
    bridge: { listWorkspaceSessions: list },
  };
  const registry = {
    primary: runtime,
    list: () => [runtime],
    getByWorkspaceId: () => runtime,
  } as unknown as WorkspaceRegistry;
  return { runtime, registry };
};

it('livePrAttention reports all live pr_attention rows including roles filtered from evidence, with correlation keys and heads', () => {
  const inbox = new InboxEvents();
  const url = 'https://github.com/o/r/pull/7';
  const prA = {
    url,
    number: 7,
    state: 'open',
    source: 'create',
    activity: {
      observedAt: idle.createdAt,
      checks: 'failing',
      headSha: 'a'.repeat(40),
    },
  } as SessionPrInfo;
  const prB = { ...prA, role: 'verify' } as SessionPrInfo;
  const owner = {};
  inbox.prs('w', 'sA', [prA], owner);
  inbox.prs('w', 'sB', [prB], owner);
  const live = inbox.livePrAttention();
  expect(live).toHaveLength(2);
  expect(new Set(live.map((p) => p.correlationKey))).toEqual(
    new Set([JSON.stringify(['w', 'pr', 'github.com/o/r', 7])]),
  );
  expect(live.every((p) => p.headSha === 'a'.repeat(40))).toBe(true);

  const nowIso = '2099-01-01T00:00:01.000Z';
  inbox.prs(
    'w',
    'sA',
    [
      {
        ...prA,
        activity: {
          ...prA.activity!,
          checks: 'passing',
          observedAt: nowIso,
          commentsObservedAt: nowIso,
        },
      },
    ],
    owner,
  );
  const remaining = inbox.livePrAttention();
  expect(remaining).toHaveLength(1);
  expect(remaining[0]?.correlationKey).toBe(live[0]!.correlationKey);

  // After snapshot restore (empty observed WeakMap), headSha is still known from the row.
  const restored = new InboxEvents(JSON.parse(inbox.serialize()));
  const restoredLive = restored.livePrAttention();
  expect(restoredLive).toHaveLength(1);
  expect(restoredLive[0]?.headSha).toBe('a'.repeat(40));
  expect(restoredLive[0]?.correlationKey).toBe(live[0]!.correlationKey);
});
