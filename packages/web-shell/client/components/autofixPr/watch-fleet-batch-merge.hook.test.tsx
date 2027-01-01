// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  useWatchFleetBatchMerge,
  type UseWatchFleetBatchMergeOptions,
} from './watch-fleet-batch-merge';
import type { ClassifiedFleetPr } from './watch-fleet-model';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HEAD_1 = '1111111111111111111111111111111111111111';

function makeFleetPr(
  prNumber: number,
  overrides: Partial<ClassifiedFleetPr> = {},
): ClassifiedFleetPr {
  return {
    prKey: `github.com/acme/widgets#${prNumber}`,
    prNumber,
    prUrl: `https://github.com/acme/widgets/pull/${prNumber}`,
    repo: 'acme/widgets',
    title: `PR #${prNumber}`,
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
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function mountHook(initial: UseWatchFleetBatchMergeOptions) {
  let latest!: ReturnType<typeof useWatchFleetBatchMerge>;
  function Harness({ opts }: { opts: UseWatchFleetBatchMergeOptions }) {
    const value = useWatchFleetBatchMerge(opts);
    useEffect(() => {
      latest = value;
    });
    latest = value;
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness opts={initial} />);
  });
  return {
    get current() {
      return latest;
    },
  };
}

describe('useWatchFleetBatchMerge', () => {
  it('keeps original PR order when opening batch merge from the fleet until the user changes it', () => {
    const colliding = makeFleetPr(60, {
      collisionGroup: {
        groupKey: 'g60',
        prKeys: ['github.com/acme/widgets#60', 'github.com/acme/widgets#61'],
        sharedFiles: ['src/shared.ts'],
        activePrKey: null,
      },
    });
    const safe = makeFleetPr(62);
    const hook = mountHook({
      visibleClassified: [colliding, safe],
      watchSelectedTargets: [],
      decisionFilter: 'ready_to_merge',
      disabled: false,
      onRefreshAfterMerge: vi.fn(),
    });
    expect(hook.current.barAction?.count).toBe(2);
    act(() => hook.current.barAction!.onOpen());
    expect(hook.current.dialogTargets?.map((t) => t.prNumber)).toEqual([
      60, 62,
    ]);
  });

  it('keeps watch-selected target order when opening batch merge', () => {
    const colliding = makeFleetPr(70, {
      collisionGroup: {
        groupKey: 'g70',
        prKeys: ['github.com/acme/widgets#70', 'github.com/acme/widgets#71'],
        sharedFiles: ['src/shared.ts'],
        activePrKey: null,
      },
    });
    const safe = makeFleetPr(72);
    const hook = mountHook({
      visibleClassified: [],
      watchSelectedTargets: [colliding, safe],
      decisionFilter: 'all',
      disabled: false,
      onRefreshAfterMerge: vi.fn(),
    });
    expect(hook.current.barAction?.count).toBe(2);
    act(() => hook.current.barAction!.onOpen());
    expect(hook.current.dialogTargets?.map((t) => t.prNumber)).toEqual([
      70, 72,
    ]);
  });
});
