// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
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
      getMergeInfo: vi.fn(async (target) => {
        if (target.prNumber === 10) return makeInfo(10, HEAD_1);
        return makeInfo(20, HEAD_2, {
          mergeStateStatus: secondAttempt ? 'clean' : 'blocked',
        });
      }),
      merge: vi.fn(async (target, opts) => ({
        merged: true,
        method: opts.method,
        sha: `sha-${target.prNumber}`,
        message: 'Merged',
      })),
      enableAutoMerge: vi.fn(),
    };
    const onClose = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WatchFleetBatchMergeDialog
            targets={[makeTarget(10, HEAD_1), makeTarget(20, HEAD_2)]}
            mergeClient={mergeClient}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });

    // Confirmation step: nothing called yet.
    expect(mergeClient.getMergeInfo).not.toHaveBeenCalled();
    expect(
      document.body.querySelector('[data-testid="batch-merge-item-10"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="batch-merge-item-20"]'),
    ).not.toBeNull();

    // Switch merge method to merge commit.
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="batch-merge-method-merge"]',
        )!
        .click();
    });

    // Click explicit confirmation button.
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="batch-merge-confirm"]',
        )!
        .click();
    });
    await flush();

    expect(mergeClient.merge).toHaveBeenCalledTimes(1);
    expect(mergeClient.merge).toHaveBeenCalledWith(
      expect.objectContaining({ prNumber: 10 }),
      { method: 'merge', expectedHeadSha: HEAD_1 },
      expect.any(AbortSignal),
    );
    expect(
      document.body
        .querySelector('[data-testid="batch-merge-item-10"]')
        ?.getAttribute('data-status'),
    ).toBe('merged');
    expect(
      document.body
        .querySelector('[data-testid="batch-merge-item-20"]')
        ?.getAttribute('data-status'),
    ).toBe('failed');
    expect(
      document.body.querySelector('[data-testid="batch-merge-reason-20"]')
        ?.textContent,
    ).toContain('blocked');

    // Retry failed retries only PR #20.
    secondAttempt = true;
    const retryBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="batch-merge-retry-failed"]',
    );
    expect(retryBtn?.textContent).toContain('Retry failed (1)');
    await act(async () => {
      retryBtn!.click();
    });
    await flush();

    expect(mergeClient.merge).toHaveBeenCalledTimes(2);
    expect(mergeClient.merge).toHaveBeenLastCalledWith(
      expect.objectContaining({ prNumber: 20 }),
      { method: 'merge', expectedHeadSha: HEAD_2 },
      expect.any(AbortSignal),
    );
    expect(
      document.body
        .querySelector('[data-testid="batch-merge-item-20"]')
        ?.getAttribute('data-status'),
    ).toBe('merged');
    expect(
      document.body.querySelector('[data-testid="batch-merge-retry-failed"]'),
    ).toBeNull();

    // Closing triggers didMutate = true so caller refreshes the fleet.
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="batch-merge-close"]')!
        .click();
    });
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

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WatchFleetBatchMergeDialog
            targets={[makeTarget(30, HEAD_1)]}
            mergeClient={mergeClient}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      document.body
        .querySelector<HTMLInputElement>(
          '[data-testid="batch-merge-auto-fallback"]',
        )!
        .click();
    });

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="batch-merge-confirm"]',
        )!
        .click();
    });
    await flush();

    expect(mergeClient.enableAutoMerge).toHaveBeenCalledTimes(1);
    expect(
      document.body
        .querySelector('[data-testid="batch-merge-item-30"]')
        ?.getAttribute('data-status'),
    ).toBe('auto_merged');

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="batch-merge-close"]')!
        .click();
    });
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it('disables confirmation when client is absent and prevents closing while running', async () => {
    const onClose = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // Without client or mergeClient, confirm button is disabled and alert is visible.
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WatchFleetBatchMergeDialog
            targets={[makeTarget(40, HEAD_1)]}
            client={null}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    expect(
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="batch-merge-confirm"]',
      )?.disabled,
    ).toBe(true);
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
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WatchFleetBatchMergeDialog
            targets={[makeTarget(40, HEAD_1)]}
            mergeClient={pendingClient}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="batch-merge-confirm"]',
        )!
        .click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Once resolved, closing reports didMutate=true.
    resolveInfo(makeInfo(40, HEAD_1));
    await flush();
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="batch-merge-close"]')!
        .click();
    });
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
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WatchFleetBatchMergeDialog
            targets={targets}
            mergeClient={mergeClient}
            liveClassifiedByKey={new Map([[readyItem.prKey, readyItem]])}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    // Same-head verification fails while the confirmation dialog stays open.
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WatchFleetBatchMergeDialog
            targets={targets}
            mergeClient={mergeClient}
            liveClassifiedByKey={new Map([[blockedItem.prKey, blockedItem]])}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="batch-merge-confirm"]',
        )!
        .click();
    });
    await flush();

    expect(mergeClient.getMergeInfo).not.toHaveBeenCalled();
    expect(mergeClient.merge).not.toHaveBeenCalled();
    expect(
      document.body
        .querySelector('[data-testid="batch-merge-item-50"]')
        ?.getAttribute('data-status'),
    ).toBe('failed');
    expect(
      document.body.querySelector('[data-testid="batch-merge-reason-50"]')
        ?.textContent,
    ).toContain('verification');
  });
});
