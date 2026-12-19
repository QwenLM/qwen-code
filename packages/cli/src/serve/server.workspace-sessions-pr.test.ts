/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fakeBridge, WS_BOUND } from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect } from 'vitest';
import { listWorkspaceSessionsForResponse } from './server.js';
import {
  invalidateWorkspaceSessionListCache,
  listLiveWorkspaceSessionsForResponse,
} from './server/session-list.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  SESSION_PR_LIST_LIMIT,
  updateSessionPrStates,
  writeSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  useSessionRuntime,
  writeStoredSession,
} from './__tests__/server-session-fixture.js';

describe('createServeApp', () => {
  describe('GET /workspace/:id/sessions', () => {
    useSessionRuntime('qwen-serve-sessions-');

    it('merges sidecar pr history with the live entry bindings on list', async () => {
      // The live entry only knows bindings from this daemon lifetime; the
      // sidecar holds the full history. Binding A pre-restart, restarting
      // (live entry resets), then binding B must still list [A, B] — the
      // stacked-PR-across-restart case.
      const id = '550e8400-e29b-41d4-a716-446655440003';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9500,
        url: 'https://github.com/o/r/pull/9500',
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [{ number: 9517, url: 'https://github.com/o/r/pull/9517' }],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs?.map((p) => p.number)).toEqual([9500, 9517]);
    });

    it('keeps sidecar binding-time order when a persisted-only binding is newer', async () => {
      // Mixed-writer ordering: GitDialog binds #9500 (enters the live entry
      // AND the sidecar), then the shell hook binds #9517 — the hook writes
      // the sidecar directly but never updates the live entry, so the live
      // entry stays [9500] while the sidecar is [9500, 9517]. The merged
      // list must keep the sidecar's binding-time order [9500, 9517]
      // (last = latest); positional concatenation (persisted-only first)
      // would flip it to [9517, 9500] and render the OLDER PR as latest.
      const id = '550e8400-e29b-41d4-a716-446655440006';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9500,
        url: 'https://github.com/o/r/pull/9500',
      });
      await upsertSessionPr(sidecarPath, {
        number: 9517,
        url: 'https://github.com/o/r/pull/9517',
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            // Live entry only saw the GitDialog binding; the shell-hook
            // binding (9517) is persisted-only.
            prs: [{ number: 9500, url: 'https://github.com/o/r/pull/9500' }],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs?.map((p) => p.number)).toEqual([9500, 9517]);
    });

    it('drops a live-only binding the sidecar evicted at the cap', async () => {
      // Sidecar-only writers (shell hook) evict the oldest binding once the
      // cap overflows while the live entry still holds it; the merge must
      // not re-append that evicted binding as the session's latest.
      const id = '550e8400-e29b-41d4-a716-446655440007';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      for (
        let prNumber = 9501;
        prNumber <= 9500 + SESSION_PR_LIST_LIMIT;
        prNumber++
      ) {
        await upsertSessionPr(sidecarPath, {
          number: prNumber,
          url: `https://github.com/o/r/pull/${prNumber}`,
        });
      }
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              { number: 9500, url: 'https://github.com/o/r/pull/9500' },
              { number: 9501, url: 'https://github.com/o/r/pull/9501' },
              { number: 9501, url: 'https://github.com/o/other/pull/9501' },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs).toHaveLength(SESSION_PR_LIST_LIMIT);
      expect(merged?.prs?.map((p) => p.number)).toEqual(
        Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) => 9501 + i),
      );
    });

    it('dedupes the same PR on merge, keeping the live spelling', async () => {
      // Overlap is the common production case (a route binding is persisted
      // AND enters the live entry). Without the identity check the
      // merged list duplicates the number and the badge renders `#9517 +1`
      // for a one-PR session. The two spellings name the SAME PR (canonical
      // urls are equal — a query is a cache-buster), so the live spelling
      // is kept; only a canonically different url is another PR and hands
      // the row to the sidecar (see the re-bind test below).
      const id = '550e8400-e29b-41d4-a716-446655440004';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9517,
        url: 'https://github.com/o/r/pull/9517',
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              { number: 9517, url: 'https://github.com/o/r/pull/9517?v=2' },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs).toEqual([
        { number: 9517, url: 'https://github.com/o/r/pull/9517?v=2' },
      ]);
    });

    it('prefers the sidecar state over the live bind-time state on merge', async () => {
      // The refresh timer rewrites `state` in the sidecar while the live
      // entry keeps the bind-time snapshot — otherwise a live session's PR
      // would never show as merged until daemon restart.
      const id = '550e8400-e29b-41d4-a716-44665544a005';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9517,
        url: 'https://github.com/o/r/pull/9517',
        state: 'merged',
      });
      // The issue snapshot is likewise sweep-written and sidecar-only.
      const issues = [
        {
          number: 7,
          url: 'https://github.com/o/r/issues/7',
          state: 'completed' as const,
        },
      ];
      await updateSessionPrStates(
        sidecarPath,
        new Map([[9517, { url: 'https://github.com/o/r/pull/9517', issues }]]),
      );
      // The TTL cache would otherwise keep serving a scan taken before this
      // test's sidecar write.
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              {
                number: 9517,
                url: 'https://github.com/o/r/pull/9517',
                state: 'open' as const,
              },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs).toEqual([
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          state: 'merged',
          issues,
        },
      ]);
    });

    it('keeps the sidecar binding over a live re-bind of another repository', async () => {
      // A same-numbered entry at a DIFFERENT canonical url is another PR.
      // The sidecar row wins wholesale, carrying its OWN snapshot — repo-a's
      // issues never ride onto repo-b's PR, which is the invariant here.
      // The sidecar is the durable authority: sidecar-only writers (the
      // shell hook binding from the session child process, backfill) re-bind
      // without ever touching the live entry, so a live-wins merge would
      // serve the stale binding indefinitely; the route bind paths mutate
      // the live entry first, but reconcile it to the persisted list in the
      // same request (setSessionPrs), so that window is sub-second and
      // self-heals.
      const id = '550e8400-e29b-41d4-a716-44665544a006';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 42,
        url: 'https://github.com/repo-a/o/pull/42',
        state: 'merged',
      });
      await updateSessionPrStates(
        sidecarPath,
        new Map([
          [
            42,
            {
              url: 'https://github.com/repo-a/o/pull/42',
              issues: [
                { number: 7, url: 'https://github.com/repo-a/o/issues/7' },
              ],
            },
          ],
        ]),
      );
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [{ number: 42, url: 'https://github.com/repo-b/o/pull/42' }],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs).toEqual([
        {
          number: 42,
          url: 'https://github.com/repo-a/o/pull/42',
          state: 'merged',
          issues: [{ number: 7, url: 'https://github.com/repo-a/o/issues/7' }],
        },
      ]);
    });

    it('inherits the sidecar snapshot across a canonical-equal url spelling', async () => {
      // The live entry may spell the same PR with a query or trailing
      // slash; the gate compares canonical urls, not bytes.
      const id = '550e8400-e29b-41d4-a716-44665544a008';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      const issues = [{ number: 7, url: 'https://github.com/o/r/issues/7' }];
      await writeSessionPrs(sidecarPath, [
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          createdAt: '2026-05-17T12:00:01.000Z',
          state: 'merged',
          issues,
        },
      ]);
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              {
                number: 9517,
                url: 'https://github.com/o/r/pull/9517?v=2',
                state: 'open' as const,
              },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs).toEqual([
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517?v=2',
          state: 'merged',
          issues,
        },
      ]);
    });

    it.each([
      { persisted: 'ab', live: 'a' },
      { persisted: 'ab', live: 'ba' },
      { persisted: 'ab', live: 'c' },
      { persisted: 'a', live: 'ab' },
    ])(
      'keeps same-numbered PRs and their own snapshots (sidecar $persisted, live $live)',
      async ({ persisted, live }) => {
        // A hand-edited sidecar may contain the same PR number in two repos.
        const id = '550e8400-e29b-41d4-a716-44665544a007';
        await writeStoredSession({
          sessionId: id,
          cwd: WS_BOUND,
          timestamp: '2026-05-17T12:00:00.000Z',
          prompt: 'stored prompt',
          mtime: new Date('2026-05-17T12:00:05.000Z'),
        });
        const service = new SessionService(WS_BOUND);
        const sidecarPath = service.getPrSessionPathForArchiveState(
          id,
          'active',
        );
        const issues = [
          { number: 7, url: 'https://github.com/repo-a/o/issues/7' },
        ];
        const b = 'https://github.com/repo-b/o/pull/42';
        const c = 'https://github.com/repo-c/o/pull/42';
        const liveA = 'https://github.com/REPO-A/o/pull/42/?view=1';
        const liveUrls: Record<string, string> = { a: liveA, b, c };
        const snapshot = {
          state: 'merged' as const,
          activity: { observedAt: '2026-05-17T12:01:00.000Z' },
          issues,
        };
        const storedA = {
          number: 42,
          url: 'https://github.com/repo-a/o/pull/42',
          createdAt: '2026-05-17T12:00:01.000Z',
          ...snapshot,
        };
        const storedB = {
          number: 42,
          url: b,
          createdAt: '2026-05-17T12:00:02.000Z',
        };
        await writeSessionPrs(
          sidecarPath,
          persisted === 'ab' ? [storedA, storedB] : [storedA],
        );
        invalidateWorkspaceSessionListCache({
          runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
          workspaceCwd: WS_BOUND,
          archiveStates: ['active'],
        });
        const bridge = fakeBridge({
          listImpl: () => [
            {
              sessionId: id,
              workspaceCwd: WS_BOUND,
              createdAt: '2026-05-17T12:00:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
              prs: Array.from(live, (repo) => ({
                number: 42,
                url: liveUrls[repo],
                state: 'open' as const,
              })),
            },
          ],
        });

        const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

        const merged = result.sessions.find((s) => s.sessionId === id);
        expect(merged?.prs).toEqual([
          {
            number: 42,
            url: live.includes('a') ? liveA : storedA.url,
            ...snapshot,
          },
          {
            number: 42,
            url: b,
            ...(live.includes('b') ? { state: 'open' } : {}),
          },
          ...(live.includes('c')
            ? [{ number: 42, url: c, state: 'open' }]
            : []),
        ]);
      },
    );

    it('serves the persisted entry while a cross-repo re-bind is in flight', async () => {
      // The same number in another repository is another PR. The sidecar is
      // the append-only binding-time record, so a conflicted number is
      // served from it: persisted url and the state resolved for that url.
      // A live entry can only be NEWER inside the metadata bind route's
      // live-write/sidecar-write window, and that race is bounded to one
      // listing because the route invalidates the session-list cache after
      // its sidecar write; serving the live url instead would keep a stale
      // live entry's repo visible after a sidecar-only re-bind landed.
      const id = '550e8400-e29b-41d4-a716-446655440008';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 5,
        url: 'https://github.com/repo-a/r/pull/5',
        state: 'merged',
      });
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [{ number: 5, url: 'https://github.com/repo-b/r/pull/5' }],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs).toEqual([
        {
          number: 5,
          url: 'https://github.com/repo-a/r/pull/5',
          state: 'merged',
        },
      ]);
    });

    it('keeps every newest live-only binding below the persisted cap', async () => {
      // The live-only append gate must key on the PERSISTED size: below the
      // cap a live-only entry is genuinely the newest binding (eviction
      // only happens at the cap). Gating on the running merged length drops
      // the newest bindings once the total fills up, and the badge's
      // last-is-latest render shows the wrong PR until the next fresh
      // listing. The final slice evicts the oldest persisted entry instead.
      const id = '550e8400-e29b-41d4-a716-446655440009';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      for (let prNumber = 1; prNumber <= 8; prNumber++) {
        await upsertSessionPr(sidecarPath, {
          number: prNumber,
          url: `https://github.com/o/r/pull/${prNumber}`,
        });
      }
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              { number: 101, url: 'https://github.com/o/r/pull/101' },
              { number: 102, url: 'https://github.com/o/r/pull/102' },
              { number: 103, url: 'https://github.com/o/r/pull/103' },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      expect(merged?.prs).toHaveLength(SESSION_PR_LIST_LIMIT);
      expect(merged?.prs?.map((p) => p.number)).toEqual([
        2, 3, 4, 5, 6, 7, 8, 101, 102, 103,
      ]);
    });

    it('serves the persisted url when a sidecar-only writer re-bound a number', async () => {
      // The shell hook / backfill re-bind a number by rewriting the sidecar
      // alone; the live entry keeps the stale url until daemon restart. The
      // merge must serve the persisted (re-bound) url, not the live one.
      const id = '550e8400-e29b-41d4-a716-44665544a010';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 1,
        url: 'https://github.com/o/r/pull/1',
      });
      await upsertSessionPr(sidecarPath, {
        number: 5,
        url: 'https://github.com/repo-b/r/pull/5',
      });
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              { number: 1, url: 'https://github.com/o/r/pull/1' },
              // Two spellings of the old PR are still a single rebind.
              { number: 5, url: 'https://github.com/REPO-A/r/pull/5/?v=1' },
              {
                number: 5,
                url: 'https://github.com/repo-a/r/pull/5',
                state: 'open' as const,
              },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const merged = result.sessions.find((s) => s.sessionId === id);
      // The re-bind's url wins; the live state belonged to the OLD url and
      // must not carry over to another repo's PR.
      expect(merged?.prs?.map((p) => p.url)).toEqual([
        'https://github.com/o/r/pull/1',
        'https://github.com/repo-b/r/pull/5',
      ]);
      expect(merged?.prs?.[1]?.state).toBeUndefined();
    });
    it('reads the PR sidecar for live-only sessions so refreshed state wins', async () => {
      // The bind route persists the sidecar before the session's first
      // flush. Until then the row is live-only, and its bind-time state
      // must not shadow the sidecar's refreshed state.
      const id = '550e8400-e29b-41d4-a716-44665544b001';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9517,
        url: 'https://github.com/o/r/pull/9517',
        state: 'merged',
      });
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              {
                number: 9517,
                url: 'https://github.com/o/r/pull/9517',
                state: 'open' as const,
              },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND);

      const live = result.sessions.find((s) => s.sessionId === id);
      expect(live?.prs).toEqual([
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          state: 'merged',
        },
      ]);
    });

    it('reads the PR sidecar for live-only sessions on the organized path', async () => {
      const id = '550e8400-e29b-41d4-a716-44665544b002';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9517,
        url: 'https://github.com/o/r/pull/9517',
        state: 'closed',
      });
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              {
                number: 9517,
                url: 'https://github.com/o/r/pull/9517',
                state: 'open' as const,
              },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        view: 'organized',
        group: 'all',
      });

      const live = result.sessions.find((s) => s.sessionId === id);
      expect(live?.prs).toEqual([
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          state: 'closed',
        },
      ]);
    });

    it('reads the PR sidecar for live-only sessions on the metadata path', async () => {
      const id = '550e8400-e29b-41d4-a716-44665544b003';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9517,
        url: 'https://github.com/o/r/pull/9517',
        state: 'merged',
      });
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: new Storage(WS_BOUND).getRuntimeBaseDir(),
        workspaceCwd: WS_BOUND,
        archiveStates: ['active'],
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            sourceType: 'scheduled_task',
            sourceId: 'task-live',
            prs: [
              {
                number: 9517,
                url: 'https://github.com/o/r/pull/9517',
                state: 'open' as const,
              },
            ],
          },
        ],
      });

      const result = await listWorkspaceSessionsForResponse(bridge, WS_BOUND, {
        sourceType: 'scheduled_task',
        sourceId: 'task-live',
      });

      const live = result.sessions.find((s) => s.sessionId === id);
      expect(live?.prs).toEqual([
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          state: 'merged',
        },
      ]);
    });

    it('reads the PR sidecar for live-only sessions on the live-only fast path', async () => {
      // Secondary workspaces without persisted transcripts take the
      // live-only fast path; it must render the sidecar's refreshed state
      // exactly like the persisted paths.
      const id = '550e8400-e29b-41d4-a716-44665544b004';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9517,
        url: 'https://github.com/o/r/pull/9517',
        state: 'merged',
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            prs: [
              {
                number: 9517,
                url: 'https://github.com/o/r/pull/9517',
                state: 'open' as const,
              },
            ],
          },
        ],
      });

      const result = await listLiveWorkspaceSessionsForResponse(
        bridge,
        WS_BOUND,
      );

      const live = result.sessions.find((s) => s.sessionId === id);
      expect(live?.prs).toEqual([
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          state: 'merged',
        },
      ]);
    });

    it('reads the PR sidecar for a live-only session whose bridge entry has no prs', async () => {
      // Bridge entries are re-created without `prs` on daemon restart,
      // close/reload, and archive/restore; only metadata updates re-seed
      // them. The live-only fast path must still read the persisted sidecar
      // for such rows — like the sibling live-only paths — or the badge
      // vanishes on an unflushed workspace until a re-bind.
      const id = '550e8400-e29b-41d4-a716-44665544b008';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9517,
        url: 'https://github.com/o/r/pull/9517',
        state: 'merged',
      });
      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: id,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ],
      });

      const result = await listLiveWorkspaceSessionsForResponse(
        bridge,
        WS_BOUND,
      );

      const live = result.sessions.find((s) => s.sessionId === id);
      expect(live?.prs).toEqual([
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          state: 'merged',
        },
      ]);
    });

    it('degrades a live-only row to bind-time prs when its sidecar is unreadable', async () => {
      // readSessionPrs rethrows non-ENOENT I/O errors (EISDIR here); the
      // live-only enrichment must swallow them and render the bridge's
      // bind-time prs instead of failing the whole listing request.
      const id = '550e8400-e29b-41d4-a716-44665544b009';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { recursive: true, force: true });
      await fsp.mkdir(sidecarPath, { recursive: true });
      try {
        const bridge = fakeBridge({
          listImpl: () => [
            {
              sessionId: id,
              workspaceCwd: WS_BOUND,
              createdAt: '2026-05-17T12:00:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
              prs: [
                {
                  number: 9517,
                  url: 'https://github.com/o/r/pull/9517',
                  state: 'open' as const,
                },
              ],
            },
          ],
        });

        const result = await listLiveWorkspaceSessionsForResponse(
          bridge,
          WS_BOUND,
        );

        const live = result.sessions.find((s) => s.sessionId === id);
        expect(live?.prs).toEqual([
          {
            number: 9517,
            url: 'https://github.com/o/r/pull/9517',
            state: 'open',
          },
        ]);
      } finally {
        await fsp.rm(sidecarPath, { recursive: true, force: true });
      }
    });

    it('reads the live-only PR sidecar from an explicit runtime base dir', async () => {
      // The route passes `{ runtimeBaseDir: runtime.sessionRuntimeBaseDir }`;
      // for a managed runtime with a distinct pinned base dir the read must
      // honor it instead of the ambient default.
      const id = '550e8400-e29b-41d4-a716-44665544b007';
      const altBaseDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-alt-runtime-'),
      );
      try {
        const sidecarPath = Storage.runWithResolvedRuntimeBaseDir(
          altBaseDir,
          () =>
            new SessionService(WS_BOUND).getPrSessionPathForArchiveState(
              id,
              'active',
            ),
        );
        await fsp.rm(sidecarPath, { force: true });
        await upsertSessionPr(sidecarPath, {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          state: 'merged',
        });
        const bridge = fakeBridge({
          listImpl: () => [
            {
              sessionId: id,
              workspaceCwd: WS_BOUND,
              createdAt: '2026-05-17T12:00:00.000Z',
              clientCount: 1,
              hasActivePrompt: false,
              prs: [
                {
                  number: 9517,
                  url: 'https://github.com/o/r/pull/9517',
                  state: 'open' as const,
                },
              ],
            },
          ],
        });

        const result = await listLiveWorkspaceSessionsForResponse(
          bridge,
          WS_BOUND,
          undefined,
          { runtimeBaseDir: altBaseDir },
        );

        const live = result.sessions.find((s) => s.sessionId === id);
        expect(live?.prs).toEqual([
          {
            number: 9517,
            url: 'https://github.com/o/r/pull/9517',
            state: 'merged',
          },
        ]);
      } finally {
        await fsp.rm(altBaseDir, { recursive: true, force: true });
      }
    });

    it('survives PR sidecars on the organized listing path', async () => {
      const id = '550e8400-e29b-41d4-a716-446655440005';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9500,
        url: 'https://github.com/o/r/pull/9500',
      });

      const result = await listWorkspaceSessionsForResponse(
        fakeBridge(),
        WS_BOUND,
        { view: 'organized', group: 'all' },
      );

      const listed = result.sessions.find((s) => s.sessionId === id);
      expect(listed?.prs?.map((p) => p.number)).toEqual([9500]);
    });

    it('survives PR sidecars on the archived listing path', async () => {
      const id = '550e8400-e29b-41d4-a716-446655440006';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
        state: 'archived',
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        id,
        'archived',
      );
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9500,
        url: 'https://github.com/o/r/pull/9500',
      });

      const result = await listWorkspaceSessionsForResponse(
        fakeBridge(),
        WS_BOUND,
        { archiveState: 'archived' },
      );

      const listed = result.sessions.find((s) => s.sessionId === id);
      expect(listed?.prs?.map((p) => p.number)).toEqual([9500]);
    });

    it('survives PR sidecars on the metadata-filtered listing path', async () => {
      const id = '550e8400-e29b-41d4-a716-446655440007';
      await writeStoredSession({
        sessionId: id,
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'stored prompt',
        mtime: new Date('2026-05-17T12:00:05.000Z'),
        sourceType: 'scheduled_task',
        sourceId: 'task-1',
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(id, 'active');
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9500,
        url: 'https://github.com/o/r/pull/9500',
      });

      const result = await listWorkspaceSessionsForResponse(
        fakeBridge(),
        WS_BOUND,
        { sourceType: 'scheduled_task', sourceId: 'task-1' },
      );

      const listed = result.sessions.find((s) => s.sessionId === id);
      expect(listed?.prs?.map((p) => p.number)).toEqual([9500]);
    });
  });
});
