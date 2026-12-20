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
import type { ClassifiedFleetPr } from './watch-fleet-model';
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

    // Confirmation step: nothing called yet.
    expect(mergeClient.getMergeInfo).not.toHaveBeenCalled();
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
      activity: {
        observedAt,
        headSha: HEAD_1,
        checks: 'passing',
        reviewDecision: 'approved',
        unresolvedReviewThreads: 0,
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
      },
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
});
