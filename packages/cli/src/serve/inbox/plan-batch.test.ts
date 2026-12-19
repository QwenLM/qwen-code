/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import * as fx from './inbox-fixtures.test-helper.js';
import {
  computeActionId,
  planInboxActions,
  type InboxPlaybookId,
} from './plan.js';
import type { TriageEvent } from './triage.js';

const { deferred, gh, mkEv, mkEvent, mkPr, prEv, sig } = fx;
const lastJson = (p: string) => JSON.parse(p.split('\n').at(-1)!);
const ev = (
  id: string,
  kind: string,
  sessionId = 's1',
  x?: Partial<TriageEvent>,
) => mkEvent({ id, kind, sessionId, ...x });
const reply = (answer: string, groups: unknown[], proposals: unknown[]) =>
  JSON.stringify({ answer, groups, proposals });
const pbProp = (eventId: string, playbookId: InboxPlaybookId) => ({
  eventId,
  kind: 'dispatch_playbook',
  playbookId,
  title: playbookId,
  reason: 'Reason',
});

describe('planInboxActions multi-batch & consolidation', () => {
  it('caps concurrent model batches at 3 and stops launching on abort', async () => {
    const events = Array.from({ length: 240 }, (_, i) =>
      ev(`c-${i}`, 'pr_attention', `s-${i}`, { occurredAt: 10_000 - i }),
    );
    let inFlight = 0;
    let peakInFlight = 0;
    const pending: Array<{
      prompt: string;
      gate: ReturnType<typeof deferred<string>>;
    }> = [];
    const run = vi.fn(async (prompt: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const gate = deferred<string>();
      pending.push({ prompt, gate });
      try {
        return await gate.promise;
      } finally {
        inFlight -= 1;
      }
    });
    const planPromise = planInboxActions({
      events,
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async ({ sessionId }) => {
        const idx = Number(sessionId.slice(2));
        return prEv(sessionId, `c-${idx}`, {
          number: 700 + idx,
          url: gh(700 + idx),
          role: 'create',
          signal: 'failingCi',
        });
      },
      run,
    });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(peakInFlight).toBe(3);
    while (pending.length > 0) {
      const next = pending.shift()!;
      const ids = (lastJson(next.prompt).events as Array<{ id: string }>).map(
        (e) => e.id,
      );
      next.gate.resolve(
        reply(
          'Batch ok',
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ids,
            },
          ],
          ids.map((id) => pbProp(id, 'investigate_pr_ci')),
        ),
      );
      await new Promise((r) => setTimeout(r, 0));
    }
    const result = await planPromise;
    expect([
      peakInFlight,
      run.mock.calls.length,
      result.incomplete,
      result.actions.filter((a) => a.executable).length,
    ]).toEqual([3, 10, undefined, 240]);

    // Aborting while 3 batches are pending rejects with AbortError and never launches batch 4
    const ctrl = new AbortController();
    const abortPending: Array<ReturnType<typeof deferred<string>>> = [];
    const abortRun = vi.fn(async () => {
      const gate = deferred<string>();
      abortPending.push(gate);
      ctrl.signal.addEventListener(
        'abort',
        () =>
          gate.reject(
            ctrl.signal.reason ??
              Object.assign(new Error('Aborted'), { name: 'AbortError' }),
          ),
        { once: true },
      );
      return gate.promise;
    });
    const abortedPlan = planInboxActions({
      events: events.slice(0, 100),
      signal: ctrl.signal,
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async ({ sessionId }) => {
        const idx = Number(sessionId.slice(2));
        return prEv(sessionId, `c-${idx}`, {
          number: 700 + idx,
          url: gh(700 + idx),
          role: 'create',
          signal: 'failingCi',
        });
      },
      run: abortRun,
    });
    await vi.waitFor(() => expect(abortPending).toHaveLength(3));
    ctrl.abort();
    await expect(abortedPlan).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortRun).toHaveBeenCalledTimes(3);
  });

  it('preserves valid sibling batches and L0 actions when one batch fails or returns malformed output', async () => {
    const events = [
      ev('clean-1', 'pr_merged_cleanup', 's-clean', { occurredAt: 5000 }),
      ...Array.from({ length: 25 }, (_, i) =>
        ev(`pf-${i}`, 'pr_attention', `s-pf-${i}`, { occurredAt: 4000 - i }),
      ),
    ];
    const result = await planInboxActions({
      events,
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async ({ sessionId }) => {
        if (sessionId === 's-clean') {
          return mkEv({
            sessionId,
            hasWorktree: false,
            prs: [
              mkPr('clean-1', {
                number: 800,
                url: gh(800),
                status: 'clear',
                signal: 'merged',
              }),
            ],
          });
        }
        const idx = Number(sessionId.slice(5));
        return prEv(sessionId, `pf-${idx}`, {
          number: 900 + idx,
          url: gh(900 + idx),
          role: 'create',
          signal: 'failingCi',
        });
      },
      run: async (prompt) => {
        const payload = lastJson(prompt) as {
          batch?: { index: number };
          events: Array<{ id: string }>;
        };
        if (payload.batch?.index === 2) {
          return '{"bad": true}';
        }
        const ids = payload.events.map((e) => e.id);
        return reply(
          'Batch 1 ok',
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ids,
            },
          ],
          ids.map((id) => pbProp(id, 'investigate_pr_ci')),
        );
      },
    });
    const byId = new Map(result.actions.map((a) => [a.eventId, a]));
    expect(result.incomplete).toBe(true);
    expect(result.answer).toContain('Incomplete plan');
    expect(byId.get('clean-1')).toMatchObject({
      kind: 'archive_session',
      executable: true,
    });
    expect(byId.get('pf-0')).toMatchObject({
      kind: 'dispatch_playbook',
      executable: true,
    });
    expect(byId.get('pf-24')).toMatchObject({
      kind: 'escalate_human',
      executable: false,
      reason: 'Model analysis unavailable',
    });
    expect(result.groups.find((g) => g.title === 'CI')?.eventIds).toHaveLength(
      24,
    );
  });

  it('preserves full single-batch answers up to 4000 chars, joins multi-batch answers, and syncs no-model archive counts', async () => {
    const longSingle = 'A'.repeat(3000);
    const single = await planInboxActions({
      events: [ev('s-1', 'pr_attention', 'sess-1')],
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async () =>
        prEv('sess-1', 's-1', {
          number: 950,
          url: gh(950),
          role: 'create',
          signal: 'failingCi',
        }),
      run: async () =>
        reply(
          longSingle,
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ['s-1'],
            },
          ],
          [pbProp('s-1', 'investigate_pr_ci')],
        ),
    });
    expect(single.answer).toBe(longSingle);

    const events25 = Array.from({ length: 25 }, (_, i) =>
      ev(`ans-${i}`, 'pr_attention', `sa-${i}`, { occurredAt: 4000 - i }),
    );
    const twoBatch = await planInboxActions({
      events: events25,
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async ({ sessionId }) => {
        const idx = Number(sessionId.slice(3));
        return prEv(sessionId, `ans-${idx}`, {
          number: 1000 + idx,
          url: gh(1000 + idx),
          role: 'create',
          signal: 'failingCi',
        });
      },
      run: async (prompt) => {
        const payload = lastJson(prompt) as {
          batch?: { index: number };
          events: Array<{ id: string }>;
        };
        const ids = payload.events.map((e) => e.id);
        const text =
          payload.batch?.index === 1 ? 'B'.repeat(1500) : 'C'.repeat(1500);
        return reply(
          text,
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ids,
            },
          ],
          ids.map((id) => pbProp(id, 'investigate_pr_ci')),
        );
      },
    });
    expect(twoBatch.answer).toBe(`${'B'.repeat(1500)}\n\n${'C'.repeat(1500)}`);

    // Joined multi-batch answers above 4000 chars truncate to 4000 ending with explicit ellipsis marker
    const longTwoBatch = await planInboxActions({
      events: events25,
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async ({ sessionId }) => {
        const idx = Number(sessionId.slice(3));
        return prEv(sessionId, `ans-${idx}`, {
          number: 1000 + idx,
          url: gh(1000 + idx),
          role: 'create',
          signal: 'failingCi',
        });
      },
      run: async (prompt) => {
        const payload = lastJson(prompt) as {
          batch?: { index: number };
          events: Array<{ id: string }>;
        };
        const ids = payload.events.map((e) => e.id);
        const text =
          payload.batch?.index === 1 ? 'D'.repeat(2500) : 'E'.repeat(2500);
        return reply(
          text,
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ids,
            },
          ],
          ids.map((id) => pbProp(id, 'investigate_pr_ci')),
        );
      },
    });
    expect(longTwoBatch.answer.length).toBe(4000);
    expect(longTwoBatch.answer.endsWith('…')).toBe(true);

    // Unsorted merged PR numbers produce the same actionId as sorted PR numbers
    const revPrs = await planInboxActions({
      events: [
        ev('rev-1', 'pr_attention', 's-rev', { occurredAt: 200 }),
        ev('rev-2', 'pr_attention', 's-rev', { occurredAt: 100 }),
      ],
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async () =>
        mkEv({
          sessionId: 's-rev',
          prs: [
            mkPr('rev-1', {
              number: 500,
              url: gh(500),
              role: 'create',
              signal: 'failingCi',
            }),
            mkPr('rev-2', {
              number: 100,
              url: gh(100),
              role: 'create',
              signal: 'failingCi',
            }),
          ],
        }),
      run: async () =>
        reply(
          'Reverse PRs.',
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ['rev-1', 'rev-2'],
            },
          ],
          [
            pbProp('rev-1', 'investigate_pr_ci'),
            pbProp('rev-2', 'investigate_pr_ci'),
          ],
        ),
    });
    const revPrimary = revPrs.actions.find((a) => a.eventId === 'rev-1');
    expect(revPrimary?.prNumbers).toEqual([500, 100]);
    expect(revPrimary?.actionId).toBe(
      computeActionId({
        kind: 'dispatch_playbook',
        workspaceId: 'w1',
        sessionId: 's-rev',
        eventId: 'rev-1',
        eventVersion: 'v1',
        playbookId: 'investigate_pr_ci',
        prNumbers: [100, 500],
      }),
    );

    // No-model duplicate L0 archive summary reflects surviving executable archives (1, not 2)
    const dupArchive = await planInboxActions({
      events: [
        ev('dup-1', 'pr_merged_cleanup', 's-dup', { occurredAt: 200 }),
        ev('dup-2', 'pr_merged_cleanup', 's-dup', { occurredAt: 100 }),
      ],
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async () =>
        mkEv({
          sessionId: 's-dup',
          hasWorktree: false,
          prs: [
            mkPr('dup-1', {
              number: 1101,
              url: gh(1101),
              status: 'clear',
              signal: 'merged',
            }),
            mkPr('dup-2', {
              number: 1102,
              url: gh(1102),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        }),
      run: vi.fn(async () => ''),
    });
    expect(dupArchive.answer).toBe(
      '1 merged session(s) ready to archive; 1 active or observer event(s) deferred.',
    );
    expect(dupArchive.stats.autoCleanCandidates).toBe(1);
    expect(dupArchive.stats.suppressedActiveCount).toBe(1);
    expect(
      dupArchive.groups.find(
        (g) => g.title === 'Ready to archive merged sessions',
      )?.eventIds,
    ).toEqual(['dup-1']);
    expect(
      dupArchive.groups.find(
        (g) =>
          g.disposition === 'watch' &&
          g.reason === 'Session already has a queued archive action',
      )?.eventIds,
    ).toEqual(['dup-2']);

    // Primary PR action lacking pr.number never merges a numbered sibling into a length-1 prNumbers array
    const noNumPrimary = await planInboxActions({
      events: [
        ev('nn-1', 'pr_attention', 's-nn', { occurredAt: 200 }),
        ev('nn-2', 'pr_attention', 's-nn', { occurredAt: 100 }),
      ],
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async () =>
        mkEv({
          sessionId: 's-nn',
          prs: [
            mkPr('nn-1', {
              url: gh(1201),
              role: 'create',
              signal: 'failingCi',
            }),
            mkPr('nn-2', {
              number: 1202,
              url: gh(1202),
              role: 'create',
              signal: 'failingCi',
            }),
          ],
        }),
      run: async () =>
        reply(
          'No num primary.',
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ['nn-1', 'nn-2'],
            },
          ],
          [
            pbProp('nn-1', 'investigate_pr_ci'),
            pbProp('nn-2', 'investigate_pr_ci'),
          ],
        ),
    });
    const byNn = new Map(noNumPrimary.actions.map((a) => [a.eventId, a]));
    expect(byNn.get('nn-1')?.prNumbers).toBeUndefined();
    expect(byNn.get('nn-2')).toMatchObject({
      kind: 'defer',
      executable: false,
      reason: 'Same session already has a queued playbook action',
    });
  });
});
