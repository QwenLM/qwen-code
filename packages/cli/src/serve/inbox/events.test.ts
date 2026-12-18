/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BridgeSessionSummary,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { startInbox } from './collector.js';
import { InboxEvents } from './events.js';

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
  it('requires an observed completion edge, not cold idle, missing rows or reload', () => {
    const inbox = new InboxEvents();
    inbox.session('a', idle);
    inbox.session('a', { ...idle, hasActivePrompt: true });
    inbox.session('b', idle);
    expect(inbox.current(visible)).toEqual([]);
    inbox.session('a', idle);
    const completed = inbox.current(visible);
    expect(completed).toMatchObject([
      { kind: 'turn_completed', occurredAt: expect.any(Number) },
    ]);
    inbox.session('a', idle);
    expect(inbox.current(visible)).toEqual(completed);
    inbox.session('a', { ...idle, hasActivePrompt: true });
    inbox.session('a', { ...idle, createdAt: 'later' });
    expect(inbox.current(visible)).toEqual([]);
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
    const [first] = inbox.current(visible);
    expect(first?.kind).toBe('question_asked');
    question('secret-1');
    expect(inbox.current(visible)).toEqual([first]);
    question('secret-2');
    expect(inbox.current(visible)).toMatchObject([
      { id: first!.id, version: expect.not.stringMatching(first!.version) },
    ]);
    inbox.session('a', {
      ...idle,
      parentSessionId: 'parent',
      hasTurnError: true,
      turnError: { message: 'secret' },
    });
    expect(inbox.current(visible)).toMatchObject([
      { kind: 'sub_session_failed' },
    ]);
    expect(inbox.serialize()).not.toContain('secret');
    inbox.session('a', idle);
    expect(inbox.current(visible)).toEqual([]);
  });
  it('deduplicates PR and issue observations and re-versions a recurrence', () => {
    const inbox = new InboxEvents();
    inbox.issues([issue, issue]);
    inbox.prs('a', 's', [pr]);
    const initial = inbox.current(visible);
    expect(initial).toMatchObject([
      { kind: 'pr_attention' },
      { kind: 'daemon_issue' },
    ]);
    inbox.issues([{ ...issue, message: 'changed' }]);
    inbox.prs('a', 's', [
      { ...pr, activity: { ...pr.activity!, observedAt: 'later' } },
    ]);
    inbox.prs('a', 's', []);
    expect(inbox.current(visible)).toEqual(initial);
    expect(inbox.serialize()).not.toContain('secret');
    inbox.issues([]);
    inbox.issues([issue]);
    expect(inbox.current(new Set())[0]?.version).not.toBe(initial[1]!.version);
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
    expect(inbox.current(visible)[0]?.kind).toBe('pr_ready_to_merge');
    inbox.prs('a', 's', [{ ...pr, state: 'merged' }]);
    expect(inbox.current(visible)[0]?.kind).toBe('pr_merged_cleanup');
    inbox.prs('a', 's', [{ ...pr, state: 'closed' }]);
    expect(inbox.current(visible)).toHaveLength(1);
  });
  it('bounds event count and rejects corrupt or oversized snapshots', () => {
    const inbox = new InboxEvents();
    for (let i = 0; i <= 1000; i++)
      inbox.session('a', { ...idle, sessionId: `s${i}`, hasTurnError: true });
    const rows = JSON.parse(inbox.serialize());
    expect(rows).toHaveLength(1000);
    expect(rows[0].sessionId).toBe('s0');
    for (let i = 0; i <= 1000; i++)
      inbox.session('a', { ...idle, sessionId: `s${i}`, hasTurnError: true });
    expect(JSON.parse(inbox.serialize())).toEqual(rows);
    expect(new InboxEvents([...rows, rows[0]]).current(visible)).toEqual([]);
    expect(
      new InboxEvents([{ ...rows[0], workspaceId: undefined }]).current(
        visible,
      ),
    ).toEqual([]);
  });
});

describe('daemon sampling', () => {
  afterEach(() => vi.useRealTimers());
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
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await collector.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});
