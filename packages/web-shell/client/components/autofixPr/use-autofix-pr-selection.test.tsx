// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AutofixPrBatchStartItemResult,
  AutofixPrBatchStartSummary,
} from './AutofixPrContext';
import {
  autofixPrSelectionTargetKey,
  canonicalAutofixPrSelectionKey,
  useAutofixPrSelection,
  type AutofixPrSelectionState,
  type AutofixPrSelectionTarget,
  type UseAutofixPrSelectionOptions,
} from './use-autofix-pr-selection';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Target extends AutofixPrSelectionTarget {
  prKey: string;
  prUrl: string;
  prNumber: number;
  label: string;
}

const target = (repo: string, prNumber: number): Target => ({
  prKey: `github.com/acme/${repo}#${prNumber}`,
  prUrl: `https://github.com/acme/${repo}/pull/${prNumber}`,
  prNumber,
  label: `${repo}#${prNumber}`,
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function mountHook(initial: UseAutofixPrSelectionOptions<Target>) {
  let latest!: AutofixPrSelectionState<Target>;
  function Harness({ opts }: { opts: UseAutofixPrSelectionOptions<Target> }) {
    const value = useAutofixPrSelection<Target>(opts);
    useEffect(() => {
      latest = value;
    });
    latest = value;
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const renderWith = (opts: UseAutofixPrSelectionOptions<Target>) => {
    act(() => {
      root!.render(<Harness opts={opts} />);
    });
  };
  renderWith(initial);
  return {
    get current() {
      return latest;
    },
    rerender: renderWith,
  };
}

function makeSummary(
  targets: ReadonlyArray<Target>,
  failed: ReadonlyMap<string, string> = new Map(),
): AutofixPrBatchStartSummary {
  const failedItems: AutofixPrBatchStartSummary['failed'] = [];
  const results: AutofixPrBatchStartItemResult[] = [];
  let started = 0;
  for (const item of targets) {
    const error = failed.get(item.prUrl);
    if (error !== undefined) {
      failedItems.push({
        prNumber: item.prNumber,
        prUrl: item.prUrl,
        error,
      });
      results.push({
        prKey: item.prKey,
        prNumber: item.prNumber,
        prUrl: item.prUrl,
        status: 'failed',
        error,
      });
    } else {
      started += 1;
      results.push({
        prKey: item.prKey,
        prNumber: item.prNumber,
        prUrl: item.prUrl,
        status: 'started',
        queued: false,
        degraded: false,
      });
    }
  }
  return {
    total: targets.length,
    started,
    queued: 0,
    degradedCount: 0,
    failed: failedItems,
    results,
  };
}

describe('useAutofixPrSelection', () => {
  it('selects only visible eligible targets, dedupes, and keeps cross-repo same-number PRs distinct', () => {
    const widgets = target('widgets', 12);
    const other = target('other', 12);
    const hidden = target('widgets', 99);
    const ineligible = target('widgets', 77);
    const startBatch = vi.fn().mockResolvedValue(makeSummary([widgets, other]));
    const hook = mountHook({
      visiblePrKeys: new Set([
        widgets.prKey,
        other.prKey,
        ineligible.prKey,
        'github.com/acme/widgets#12',
      ]),
      batchTargets: [widgets, { ...widgets }, other, hidden],
      startBatch,
    });

    expect(hook.current.selectableCount).toBe(2);
    expect(hook.current.isSelectable(widgets)).toBe(true);
    expect(hook.current.isSelectable(other.prKey)).toBe(true);
    expect(hook.current.isSelectable(hidden.prKey)).toBe(false);
    expect(hook.current.isSelectable(ineligible.prKey)).toBe(false);

    act(() => hook.current.toggleAll());
    expect([...hook.current.selectedKeys].sort()).toEqual(
      [other.prKey, widgets.prKey].sort(),
    );
    expect(hook.current.allSelectableSelected).toBe(true);
    expect(hook.current.partiallySelected).toBe(false);

    // Hidden or ineligible PRs can never be toggled into the selection.
    act(() => {
      hook.current.toggle(hidden.prKey);
      hook.current.toggle(ineligible.prUrl);
    });
    expect(hook.current.isSelected(hidden.prKey)).toBe(false);
    expect(hook.current.isSelected(ineligible.prKey)).toBe(false);

    act(() => hook.current.toggle(other.prKey));
    expect(hook.current.isSelected(widgets.prKey)).toBe(true);
    expect(hook.current.isSelected(other.prKey)).toBe(false);
    expect(hook.current.partiallySelected).toBe(true);

    act(() => hook.current.toggle(widgets.prUrl));
    expect(hook.current.selectedCount).toBe(0);
    expect(hook.current.partiallySelected).toBe(false);

    act(() => hook.current.toggleAll());
    expect(hook.current.selectedTargets).toEqual([widgets, other]);

    // Toggling all again clears instead of selecting outside the visible set.
    act(() => hook.current.toggleAll());
    expect(hook.current.selectedCount).toBe(0);
  });

  it('dispatches only still-visible eligible selected targets and never falls back to all when empty', async () => {
    const a = target('widgets', 1);
    const b = target('widgets', 2);
    const c = target('widgets', 3);
    const startBatch = vi.fn(async (targets: ReadonlyArray<Target>) =>
      makeSummary(targets),
    );
    const hook = mountHook({
      visiblePrKeys: new Set([a.prKey, b.prKey, c.prKey]),
      batchTargets: [a, b, c],
      startBatch,
    });

    act(() => hook.current.toggleAll());
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(startBatch).toHaveBeenLastCalledWith([a, b, c]);
    expect(hook.current.selectedCount).toBe(0);

    // A fresh selection that shrinks to A only dispatches just A.
    act(() => hook.current.toggleAll());
    hook.rerender({
      visiblePrKeys: new Set([a.prKey]),
      batchTargets: [a, b, c],
      startBatch,
    });
    expect(hook.current.selectedTargets).toEqual([a]);
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(startBatch).toHaveBeenLastCalledWith([a]);

    // Filter switches to an ineligible PR: effective selection is empty and
    // no fallback dispatch of the full target list happens.
    startBatch.mockClear();
    hook.rerender({
      visiblePrKeys: new Set([c.prKey]),
      batchTargets: [a, b],
      startBatch,
    });
    expect(hook.current.selectedCount).toBe(0);
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(startBatch).not.toHaveBeenCalled();

    // Eligibility changes also prune the selection instead of widening it.
    hook.rerender({
      visiblePrKeys: new Set([a.prKey, b.prKey]),
      batchTargets: [a, b],
      startBatch,
    });
    act(() => hook.current.toggleAll());
    hook.rerender({
      visiblePrKeys: new Set([a.prKey, b.prKey]),
      batchTargets: [b],
      startBatch,
    });
    expect(hook.current.selectedTargets).toEqual([b]);
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(startBatch).toHaveBeenLastCalledWith([b]);
  });

  it('retries only failed selected targets that remain visible and eligible', async () => {
    const widgets = target('widgets', 1);
    const other = target('other', 1);
    const ok = target('widgets', 2);
    const startBatch = vi
      .fn<
        (targets: ReadonlyArray<Target>) => Promise<AutofixPrBatchStartSummary>
      >()
      .mockImplementation(async (targets) => {
        const failures = new Map<string, string>();
        for (const item of targets) {
          if (item.label === 'widgets#1' || item.label === 'other#1') {
            failures.set(item.prUrl, `failed ${item.label}`);
          }
        }
        return makeSummary(targets, failures);
      });
    const hook = mountHook({
      visiblePrKeys: new Set([widgets.prKey, other.prKey, ok.prKey]),
      batchTargets: [widgets, other, ok],
      startBatch,
    });

    act(() => hook.current.toggleAll());
    let firstSummary: AutofixPrBatchStartSummary | null = null;
    await act(async () => {
      firstSummary = await hook.current.startSelected();
    });
    expect(firstSummary?.results?.map((result) => result.status)).toEqual([
      'failed',
      'failed',
      'started',
    ]);
    expect(hook.current.retryTargets).toEqual([widgets, other]);

    // Deselecting a failed PR removes it from the retry scope.
    act(() => hook.current.toggle(other.prKey));
    expect(hook.current.retryTargets).toEqual([widgets]);

    // Hiding the remaining failed PR also empties the retry scope without
    // dispatching the full selection or successful items.
    hook.rerender({
      visiblePrKeys: new Set([other.prKey, ok.prKey]),
      batchTargets: [widgets, other, ok],
      startBatch,
    });
    startBatch.mockClear();
    await act(async () => {
      const retried = await hook.current.retryFailed();
      expect(retried).toBeNull();
    });
    expect(startBatch).not.toHaveBeenCalled();

    // Bringing it back while still selected retries only that failed PR.
    hook.rerender({
      visiblePrKeys: new Set([widgets.prKey, other.prKey, ok.prKey]),
      batchTargets: [widgets, other, ok],
      startBatch,
    });
    // Selection was pruned while hidden, so reselect the failed item only.
    act(() => {
      hook.current.toggleAll();
      hook.current.toggle(other.prKey);
      hook.current.toggle(ok.prKey);
    });
    expect(hook.current.isSelected(widgets.prKey)).toBe(true);
    // A fresh batch clears stale failed items from scope safety: simulate the
    // retry producing only the widgets failure so the next retry narrows to it.
    startBatch.mockImplementationOnce(async (targets) =>
      makeSummary(targets, new Map([[widgets.prUrl, 'still failing']])),
    );
    startBatch.mockClear();
    await act(async () => {
      await hook.current.retryFailed();
    });
    expect(startBatch).toHaveBeenCalledWith([widgets]);
    expect(hook.current.retryTargets).toEqual([widgets]);
  });

  it('preserves only visible selection intent through pending admission and retries only eligible failures', async () => {
    const failed = target('widgets', 1);
    const started = target('widgets', 2);
    const hidden = target('widgets', 3);
    const removed = target('widgets', 4);
    const unchecked = target('widgets', 5);
    const batchTargets = [failed, started, hidden, removed, unchecked];
    const visiblePrKeys = batchTargets.map((item) => item.prKey);
    let resolve!: (summary: AutofixPrBatchStartSummary) => void;
    const startBatch = vi
      .fn(async (targets: ReadonlyArray<Target>) => makeSummary(targets))
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolve = res;
          }),
      );
    const opts = { visiblePrKeys, batchTargets, startBatch };
    const hook = mountHook(opts);
    act(() => hook.current.toggleAll());
    let pending!: Promise<AutofixPrBatchStartSummary | null>;
    act(() => {
      pending = hook.current.startSelected();
    });
    hook.rerender({ ...opts, batchTargets: [] });
    expect(hook.current.selectedTargets).toEqual([]);
    expect(hook.current.isSelectable(failed)).toBe(false);
    hook.rerender({
      ...opts,
      visiblePrKeys: visiblePrKeys.filter((key) => key !== hidden.prKey),
      batchTargets: [unchecked],
    });
    expect(hook.current.isSelected(unchecked)).toBe(true);
    act(() => hook.current.toggle(unchecked));
    hook.rerender({
      ...opts,
      batchTargets: [failed, started, hidden, unchecked],
    });
    await act(async () => {
      const failures = new Map(
        [failed, hidden, removed, unchecked].map((item) => [
          item.prUrl,
          'failed',
        ]),
      );
      resolve(makeSummary(batchTargets, failures));
      await pending;
    });
    hook.rerender(opts);
    expect(hook.current.retryTargets).toEqual([failed]);
    await act(async () => {
      await hook.current.retryFailed();
    });
    expect(startBatch.mock.calls).toEqual([[batchTargets], [[failed]]]);
    expect(hook.current.retryTargets).toEqual([]);
  });

  it.each(['unchanged', 'filtered', 'cleared', 'still hidden'])(
    'handles queued rows leaving the unwatched filter while submitting (%s)',
    async (scenario) => {
      const failed = target('widgets', 1);
      const started = target('widgets', 2);
      const batchTargets = [failed, started];
      let resolve!: (summary: AutofixPrBatchStartSummary) => void;
      const startBatch = vi
        .fn(async (targets: ReadonlyArray<Target>) => makeSummary(targets))
        .mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolve = res;
            }),
        );
      const opts = {
        filterKey: 'unwatched',
        visiblePrKeys: batchTargets.map((item) => item.prKey),
        batchTargets,
        startBatch,
      };
      const hook = mountHook(opts);
      act(() => hook.current.toggleAll());
      let pending!: Promise<AutofixPrBatchStartSummary | null>;
      act(() => {
        pending = hook.current.startSelected();
      });
      const queued = { ...opts, visiblePrKeys: [], batchTargets: [] };
      hook.rerender(queued);
      expect(hook.current.selectedTargets).toEqual([]);
      if (scenario === 'filtered') {
        hook.rerender({ ...queued, filterKey: 'unwatched:other' });
        hook.rerender(queued);
      }
      if (scenario === 'cleared') act(() => hook.current.clearSelection());
      hook.rerender({
        ...opts,
        visiblePrKeys: scenario === 'still hidden' ? [] : [failed.prKey],
        batchTargets: [failed],
      });
      await act(async () => {
        resolve(makeSummary(batchTargets, new Map([[failed.prUrl, 'failed']])));
        await pending;
      });
      hook.rerender(opts);
      const expected = scenario === 'unchanged' ? [failed] : [];
      expect(hook.current.selectedTargets).toEqual(expected);
      expect(hook.current.retryTargets).toEqual(expected);
      await act(async () => {
        await hook.current.retryFailed();
      });
      expect(startBatch.mock.calls).toEqual(
        scenario === 'unchanged'
          ? [[batchTargets], [[failed]]]
          : [[batchTargets]],
      );
    },
  );

  it('matches failures by canonical URL not PR number across repositories', async () => {
    const widgets = target('widgets', 1);
    const other = target('other', 1);
    const startBatch = vi.fn(async (targets: ReadonlyArray<Target>) => {
      const failures = new Map<string, string>();
      if (targets.some((item) => item.prKey === other.prKey)) {
        failures.set(other.prUrl, 'failed other#1');
      }
      return makeSummary(targets, failures);
    });
    const hook = mountHook({
      visiblePrKeys: new Set([widgets.prKey, other.prKey]),
      batchTargets: [widgets, other],
      startBatch,
    });

    act(() => hook.current.toggleAll());
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(hook.current.selectedTargets).toEqual([other]);
    expect(hook.current.retryTargets).toEqual([other]);

    startBatch.mockClear();
    await act(async () => {
      await hook.current.retryFailed();
    });
    expect(startBatch).toHaveBeenCalledWith([other]);
  });

  it('ignores invalid or unparseable failure URLs instead of matching by number', async () => {
    const a = target('widgets', 1);
    const b = target('widgets', 2);
    const startBatch = vi.fn(async (targets: ReadonlyArray<Target>) => ({
      total: targets.length,
      started: 0,
      queued: 0,
      degradedCount: 0,
      failed: [
        { prNumber: 1, prUrl: 'not-a-pr-url', error: 'bad' },
        { prNumber: 2, prUrl: b.prUrl, error: 'real failure' },
      ],
      results: [
        {
          prKey: 'not-a-pr-url',
          prNumber: 1,
          prUrl: 'not-a-pr-url',
          status: 'failed' as const,
          error: 'bad',
        },
        {
          prKey: b.prKey,
          prNumber: 2,
          prUrl: b.prUrl,
          status: 'failed' as const,
          error: 'real failure',
        },
      ],
    }));
    const hook = mountHook({
      visiblePrKeys: new Set([a.prKey, b.prKey]),
      batchTargets: [a, b],
      startBatch,
    });
    act(() => hook.current.toggleAll());
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(hook.current.retryTargets).toEqual([b]);
  });

  it('keeps failed retry targets when the dispatcher ignores a busy batch', async () => {
    const a = target('widgets', 1);
    const startBatch = vi
      .fn<
        (targets: ReadonlyArray<Target>) => Promise<AutofixPrBatchStartSummary>
      >()
      .mockImplementationOnce(async (targets) =>
        makeSummary(targets, new Map([[a.prUrl, 'failed']])),
      )
      .mockResolvedValueOnce({
        total: 0,
        started: 0,
        queued: 0,
        degradedCount: 0,
        failed: [],
        results: [],
      });
    const hook = mountHook({
      visiblePrKeys: new Set([a.prKey]),
      batchTargets: [a],
      startBatch,
    });
    act(() => hook.current.toggleAll());
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(hook.current.retryTargets).toEqual([a]);

    await act(async () => {
      await hook.current.retryFailed();
    });
    expect(startBatch).toHaveBeenCalledTimes(2);
    expect(hook.current.retryTargets).toEqual([a]);
  });

  it('guards concurrent batches until the in-flight dispatch settles', async () => {
    const a = target('widgets', 1);
    let resolve!: (summary: AutofixPrBatchStartSummary) => void;
    const startBatch = vi.fn(
      () =>
        new Promise<AutofixPrBatchStartSummary>((res) => {
          resolve = res;
        }),
    );
    const hook = mountHook({
      visiblePrKeys: new Set([a.prKey]),
      batchTargets: [a],
      startBatch,
    });
    act(() => hook.current.toggleAll());
    let first!: Promise<AutofixPrBatchStartSummary | null>;
    let second!: Promise<AutofixPrBatchStartSummary | null>;
    act(() => {
      first = hook.current.startSelected();
      second = hook.current.startSelected();
    });
    expect(hook.current.submitting).toBe(true);
    await act(async () => {
      expect(await second).toBeNull();
      resolve(makeSummary([a]));
      await first;
    });
    expect(startBatch).toHaveBeenCalledTimes(1);
    expect(hook.current.submitting).toBe(false);
  });

  it('normalizes canonical keys from URLs and key strings', () => {
    expect(
      canonicalAutofixPrSelectionKey('https://GitHub.com/Acme/Widgets/pull/12'),
    ).toBe('github.com/acme/widgets#12');
    expect(canonicalAutofixPrSelectionKey('GitHub.com/Acme/Widgets#12')).toBe(
      'github.com/acme/widgets#12',
    );
    expect(
      canonicalAutofixPrSelectionKey('github.com/acme/widgets'),
    ).toBeNull();
    expect(
      autofixPrSelectionTargetKey({
        prUrl: 'https://github.com/acme/other/pull/12',
      }),
    ).toBe('github.com/acme/other#12');
    // Short keys share the repository's host-qualified canonical form.
    expect(canonicalAutofixPrSelectionKey('acme/widgets#12')).toBe(
      'github.com/acme/widgets#12',
    );
    expect(canonicalAutofixPrSelectionKey('acme/widgets#0')).toBeNull();
    expect(canonicalAutofixPrSelectionKey('acme/widgets#012')).toBeNull();
  });

  it('treats short prKey targets as selectable against canonical visible URLs', () => {
    const shortTarget = {
      prKey: 'acme/widgets#12',
      prUrl: 'https://github.com/acme/widgets/pull/12',
      prNumber: 12,
      label: 'widgets#12',
    };
    const hook = mountHook({
      visiblePrKeys: ['https://github.com/acme/widgets/pull/12'],
      batchTargets: [shortTarget],
      startBatch: vi.fn(async (targets) => makeSummary(targets)),
    });
    expect(hook.current.selectableCount).toBe(1);
    expect(hook.current.isSelectable(shortTarget)).toBe(true);
    act(() => hook.current.toggle(shortTarget));
    expect(hook.current.selectedTargets).toEqual([shortTarget]);
  });

  it('collects failures from summary.failed when results are omitted and from results alone', async () => {
    const a = target('widgets', 1);
    const b = target('widgets', 2);
    let call = 0;
    const startBatch = vi.fn(
      async (
        targets: ReadonlyArray<Target>,
      ): Promise<AutofixPrBatchStartSummary> => {
        call += 1;
        if (call === 1) {
          return {
            total: 1,
            started: 0,
            queued: 0,
            degradedCount: 0,
            failed: [{ prNumber: 1, prUrl: a.prUrl, error: 'failed a' }],
          };
        }
        if (call === 3) {
          return {
            total: 1,
            started: 0,
            queued: 0,
            degradedCount: 0,
            failed: [],
            results: [
              {
                prKey: b.prKey,
                prNumber: 2,
                prUrl: b.prUrl,
                status: 'failed',
                error: 'failed b',
              },
            ],
          };
        }
        return makeSummary(targets);
      },
    );
    const hook = mountHook({
      visiblePrKeys: new Set([a.prKey, b.prKey]),
      batchTargets: [a, b],
      startBatch,
    });

    act(() => hook.current.toggle(a.prKey));
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(hook.current.retryTargets).toEqual([a]);
    await act(async () => {
      await hook.current.retryFailed();
    });
    expect(startBatch).toHaveBeenLastCalledWith([a]);

    act(() => hook.current.toggle(b.prKey));
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(hook.current.retryTargets).toEqual([b]);
    await act(async () => {
      await hook.current.retryFailed();
    });
    expect(startBatch).toHaveBeenLastCalledWith([b]);
  });

  it('retains previously failed keys that were not part of a later retry', async () => {
    const a = target('widgets', 1);
    const b = target('widgets', 2);
    const startBatch = vi
      .fn<
        (targets: ReadonlyArray<Target>) => Promise<AutofixPrBatchStartSummary>
      >()
      .mockImplementationOnce(async (targets) =>
        makeSummary(
          targets,
          new Map([
            [a.prUrl, 'failed a'],
            [b.prUrl, 'failed b'],
          ]),
        ),
      )
      .mockImplementationOnce(async (targets) => makeSummary(targets));
    const hook = mountHook({
      visiblePrKeys: new Set([a.prKey, b.prKey]),
      batchTargets: [a, b],
      startBatch,
    });

    act(() => hook.current.toggleAll());
    await act(async () => {
      await hook.current.startSelected();
    });
    expect(hook.current.retryTargets).toEqual([a, b]);
    // Retry only A, which succeeds; B's failure must survive the retry.
    act(() => hook.current.toggle(b.prKey));
    await act(async () => {
      await hook.current.retryFailed();
    });
    expect(startBatch).toHaveBeenLastCalledWith([a]);
    expect(hook.current.isSelected(a.prKey)).toBe(false);
    act(() => hook.current.toggle(b.prKey));
    expect(hook.current.retryTargets).toEqual([b]);
  });

  it('never falls back to selectable targets when the selection is empty', async () => {
    const a = target('widgets', 1);
    const startBatch = vi.fn(async (targets) => makeSummary(targets));
    const hook = mountHook({
      visiblePrKeys: new Set([a.prKey]),
      batchTargets: [a],
      startBatch,
    });
    expect(hook.current.selectableCount).toBe(1);
    expect(hook.current.selectedCount).toBe(0);
    await act(async () => {
      expect(await hook.current.startSelected()).toBeNull();
    });
    expect(startBatch).not.toHaveBeenCalled();
  });
});
