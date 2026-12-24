// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  PrDiscussionTimeline,
  type PrDiscussionTimelineProps,
} from './PrDiscussionTimeline';
import {
  applyReactionGroupsToDiscussion,
  applyReviewThreadReplyToDiscussion,
  applyReviewThreadResolutionToDiscussion,
  createEmptyDiscussionActionLedger,
  reconcileDiscussionActions,
} from './pr-discussion-reconcile';
import type { PrDiscussionData } from './pr-discussion-types';
import {
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDiscussion,
  setControlValue,
} from '../../test/pr-panel-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const ago = (sec: number) =>
  new Date((SAMPLE_NOW_SECONDS - sec) * 1000).toISOString();

function mountTimeline(props: Partial<PrDiscussionTimelineProps> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const fullProps: PrDiscussionTimelineProps = {
    prNumber: 42,
    prUrl: SAMPLE_PR_URL,
    now: SAMPLE_NOW_SECONDS,
    ...props,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <PrDiscussionTimeline {...fullProps} />
      </I18nProvider>,
    );
  });
  return {
    container: container!,
    rerender(next: Partial<PrDiscussionTimelineProps>) {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <PrDiscussionTimeline {...fullProps} {...next} />
          </I18nProvider>,
        );
      });
    },
  };
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe('pr-discussion-reconcile', () => {
  it('reconciles replies, resolutions, and reactions completed after GET start, while pruning older entries', () => {
    const base = makeSampleDiscussion({
      id: 'PR_42',
      comments: [
        {
          id: 'IC_1',
          kind: 'issue_comment',
          author: 'alice',
          createdAt: ago(300),
          body: 'Looks good',
        },
      ],
      reviewThreads: [
        {
          id: 'PRRT_1',
          isResolved: false,
          isOutdated: false,
          viewerCanReply: true,
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          path: 'src/a.ts',
          line: 10,
          comments: [
            {
              id: 'PRRC_1',
              author: 'bob',
              createdAt: ago(200),
              body: 'Nit here',
            },
          ],
        },
      ],
    });

    const ledger = createEmptyDiscussionActionLedger();
    ledger.threadReplies.push(
      {
        threadId: 'PRRT_1',
        comment: {
          id: 'PRRC_new',
          author: 'wenshao',
          createdAt: ago(10),
          body: 'Fixed!',
        },
        postedAtSeq: 5,
      },
      {
        threadId: 'PRRT_1',
        comment: {
          id: 'PRRC_stale',
          author: 'wenshao',
          createdAt: ago(100),
          body: 'Deleted reply',
        },
        postedAtSeq: 2,
      },
    );
    ledger.threadResolutions.push({
      thread: {
        id: 'PRRT_1',
        isResolved: true,
        viewerCanResolve: false,
        viewerCanUnresolve: true,
      },
      updatedAtSeq: 6,
    });
    ledger.reactions.push({
      subjectId: 'IC_1',
      reactionGroups: [
        { content: 'THUMBS_UP', count: 2, viewerHasReacted: true },
      ],
      updatedAtSeq: 7,
    });

    // GET started at seq 3 -> mutations at seq 5, 6, 7 survive; seq 2 pruned.
    const { discussion: merged, nextLedger } = reconcileDiscussionActions(
      base,
      3,
      ledger,
    );
    expect(merged.reviewThreads[0]?.comments.map((c) => c.id)).toEqual([
      'PRRC_1',
      'PRRC_new',
    ]);
    expect(merged.reviewThreads[0]?.isResolved).toBe(true);
    expect(merged.comments[0]?.reactionGroups).toEqual([
      { content: 'THUMBS_UP', count: 2, viewerHasReacted: true },
    ]);
    expect(nextLedger.threadReplies).toHaveLength(1);

    // Authoritative GET started at seq 10 -> all earlier entries pruned.
    const { discussion: authoritative, nextLedger: emptyLedger } =
      reconcileDiscussionActions(base, 10, nextLedger);
    expect(authoritative.reviewThreads[0]?.isResolved).toBe(false);
    expect(authoritative.comments[0]?.reactionGroups).toBeUndefined();
    expect(emptyLedger.threadReplies).toHaveLength(0);
    expect(emptyLedger.threadResolutions).toHaveLength(0);
    expect(emptyLedger.reactions).toHaveLength(0);

    // Direct immutable helpers cover PR body reactions & reply dedupe.
    const withBodyReact = applyReactionGroupsToDiscussion(base, 'PR_42', [
      { content: 'ROCKET', count: 1, viewerHasReacted: true },
    ]);
    expect(withBodyReact.reactionGroups).toEqual([
      { content: 'ROCKET', count: 1, viewerHasReacted: true },
    ]);
    const clearedBodyReact = applyReactionGroupsToDiscussion(
      withBodyReact,
      'PR_42',
      [],
    );
    expect(clearedBodyReact.reactionGroups).toBeUndefined();
    const deduped = applyReviewThreadReplyToDiscussion(
      base,
      'PRRT_1',
      base.reviewThreads[0]!.comments[0]!,
    );
    expect(deduped).toBe(base);
    const unresolved = applyReviewThreadResolutionToDiscussion(base, {
      id: 'PRRT_1',
      isResolved: true,
    });
    expect(unresolved.reviewThreads[0]?.isResolved).toBe(true);
  });
});

