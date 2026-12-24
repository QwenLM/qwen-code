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
      result.answer,
      result.actions.filter((a) => a.executable).length,
    ]).toEqual([3, 10, undefined, 'Batch ok', 240]);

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
    expect(dupArchive.answer).toBe('1 merged session(s) ready to archive.');
    expect(dupArchive.stats.autoCleanCandidates).toBe(1);
    expect(dupArchive.stats.suppressedActiveCount).toBe(0);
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

    // Out-of-order batch completion preserves index-ordered answers and actions (R2-8)
    const oooEvents = Array.from({ length: 25 }, (_, i) =>
      ev(`ooo-${i}`, 'pr_attention', `s-ooo-${i}`, { occurredAt: 5000 - i }),
    );
    const gate1 = deferred<string>();
    const gate2 = deferred<string>();
    const oooPromise = planInboxActions({
      events: oooEvents,
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async ({ sessionId }) => {
        const idx = Number(sessionId.slice(6));
        return prEv(sessionId, `ooo-${idx}`, {
          number: 1300 + idx,
          url: gh(1300 + idx),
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
        const raw = await (payload.batch?.index === 1
          ? gate1.promise
          : gate2.promise);
        return reply(
          raw,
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
    // Resolve batch 2 BEFORE batch 1
    gate2.resolve('Second batch answer');
    await new Promise((r) => setTimeout(r, 0));
    gate1.resolve('First batch answer');
    const oooRes = await oooPromise;
    expect(oooRes.answer).toBe('First batch answer\n\nSecond batch answer');
    expect(oooRes.actions.map((a) => a.eventId)).toEqual(
      oooEvents.map((e) => e.id),
    );

    // 4000-char truncation drops trailing unpaired UTF-16 high surrogate before ellipsis (R2-12)
    const emojiRes = await planInboxActions({
      events: oooEvents,
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async ({ sessionId }) => {
        const idx = Number(sessionId.slice(6));
        return prEv(sessionId, `ooo-${idx}`, {
          number: 1300 + idx,
          url: gh(1300 + idx),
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
        // batch1 (3996) + "\n\n" (2) + "🎉" (2 code units at indices 3998..3999) + "Z"
        const text = payload.batch?.index === 1 ? 'A'.repeat(3996) : '🎉ZZZZZ';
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
    expect(emojiRes.answer).toBe(`${'A'.repeat(3996)}\n\n…`);
    expect(emojiRes.answer.length).toBe(3999);
    expect(Buffer.from(emojiRes.answer, 'utf8').toString('utf8')).toBe(
      emojiRes.answer,
    );

    // Rejecting model batch is contained across concurrent workers (R2-17, both directions)
    for (const failIndex of [2, 1]) {
      const rejRes = await planInboxActions({
        events: [
          ev('rej-clean', 'pr_merged_cleanup', 's-rej-clean', {
            occurredAt: 6000,
          }),
          ...oooEvents,
        ],
        signal: sig(),
        trustedWorkspaceIds: new Set(['w1']),
        inspect: async ({ sessionId }) => {
          if (sessionId === 's-rej-clean') {
            return mkEv({
              sessionId,
              hasWorktree: false,
              prs: [
                mkPr('rej-clean', {
                  number: 1399,
                  url: gh(1399),
                  status: 'clear',
                  signal: 'merged',
                }),
              ],
            });
          }
          const idx = Number(sessionId.slice(6));
          return prEv(sessionId, `ooo-${idx}`, {
            number: 1300 + idx,
            url: gh(1300 + idx),
            role: 'create',
            signal: 'failingCi',
          });
        },
        run: async (prompt) => {
          const payload = lastJson(prompt) as {
            batch?: { index: number };
            events: Array<{ id: string }>;
          };
          if (payload.batch?.index === failIndex) {
            throw new Error('model unavailable');
          }
          const ids = payload.events.map((e) => e.id);
          return reply(
            'Healthy batch',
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
      const byRej = new Map(rejRes.actions.map((a) => [a.eventId, a]));
      expect(rejRes.incomplete).toBe(true);
      expect(byRej.get('rej-clean')).toMatchObject({
        kind: 'archive_session',
        executable: true,
      });
      const healthyId = failIndex === 2 ? 'ooo-0' : 'ooo-24';
      const failedId = failIndex === 2 ? 'ooo-24' : 'ooo-0';
      expect(byRej.get(healthyId)).toMatchObject({
        kind: 'dispatch_playbook',
        executable: true,
      });
      expect(byRej.get(failedId)).toMatchObject({
        kind: 'escalate_human',
        executable: false,
        reason: 'Model analysis unavailable',
      });
    }

    // Cross-workspace same sessionId never consolidates together (R2-9)
    const crossWs = await planInboxActions({
      events: [
        ev('ws1-ev', 'pr_attention', 'shared-s', {
          workspaceId: 'w1',
          occurredAt: 200,
        }),
        ev('ws2-ev', 'pr_attention', 'shared-s', {
          workspaceId: 'w2',
          occurredAt: 100,
        }),
      ],
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1', 'w2']),
      inspect: async ({ workspaceId, sessionId }) =>
        mkEv({
          workspaceId,
          sessionId,
          prs: [
            mkPr(workspaceId === 'w1' ? 'ws1-ev' : 'ws2-ev', {
              number: workspaceId === 'w1' ? 1401 : 1402,
              url: gh(workspaceId === 'w1' ? 1401 : 1402),
              role: 'create',
              signal: 'failingCi',
            }),
          ],
        }),
      run: async () =>
        reply(
          'Cross ws.',
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ['ws1-ev', 'ws2-ev'],
            },
          ],
          [
            pbProp('ws1-ev', 'investigate_pr_ci'),
            pbProp('ws2-ev', 'investigate_pr_ci'),
          ],
        ),
    });
    expect(crossWs.actions).toHaveLength(2);
    expect(crossWs.actions.every((a) => a.executable)).toBe(true);
    expect(crossWs.actions.every((a) => a.prNumbers === undefined)).toBe(true);
    expect(crossWs.actions.every((a) => a.mergedEvents === undefined)).toBe(
      true,
    );

    // Two archives followed by a same-session playbook rewrites both archive defers to queued-playbook reason (R2-11)
    const twoArchPb = await planInboxActions({
      events: [
        ev('ta-1', 'pr_merged_cleanup', 's-ta', { occurredAt: 300 }),
        ev('ta-2', 'pr_merged_cleanup', 's-ta', { occurredAt: 200 }),
        ev('ta-pb', 'sub_session_completed', 's-ta', { occurredAt: 100 }),
      ],
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async () =>
        mkEv({
          sessionId: 's-ta',
          hasWorktree: false,
          prs: [
            mkPr('ta-1', {
              number: 1501,
              url: gh(1501),
              status: 'clear',
              signal: 'merged',
            }),
            mkPr('ta-2', {
              number: 1502,
              url: gh(1502),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        }),
      run: async () =>
        reply(
          'Summary.',
          [
            {
              title: 'Sub',
              reason: 'Done',
              disposition: 'info',
              eventIds: ['ta-pb'],
            },
          ],
          [pbProp('ta-pb', 'summarize_sub_session')],
        ),
    });
    expect(twoArchPb.actions).toHaveLength(3);
    const byTa = new Map(twoArchPb.actions.map((a) => [a.eventId, a]));
    expect(byTa.get('ta-1')).toMatchObject({
      kind: 'defer',
      reason: 'Session has a queued playbook action',
    });
    expect(byTa.get('ta-2')).toMatchObject({
      kind: 'defer',
      reason: 'Session has a queued playbook action',
    });
    const taWatchGroups = twoArchPb.groups.filter(
      (g) => g.disposition === 'watch',
    );
    expect(taWatchGroups).toHaveLength(1);
    expect(taWatchGroups[0]?.eventIds).toEqual(['ta-1', 'ta-2']);
    expect(twoArchPb.stats.autoCleanCandidates).toBe(0);
    expect(twoArchPb.stats.suppressedActiveCount).toBe(0);

    // Numbered primary PR + unnumbered sibling PR does not merge undefined (R2-15)
    const numPrimaryNoNumSib = await planInboxActions({
      events: [
        ev('np-1', 'pr_attention', 's-np', { occurredAt: 200 }),
        ev('np-2', 'pr_attention', 's-np', { occurredAt: 100 }),
      ],
      signal: sig(),
      trustedWorkspaceIds: new Set(['w1']),
      inspect: async () =>
        mkEv({
          sessionId: 's-np',
          prs: [
            mkPr('np-1', {
              number: 1201,
              url: gh(1201),
              role: 'create',
              signal: 'failingCi',
            }),
            mkPr('np-2', {
              url: gh(1202),
              role: 'create',
              signal: 'failingCi',
            }),
          ],
        }),
      run: async () =>
        reply(
          'Num primary.',
          [
            {
              title: 'CI',
              reason: 'Failing',
              disposition: 'watch',
              eventIds: ['np-1', 'np-2'],
            },
          ],
          [
            pbProp('np-1', 'investigate_pr_ci'),
            pbProp('np-2', 'investigate_pr_ci'),
          ],
        ),
    });
    const byNp = new Map(numPrimaryNoNumSib.actions.map((a) => [a.eventId, a]));
    expect(byNp.get('np-1')?.prNumbers).toBeUndefined();
    expect(byNp.get('np-1')?.mergedEvents).toBeUndefined();
    expect(byNp.get('np-1')?.promptPreview).toContain('PR #1201');
    expect(byNp.get('np-2')).toMatchObject({
      kind: 'defer',
      executable: false,
      reason: 'Same session already has a queued playbook action',
    });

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
