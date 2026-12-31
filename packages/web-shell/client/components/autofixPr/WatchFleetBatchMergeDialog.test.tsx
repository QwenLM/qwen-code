// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrMergeInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type {
  BatchMergeClient,
  BatchMergeTarget,
} from './watch-fleet-batch-merge';
import {
  classifyOpenPrFleet,
  type ClassifiedFleetPr,
} from './watch-fleet-model';
import { WatchFleetBatchMergeDialog } from './WatchFleetBatchMergeDialog';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const HEAD_1 = '1111111111111111111111111111111111111111';
const HEAD_2 = '2222222222222222222222222222222222222222';
type DialogProps = ComponentProps<typeof WatchFleetBatchMergeDialog>;
let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});
async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}
const btn = (id: string) =>
  document.body.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
const item = (pr: number) =>
  document.body.querySelector(`[data-testid="batch-merge-item-${pr}"]`);
const itemStatus = (pr: number) => item(pr)?.getAttribute('data-status');
const itemReason = (pr: number) =>
  document.body.querySelector(`[data-testid="batch-merge-reason-${pr}"]`)
    ?.textContent;
function rerender(props: Partial<DialogProps>) {
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <WatchFleetBatchMergeDialog targets={[]} onClose={vi.fn()} {...props} />
      </I18nProvider>,
    );
  });
}
function mount(props: Partial<DialogProps>) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  rerender(props);
}
async function click(id: string) {
  await act(async () => {
    btn(id).click();
  });
}
function makeTarget(prNumber: number, headSha: string): BatchMergeTarget {
  return {
    prKey: `github.com/acme/widgets#${prNumber}`,
    prNumber,
    prUrl: `https://github.com/acme/widgets/pull/${prNumber}`,
    repo: 'acme/widgets',
    title: `Ship feature #${prNumber}`,
    workspaceCwd: '/repo',
    expectedHeadSha: headSha,
  };
}
function collisionTargets(...numbers: number[]): BatchMergeTarget[] {
  const keys = numbers.map((n) => `github.com/acme/widgets#${n}`);
  return numbers.map((n, index) => ({
    ...makeTarget(n, index === 0 ? HEAD_1 : HEAD_2),
    collision: {
      collisionGroupId: keys.join(','),
      collisionSize: keys.length,
      sharedFiles: ['src/router.ts'],
      sharedFileCount: 1,
      siblingPrKeys: keys.filter((key) => key !== keys[index]),
    },
  }));
}
function makeInfo(
  prNumber: number,
  headSha: string,
  overrides: Partial<DaemonSessionPrMergeInfo> = {},
): DaemonSessionPrMergeInfo {
  return {
    prNumber,
    title: `Ship feature #${prNumber}`,
    state: 'open',
    isDraft: false,
    headSha,
    headRefName: `feat/${prNumber}`,
    baseRefName: 'main',
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge', 'rebase'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    ...overrides,
  };
}
describe('WatchFleetBatchMergeDialog', () => {
  it('requires explicit confirmation, runs sequential merge with chosen options, retries only failed items, and notifies mutation on close', async () => {
    let secondAttempt = false;
    const mergeClient: BatchMergeClient = {
      getMergeInfo: vi.fn(async (target) =>
        target.prNumber === 10
          ? makeInfo(10, HEAD_1)
          : makeInfo(20, HEAD_2, {
              mergeStateStatus: secondAttempt ? 'clean' : 'blocked',
            }),
      ),
      merge: vi.fn(async (target, opts) => ({
        merged: true,
        method: opts.method,
        sha: `sha-${target.prNumber}`,
        message: 'Merged',
      })),
      enableAutoMerge: vi.fn(),
    };
    const onClose = vi.fn();
    mount({
      targets: [makeTarget(10, HEAD_1), makeTarget(20, HEAD_2)],
      mergeClient,
      onClose,
    });
    // Confirmation step: nothing called yet; no collision toggle when targets have no collision group.
    expect(mergeClient.getMergeInfo).not.toHaveBeenCalled();
    expect(
      document.body.querySelector(
        '[data-testid="batch-merge-collision-safe-first"]',
      ),
    ).toBeNull();
    expect(item(10)).not.toBeNull();
    expect(item(20)).not.toBeNull();
    await click('batch-merge-method-merge');
    await click('batch-merge-confirm');
    await flush();
    expect(mergeClient.merge).toHaveBeenCalledTimes(1);
    expect(mergeClient.merge).toHaveBeenCalledWith(
      expect.objectContaining({ prNumber: 10 }),
      { method: 'merge', expectedHeadSha: HEAD_1 },
      expect.any(AbortSignal),
    );
    expect(itemStatus(10)).toBe('merged');
    expect(itemStatus(20)).toBe('failed');
    expect(itemReason(20)).toContain('blocked');
    // Retry failed retries only PR #20.
    secondAttempt = true;
    expect(btn('batch-merge-retry-failed').textContent).toContain(
      'Retry failed (1)',
    );
    await click('batch-merge-retry-failed');
    await flush();
    expect(mergeClient.merge).toHaveBeenCalledTimes(2);
    expect(mergeClient.merge).toHaveBeenLastCalledWith(
      expect.objectContaining({ prNumber: 20 }),
      { method: 'merge', expectedHeadSha: HEAD_2 },
      expect.any(AbortSignal),
    );
    expect(itemStatus(20)).toBe('merged');
    expect(
      document.body.querySelector('[data-testid="batch-merge-retry-failed"]'),
    ).toBeNull();
    // Closing triggers didMutate = true so caller refreshes the fleet.
    await click('batch-merge-close');
    expect(onClose).toHaveBeenCalledWith(true);
  });
  it('passes allowAutoMergeFallback when checkbox is checked and closes with didMutate=false when cancelled before execution', async () => {
    const mergeClient: BatchMergeClient = {
      getMergeInfo: vi.fn(async () =>
        makeInfo(30, HEAD_1, { mergeStateStatus: 'blocked' }),
      ),
      merge: vi.fn(),
      enableAutoMerge: vi.fn(async (_t, opts) => ({
        autoMergeEnabled: true,
        method: opts.method,
      })),
    };
    const onClose = vi.fn();
    mount({ targets: [makeTarget(30, HEAD_1)], mergeClient, onClose });
    await click('batch-merge-auto-fallback');
    await click('batch-merge-confirm');
    await flush();
    expect(mergeClient.enableAutoMerge).toHaveBeenCalledTimes(1);
    expect(itemStatus(30)).toBe('auto_merged');
    await click('batch-merge-close');
    expect(onClose).toHaveBeenCalledWith(true);
  });
  it('disables confirmation when client is absent and prevents closing while running', async () => {
    const onClose = vi.fn();
    mount({
      targets: [makeTarget(40, HEAD_1)],
      client: null,
      onClose,
    });
    expect(btn('batch-merge-confirm').disabled).toBe(true);
    expect(document.body.querySelector('[role="alert"]')).not.toBeNull();
    // While running, Escape / backdrop cannot invoke onClose.
    let resolveInfo!: (info: DaemonSessionPrMergeInfo) => void;
    const pendingClient: BatchMergeClient = {
      getMergeInfo: vi.fn(
        () =>
          new Promise<DaemonSessionPrMergeInfo>((resolve) => {
            resolveInfo = resolve;
          }),
      ),
      merge: vi.fn(async (_t, opts) => ({
        merged: true,
        method: opts.method,
        sha: 'sha-40',
        message: 'Merged',
      })),
      enableAutoMerge: vi.fn(),
    };
    rerender({
      targets: [makeTarget(40, HEAD_1)],
      mergeClient: pendingClient,
      onClose,
    });
    await click('batch-merge-confirm');
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).not.toHaveBeenCalled();
    // Once resolved, closing reports didMutate=true.
    resolveInfo(makeInfo(40, HEAD_1));
    await flush();
    await click('batch-merge-close');
    expect(onClose).toHaveBeenCalledWith(true);
  });
  it('blocks confirmation when live classification loses qualification after the dialog opens', async () => {
    const targets = [makeTarget(50, HEAD_1)];
    const observedAt = '2026-12-20T00:00:00Z';
    const readyItem: ClassifiedFleetPr = {
      prKey: 'github.com/acme/widgets#50',
      prNumber: 50,
      prUrl: 'https://github.com/acme/widgets/pull/50',
      repo: 'acme/widgets',
      workspaceCwd: '/repo',
      canStart: true,
      headSha: HEAD_1,
      bucket: 'ready_to_merge',
      isActivelyWatched: false,
      isQueued: false,
      isAutonomous: false,
      hasConflict: false,
      hasFailingVerification: false,
      needsHumanCount: 0,
      pendingStart: false,
      activity: { observedAt, headSha: HEAD_1, checks: 'passing' },
    };
    const blockedItem: ClassifiedFleetPr = {
      ...readyItem,
      bucket: 'needs_human',
      hasFailingVerification: true,
      activity: {
        ...readyItem.activity,
        verification: {
          status: 'failed',
          headSha: HEAD_1.slice(0, 7),
          updatedAt: observedAt,
        },
      },
    };
    const mergeClient: BatchMergeClient = {
      getMergeInfo: vi.fn(async () => makeInfo(50, HEAD_1)),
      merge: vi.fn(),
      enableAutoMerge: vi.fn(),
    };
    const onClose = vi.fn();
    mount({
      targets,
      mergeClient,
      liveClassifiedByKey: new Map([[readyItem.prKey, readyItem]]),
      onClose,
    });
    // Same-head verification fails while the confirmation dialog stays open.
    rerender({
      targets,
      mergeClient,
      liveClassifiedByKey: new Map([[blockedItem.prKey, blockedItem]]),
      onClose,
    });
    await click('batch-merge-confirm');
    await flush();
    expect(mergeClient.getMergeInfo).not.toHaveBeenCalled();
    expect(mergeClient.merge).not.toHaveBeenCalled();
    expect(itemStatus(50)).toBe('failed');
    expect(itemReason(50)).toContain('verification');
  });
  it('shows collision badges and collision-safe-first toggle, reorders preview in confirm phase, and executes in selected order', async () => {
    const colliding: BatchMergeTarget = {
      ...makeTarget(60, HEAD_1),
      collision: {
        collisionGroupId:
          'github.com/acme/widgets#60,github.com/acme/widgets#61',
        collisionSize: 2,
        sharedFiles: ['src/shared.ts'],
        sharedFileCount: 1,
        siblingPrKeys: ['github.com/acme/widgets#61'],
      },
    };
    const safe = makeTarget(62, HEAD_2);
    const mergedOrder: number[] = [];
    const mergeClient: BatchMergeClient = {
      getMergeInfo: vi.fn(async (target) =>
        makeInfo(target.prNumber, target.expectedHeadSha!),
      ),
      merge: vi.fn(async (target, opts) => {
        mergedOrder.push(target.prNumber);
        return {
          merged: true,
          method: opts.method,
          sha: `sha-${target.prNumber}`,
          message: 'Merged',
        };
      }),
      enableAutoMerge: vi.fn(),
    };

    const listOrder = () =>
      [
        ...document.body.querySelectorAll('[data-testid^="batch-merge-item-"]'),
      ].map((el) => el.getAttribute('data-testid'));

    mount({ targets: [colliding, safe], mergeClient, onClose: vi.fn() });

    // Default: collision-safe-first is enabled so safe PR #62 moves ahead of colliding PR #60.
    const toggle = document.body.querySelector<HTMLInputElement>(
      '[data-testid="batch-merge-collision-safe-first"]',
    )!;
    expect(toggle.checked).toBe(true);
    expect(listOrder()).toEqual(['batch-merge-item-62', 'batch-merge-item-60']);
    expect(
      document.body.querySelector('[data-testid="batch-merge-collision-60"]')
        ?.textContent,
    ).toContain('shared.ts');
    expect(
      document.body.querySelector('[data-testid="batch-merge-collision-62"]'),
    ).toBeNull();

    // Unchecking restores original order immediately in confirm phase.
    await act(async () => {
      toggle.click();
    });
    expect(toggle.checked).toBe(false);
    expect(listOrder()).toEqual(['batch-merge-item-60', 'batch-merge-item-62']);

    // Re-checking restores collision-safe-first, and that order is what executes.
    await act(async () => {
      toggle.click();
    });
    expect(toggle.checked).toBe(true);
    expect(listOrder()).toEqual(['batch-merge-item-62', 'batch-merge-item-60']);

    await click('batch-merge-confirm');
    await flush();
    expect(mergedOrder).toEqual([62, 60]);
  });
  it('hides the collision-safe-first toggle when only one target is passed', () => {
    const colliding: BatchMergeTarget = {
      ...makeTarget(63, HEAD_1),
      collision: {
        collisionGroupId:
          'github.com/acme/widgets#63,github.com/acme/widgets#64',
        collisionSize: 2,
        sharedFiles: ['src/shared.ts'],
        sharedFileCount: 1,
        siblingPrKeys: ['github.com/acme/widgets#64'],
      },
    };
    mount({ targets: [colliding], mergeClient: undefined, onClose: vi.fn() });
    expect(item(63)).not.toBeNull();
    expect(
      document.body.querySelector(
        '[data-testid="batch-merge-collision-safe-first"]',
      ),
    ).toBeNull();
  });
  it('resets the collision-safe-first toggle when the targets prop reference changes', async () => {
    const colliding = (pr: number): BatchMergeTarget => ({
      ...makeTarget(pr, HEAD_1),
      collision: {
        collisionGroupId:
          'github.com/acme/widgets#64,github.com/acme/widgets#65',
        collisionSize: 2,
        sharedFiles: ['src/shared.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [`github.com/acme/widgets#${pr === 64 ? 65 : 64}`],
      },
    });
    const mergeClient: BatchMergeClient = {
      getMergeInfo: vi.fn(async (target) =>
        makeInfo(target.prNumber, target.expectedHeadSha!),
      ),
      merge: vi.fn(),
      enableAutoMerge: vi.fn(),
    };
    const firstTargets = [colliding(64), makeTarget(65, HEAD_2)];
    mount({
      targets: firstTargets,
      mergeClient,
      onClose: vi.fn(),
    });
    const toggle = () =>
      document.body.querySelector<HTMLInputElement>(
        '[data-testid="batch-merge-collision-safe-first"]',
      )!;
    expect(toggle().checked).toBe(true);
    await act(async () => {
      toggle().click();
    });
    expect(toggle().checked).toBe(false);

    rerender({
      targets: [...firstTargets],
      mergeClient,
      onClose: vi.fn(),
    });
    expect(toggle().checked).toBe(true);
  });
  it('shows post-merge collision follow-up card with sibling cause, refresh, and watch actions when done', async () => {
    const group = {
      groupKey: 'g-cascade',
      prKeys: [
        'github.com/acme/widgets#70',
        'github.com/acme/widgets#71',
        'github.com/acme/widgets#72',
      ],
      sharedFiles: ['src/router.ts'],
      activePrKey: null,
    };
    const target70: BatchMergeTarget = {
      ...makeTarget(70, HEAD_1),
      collision: {
        collisionGroupId:
          'github.com/acme/widgets#70,github.com/acme/widgets#71,github.com/acme/widgets#72',
        collisionSize: 3,
        sharedFiles: ['src/router.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [
          'github.com/acme/widgets#71',
          'github.com/acme/widgets#72',
        ],
      },
    };
    const target71: BatchMergeTarget = {
      ...makeTarget(71, HEAD_2),
      collision: {
        collisionGroupId: target70.collision!.collisionGroupId,
        collisionSize: 3,
        sharedFiles: ['src/router.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [
          'github.com/acme/widgets#70',
          'github.com/acme/widgets#72',
        ],
      },
    };
    const uncheckedSibling72: ClassifiedFleetPr = {
      prKey: 'github.com/acme/widgets#72',
      prNumber: 72,
      prUrl: 'https://github.com/acme/widgets/pull/72',
      repo: 'acme/widgets',
      workspaceCwd: '/repo',
      canStart: true,
      headSha: HEAD_2,
      bucket: 'ready_to_merge',
      isActivelyWatched: false,
      isQueued: false,
      isAutonomous: false,
      hasConflict: false,
      hasFailingVerification: false,
      needsHumanCount: 0,
      pendingStart: false,
      collisionGroup: group,
    };
    const ready70: ClassifiedFleetPr = {
      ...uncheckedSibling72,
      prKey: target70.prKey,
      prNumber: 70,
      prUrl: target70.prUrl,
      headSha: HEAD_1,
      bucket: 'ready_to_merge',
    };
    const ready71: ClassifiedFleetPr = {
      ...ready70,
      prKey: target71.prKey,
      prNumber: 71,
      prUrl: target71.prUrl,
      headSha: HEAD_2,
    };

    const mergeClient: BatchMergeClient = {
      getMergeInfo: vi.fn(async (target) =>
        target.prNumber === 70
          ? makeInfo(70, HEAD_1)
          : makeInfo(71, HEAD_2, { mergeable: 'conflicting' }),
      ),
      merge: vi.fn(async (target, opts) => ({
        merged: true,
        method: opts.method,
        sha: `sha-${target.prNumber}`,
        message: 'Merged',
      })),
      enableAutoMerge: vi.fn(),
    };
    const onRefresh = vi.fn();
    const onWatchAffectedPrs = vi.fn();
    const dialogTargets = [target70, target71];

    mount({
      targets: dialogTargets,
      mergeClient,
      liveClassifiedByKey: new Map([
        [ready70.prKey, ready70],
        [ready71.prKey, ready71],
        [uncheckedSibling72.prKey, uncheckedSibling72],
      ]),
      onRefresh,
      onWatchAffectedPrs,
      onClose: vi.fn(),
    });

    await click('batch-merge-confirm');
    await flush();

    expect(itemStatus(70)).toBe('merged');
    expect(itemStatus(71)).toBe('failed');
    expect(
      document.body.querySelector(
        '[data-testid="batch-merge-cascade-cause-71"]',
      )?.textContent,
    ).toContain('#70');

    const card = document.body.querySelector(
      '[data-testid="batch-merge-cascade-card"]',
    );
    expect(card).not.toBeNull();
    expect(
      document.body.querySelector(
        '[data-testid="batch-merge-cascade-sibling-71"]',
      )?.textContent,
    ).toContain('router.ts');
    expect(
      document.body.querySelector(
        '[data-testid="batch-merge-cascade-sibling-72"]',
      )?.textContent,
    ).toContain('#72');

    // Retrying the failed sibling keeps attribution to the sibling merged earlier.
    await click('batch-merge-retry-failed');
    await flush();
    expect(itemStatus(71)).toBe('failed');
    expect(
      document.body.querySelector(
        '[data-testid="batch-merge-cascade-cause-71"]',
      )?.textContent,
    ).toContain('#70');

    await click('batch-merge-cascade-refresh');
    expect(onRefresh).toHaveBeenCalledTimes(1);

    expect(btn('batch-merge-cascade-watch').textContent).toContain('(2)');
    await click('batch-merge-cascade-watch');
    await flush();
    expect(onWatchAffectedPrs).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ prNumber: 71 }),
        expect.objectContaining({ prNumber: 72 }),
      ]),
    );

    // An actively watched sibling is excluded from the displayed count and dispatch list.
    onWatchAffectedPrs.mockClear();
    rerender({
      targets: dialogTargets,
      mergeClient,
      liveClassifiedByKey: new Map([
        [ready70.prKey, ready70],
        [ready71.prKey, ready71],
        [
          uncheckedSibling72.prKey,
          {
            ...uncheckedSibling72,
            bucket: 'watching',
            isActivelyWatched: true,
          },
        ],
      ]),
      onRefresh,
      onWatchAffectedPrs,
      onClose: vi.fn(),
    });
    expect(btn('batch-merge-cascade-watch').textContent).toContain('(1)');
    await click('batch-merge-cascade-watch');
    await flush();
    expect(onWatchAffectedPrs).toHaveBeenCalledTimes(1);
    expect(onWatchAffectedPrs.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ prNumber: 71 }),
    ]);

    // When all affected siblings are non-startable, keep the follow-up card visible but hide Watch.
    rerender({
      targets: dialogTargets,
      mergeClient,
      liveClassifiedByKey: new Map([
        [ready70.prKey, ready70],
        [ready71.prKey, { ...ready71, canStart: false }],
        [uncheckedSibling72.prKey, { ...uncheckedSibling72, canStart: false }],
      ]),
      onRefresh,
      onWatchAffectedPrs,
      onClose: vi.fn(),
    });
    expect(
      document.body.querySelector('[data-testid="batch-merge-cascade-card"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="batch-merge-cascade-watch"]'),
    ).toBeNull();
  });
  it.each([
    ['same-head conflict', { mergeable: 'conflicting' }, true],
    ['dirty base', { mergeStateStatus: 'DIRTY' }, true],
    ['unrelated block', { mergeable: 'mergeable' }, false],
    ['changed HEAD', { mergeable: 'conflicting', headSha: HEAD_1 }, false],
    ['draft', { mergeable: 'conflicting', isDraft: true }, false],
    [
      'draft status',
      { mergeable: 'conflicting', mergeStateStatus: 'DRAFT' },
      false,
    ],
    ['unconfirmed HEAD', { mergeable: 'conflicting', headSha: '' }, false],
    [
      'failed verification',
      {
        mergeable: 'conflicting',
        verification: {
          headSha: HEAD_2,
          status: 'failed',
          updatedAt: '2026-12-23T00:00:00Z',
        },
      },
      false,
    ],
  ] as const)(
    'rechecks sibling attribution without sending requests after a fleet refresh: %s',
    async (_case, activity, attributed) => {
      const first = makeTarget(90, HEAD_1);
      const second = makeTarget(91, HEAD_2);
      first.collision = {
        collisionGroupId: `${first.prKey},${second.prKey}`,
        collisionSize: 2,
        sharedFiles: ['src/router.ts'],
        sharedFileCount: 1,
        siblingPrKeys: [second.prKey],
      };
      second.collision = { ...first.collision, siblingPrKeys: [first.prKey] };
      const targets = [first, second];
      const mergeClient: BatchMergeClient = {
        getMergeInfo: vi.fn(async (target) =>
          target === first
            ? makeInfo(90, HEAD_1)
            : makeInfo(91, HEAD_2, { mergeable: 'conflicting' }),
        ),
        merge: vi.fn(async (_target, opts) => ({
          merged: true,
          method: opts.method,
          message: 'Merged',
        })),
        enableAutoMerge: vi.fn(),
      };
      mount({ targets, mergeClient });
      await click('batch-merge-confirm');
      await flush();
      const cause = () =>
        item(91)?.querySelector('[data-testid="batch-merge-cascade-cause-91"]')
          ?.textContent;
      expect(cause()).toContain('#90');

      const [live] = classifyOpenPrFleet([
        {
          ...second,
          activity: { headSha: HEAD_2, ...activity },
          fleetItem: { prKey: second.prKey, state: 'blocked' },
        },
      ]);
      expect(live?.bucket).toBe('needs_human');
      rerender({
        targets,
        mergeClient,
        liveClassifiedByKey: new Map([[second.prKey, live!]]),
      });
      await click('batch-merge-retry-failed');
      await flush();
      expect(itemStatus(90)).toBe('merged');
      expect(itemStatus(91)).toBe('failed');
      expect(mergeClient.getMergeInfo).toHaveBeenCalledTimes(2);
      expect(mergeClient.merge).toHaveBeenCalledTimes(1);
      expect(mergeClient.enableAutoMerge).not.toHaveBeenCalled();
      if (attributed) {
        expect(itemReason(91)).toBe('PR has merge conflicts');
        expect(cause()).toContain('#90');
      } else {
        expect(cause()).toBeUndefined();
      }
    },
  );
  it('keeps the most recently merged sibling as the cause across retries', async () => {
    const [third, second, first] = collisionTargets(3, 2, 1);
    let thirdMerged = false;
    const mergeClient: BatchMergeClient = {
      getMergeInfo: vi.fn(async (target) =>
        target === first
          ? makeInfo(1, HEAD_2, { mergeable: 'conflicting' })
          : makeInfo(target.prNumber, target.expectedHeadSha!),
      ),
      merge: vi.fn(async (target, opts) => {
        if (target.prNumber === 3 && !thirdMerged) {
          throw new Error('timed out');
        }
        thirdMerged = true;
        return {
          merged: true,
          method: opts.method,
          sha: `merged-${target.prNumber}`,
          message: 'Merged',
        };
      }),
      enableAutoMerge: vi.fn(),
    };
    mount({ targets: [third!, second!, first!], mergeClient });
    await click('batch-merge-confirm');
    await flush();
    const cause = () =>
      item(1)?.querySelector('[data-testid="batch-merge-cascade-cause-1"]')
        ?.textContent;
    expect(cause()).toContain('#2');

    await click('batch-merge-retry-failed');
    await flush();
    expect(cause()).toContain('#3');

    await click('batch-merge-retry-failed');
    await flush();
    expect(cause()).toContain('#3');
  });

  it('still reports a closed failure but does not offer it as retryable', async () => {
    const [open, closed] = collisionTargets(3, 1);
    const mergeClient: BatchMergeClient = {
      getMergeInfo: vi.fn(async (target) =>
        target === closed
          ? makeInfo(1, HEAD_1, { state: 'closed' })
          : makeInfo(target.prNumber, target.expectedHeadSha!),
      ),
      merge: vi.fn(async (target, opts) => ({
        merged: true,
        method: opts.method,
        sha: `merged-${target.prNumber}`,
        message: 'Merged',
      })),
      enableAutoMerge: vi.fn(),
    };
    mount({
      targets: [open!, closed!],
      mergeClient,
    });
    await click('batch-merge-confirm');
    await flush();
    expect(itemReason(1)).toContain('no longer open');
    expect(
      document.body.querySelector('[data-testid="batch-merge-retry-failed"]'),
    ).toBeNull();
    expect(mergeClient.getMergeInfo).toHaveBeenCalledTimes(2);
  });

  it('reports the shared-file overflow count in the post-merge cascade card', async () => {
    const sharedFiles = [
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      'src/d.ts',
      'src/e.ts',
    ];
    const collisionGroupId =
      'github.com/acme/widgets#80,github.com/acme/widgets#81';
    const withCollision = (prNumber: number, headSha: string) => ({
      ...makeTarget(prNumber, headSha),
      collision: {
        collisionGroupId,
        collisionSize: 2,
        sharedFiles: sharedFiles.slice(0, 3),
        sharedFileCount: sharedFiles.length,
        siblingPrKeys: [80, 81]
          .filter((n) => n !== prNumber)
          .map((n) => `github.com/acme/widgets#${n}`),
      },
    });
    const live = (prNumber: number, headSha: string): ClassifiedFleetPr => ({
      prKey: `github.com/acme/widgets#${prNumber}`,
      prNumber,
      prUrl: `https://github.com/acme/widgets/pull/${prNumber}`,
      repo: 'acme/widgets',
      workspaceCwd: '/repo',
      canStart: true,
      headSha,
      bucket: 'ready_to_merge',
      isActivelyWatched: false,
      isQueued: false,
      isAutonomous: false,
      hasConflict: false,
      hasFailingVerification: false,
      needsHumanCount: 0,
      pendingStart: false,
    });
    const live80 = live(80, HEAD_1);
    const live81 = live(81, HEAD_2);
    mount({
      targets: [withCollision(80, HEAD_1), withCollision(81, HEAD_2)],
      mergeClient: {
        getMergeInfo: vi.fn(async (target) =>
          target.prNumber === 80
            ? makeInfo(80, HEAD_1)
            : makeInfo(81, HEAD_2, { mergeable: 'conflicting' }),
        ),
        merge: vi.fn(async (target, opts) => ({
          merged: true,
          method: opts.method,
          sha: `sha-${target.prNumber}`,
          message: 'Merged',
        })),
        enableAutoMerge: vi.fn(),
      },
      liveClassifiedByKey: new Map([
        [live80.prKey, live80],
        [live81.prKey, live81],
      ]),
      onClose: vi.fn(),
    });

    await click('batch-merge-confirm');
    await flush();

    const row = document.body.querySelector(
      '[data-testid="batch-merge-cascade-sibling-81"]',
    );
    expect(row?.textContent).toContain('a.ts, b.ts, c.ts');
    expect(row?.textContent).toContain('+2');
  });
});