describe('PrDiscussionTimeline S4 inline thread actions & reactions', () => {
  function sampleDiscussion(): PrDiscussionData {
    return makeSampleDiscussion({
      id: 'PR_42',
      reactionGroups: [
        { content: 'ROCKET', count: 1, viewerHasReacted: false },
      ],
      comments: [
        {
          id: 'IC_1',
          kind: 'issue_comment',
          author: 'alice',
          createdAt: ago(600),
          body: 'Ship it!',
          reactionGroups: [
            { content: 'THUMBS_UP', count: 2, viewerHasReacted: true },
          ],
        },
      ],
      reviewThreads: [
        {
          id: 'PRRT_1',
          isResolved: false,
          isOutdated: false,
          viewerCanReply: true,
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          path: 'src/app.ts',
          line: 14,
          comments: [
            {
              id: 'PRRC_1',
              author: 'reviewer',
              createdAt: ago(300),
              body: 'Guard the empty case.',
            },
          ],
        },
        {
          id: 'PRRT_2',
          isResolved: true,
          isOutdated: false,
          viewerCanReply: false,
          viewerCanResolve: false,
          viewerCanUnresolve: true,
          path: 'src/util.ts',
          line: 8,
          comments: [
            {
              id: 'PRRC_2',
              author: 'reviewer',
              createdAt: ago(500),
              body: 'Fixed earlier.',
            },
          ],
        },
      ],
    });
  }

  it('supports inline thread reply (keeps draft on error, clears on success), resolve/unresolve, and reaction toggle', async () => {
    const onReplyToThread = vi
      .fn<(id: string, body: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce(undefined);
    const onSetThreadResolution = vi
      .fn<(id: string, resolved: boolean) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onToggleReaction = vi
      .fn<
        (
          subjectId: string,
          content:
            | 'THUMBS_UP'
            | 'THUMBS_DOWN'
            | 'LAUGH'
            | 'HOORAY'
            | 'CONFUSED'
            | 'HEART'
            | 'ROCKET'
            | 'EYES',
          action: 'add' | 'remove',
        ) => Promise<void>
      >()
      .mockResolvedValue(undefined);

    const { container: rootEl } = mountTimeline({
      discussion: sampleDiscussion(),
      canReplyToThreads: true,
      onReplyToThread,
      canResolveThreads: true,
      onSetThreadResolution,
      canReact: true,
      onToggleReaction,
    });

    // Reply form is collapsed by default; clicking Reply opens it.
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-form-PRRT_1"]',
      ),
    ).toBeNull();
    const openReply = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-thread-reply-open-PRRT_1"]',
    )!;
    act(() => openReply.click());

    const input = rootEl.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-review-thread-reply-input-PRRT_1"]',
    )!;
    act(() => setControlValue(input, 'Added empty guard.'));

    // First attempt rejects -> error shown and draft preserved.
    const submitBtn = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-thread-reply-submit-PRRT_1"]',
    )!;
    await act(async () => {
      submitBtn.click();
    });
    expect(onReplyToThread).toHaveBeenNthCalledWith(
      1,
      'PRRT_1',
      'Added empty guard.',
    );
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-error-PRRT_1"]',
      )?.textContent,
    ).toContain('Network timeout');
    expect(input.value).toBe('Added empty guard.');

    // Second attempt succeeds -> form closes.
    await act(async () => {
      submitBtn.click();
    });
    expect(onReplyToThread).toHaveBeenNthCalledWith(
      2,
      'PRRT_1',
      'Added empty guard.',
    );
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-form-PRRT_1"]',
      ),
    ).toBeNull();

    // Resolve PRRT_1 and unresolve PRRT_2.
    const resolveBtn = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-thread-resolve-PRRT_1"]',
    )!;
    await act(async () => {
      resolveBtn.click();
    });
    expect(onSetThreadResolution).toHaveBeenCalledWith('PRRT_1', true);

    const unresolveBtn = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-thread-unresolve-PRRT_2"]',
    )!;
    await act(async () => {
      unresolveBtn.click();
    });
    expect(onSetThreadResolution).toHaveBeenCalledWith('PRRT_2', false);

    // Toggle existing viewerHasReacted=true reaction on IC_1 -> sends 'remove'.
    const pill = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-reaction-pill-IC_1-THUMBS_UP"]',
    )!;
    await act(async () => {
      pill.click();
    });
    expect(onToggleReaction).toHaveBeenCalledWith(
      'IC_1',
      'THUMBS_UP',
      'remove',
    );

    // Add new HEART reaction via picker on PR body.
    const addBtn = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-reaction-add-PR_42"]',
    )!;
    act(() => addBtn.click());
    const heartOpt = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-reaction-option-PR_42-HEART"]',
    )!;
    await act(async () => {
      heartOpt.click();
    });
    expect(onToggleReaction).toHaveBeenCalledWith('PR_42', 'HEART', 'add');
  });

  it('hides interactive controls when the S4 capability is unsupported', () => {
    const { container: rootEl } = mountTimeline({
      discussion: sampleDiscussion(),
      canReplyToThreads: false,
      canResolveThreads: false,
      canReact: false,
    });

    expect(
      rootEl.querySelector('[data-testid="pr-review-thread-resolve-PRRT_1"]'),
    ).toBeNull();
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-open-PRRT_1"]',
      ),
    ).toBeNull();
    expect(
      rootEl.querySelector('[data-testid="pr-reaction-add-IC_1"]'),
    ).toBeNull();
    // Existing reaction counts remain visible as read-only pills.
    const readOnlyPill = rootEl.querySelector(
      '[data-testid="pr-reaction-pill-IC_1-THUMBS_UP"]',
    );
    expect(readOnlyPill?.tagName).toBe('SPAN');
    expect(readOnlyPill?.textContent).toContain('2');
  });

  it('hides per-thread reply/resolve actions whose viewerCan* permission flags are false', () => {
    const onReplyToThread =
      vi.fn<(id: string, body: string) => Promise<void>>();
    const onSetThreadResolution =
      vi.fn<(id: string, resolved: boolean) => Promise<void>>();
    const fixture = sampleDiscussion();
    fixture.reviewThreads = [
      ...fixture.reviewThreads,
      {
        id: 'PRRT_3',
        isResolved: false,
        isOutdated: false,
        viewerCanReply: false,
        viewerCanResolve: false,
        viewerCanUnresolve: true,
        path: 'src/denied.ts',
        line: 21,
        comments: [
          {
            id: 'PRRC_3',
            author: 'reviewer',
            createdAt: ago(400),
            body: 'No permission here.',
          },
        ],
      },
    ];

    const { container: rootEl } = mountTimeline({
      discussion: fixture,
      canReplyToThreads: true,
      onReplyToThread,
      canResolveThreads: true,
      onSetThreadResolution,
    });

    // PRRT_1 grants both permissions.
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-open-PRRT_1"]',
      ),
    ).not.toBeNull();
    expect(
      rootEl.querySelector('[data-testid="pr-review-thread-resolve-PRRT_1"]'),
    ).not.toBeNull();
    // PRRT_2 is resolved: viewerCanReply=false hides Reply while
    // viewerCanUnresolve=true keeps Unresolve visible.
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-open-PRRT_2"]',
      ),
    ).toBeNull();
    expect(
      rootEl.querySelector('[data-testid="pr-review-thread-unresolve-PRRT_2"]'),
    ).not.toBeNull();
    // PRRT_3 is unresolved with both permissions false.
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-open-PRRT_3"]',
      ),
    ).toBeNull();
    expect(
      rootEl.querySelector('[data-testid="pr-review-thread-resolve-PRRT_3"]'),
    ).toBeNull();
  });

  it('serializes concurrent reaction toggles on the same subject to prevent out-of-order overwrites', async () => {
    let resolveFirst: (() => void) | undefined;
    const onToggleReaction = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { container: rootEl } = mountTimeline({
      discussion: sampleDiscussion(),
      canReact: true,
      onToggleReaction,
    });
    const pill = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-reaction-pill-IC_1-THUMBS_UP"]',
    )!;
    const addBtn = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-reaction-add-IC_1"]',
    )!;
    act(() => pill.click());
    expect(onToggleReaction).toHaveBeenCalledTimes(1);
    expect(pill.disabled).toBe(true);
    expect(addBtn.disabled).toBe(true);

    await act(async () => {
      resolveFirst?.();
    });
    expect(pill.disabled).toBe(false);
    expect(addBtn.disabled).toBe(false);
  });
});
