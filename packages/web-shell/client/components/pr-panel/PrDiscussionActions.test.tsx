// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  dispatchOverlayEscape,
  hasOpenOverlay,
  overlayStack,
} from '../overlays/overlay-stack';
import {
  PrDiscussionTimeline,
  type PrDiscussionTimelineProps,
} from './PrDiscussionTimeline';
import { createPrPanelDraftStore } from './pr-panel-drafts';
import {
  applyReactionGroupsToDiscussion,
  applyReviewThreadReplyToDiscussion,
  applyReviewThreadResolutionToDiscussion,
  createEmptyDiscussionActionLedger,
  reconcileDiscussionActions,
  usePrDiscussionActions,
} from './pr-discussion-reconcile';
import type {
  PrDiscussionData,
  PrReactionContent,
  PrReactionMutationResult,
} from './pr-discussion-types';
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
  const el = document.createElement('div');
  document.body.appendChild(el);
  const rt = createRoot(el);
  container = el;
  root = rt;
  const fullProps: PrDiscussionTimelineProps = {
    prNumber: 42,
    prUrl: SAMPLE_PR_URL,
    now: SAMPLE_NOW_SECONDS,
    ...props,
  };
  act(() => {
    rt.render(
      <I18nProvider language="en">
        <PrDiscussionTimeline {...fullProps} />
      </I18nProvider>,
    );
  });
  return {
    container: el,
    rerender(next: Partial<PrDiscussionTimelineProps>) {
      act(() => {
        rt.render(
          <I18nProvider language="en">
            <PrDiscussionTimeline {...fullProps} {...next} />
          </I18nProvider>,
        );
      });
    },
    unmount() {
      act(() => rt.unmount());
      el.remove();
      if (root === rt) root = null;
      if (container === el) container = null;
    },
  };
}

function byTestIdIn<T extends HTMLElement = HTMLElement>(
  rootEl: HTMLElement,
  testId: string,
): T {
  const el = rootEl.querySelector<T>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`Missing element with data-testid="${testId}"`);
  return el;
}

function ReactionActionHookProbe({
  toggleReaction,
}: {
  toggleReaction: (
    subjectId: string,
    content: PrReactionContent,
    action: 'add' | 'remove',
  ) => Promise<PrReactionMutationResult>;
}) {
  const aliveRef = useRef(true);
  const activePrKeyRef = useRef('ws\u0000repo#108');
  const discussionEventSeqRef = useRef(0);
  const discussionActionLedgerRef = useRef(createEmptyDiscussionActionLedger());
  const discussionRef = useRef<PrDiscussionData | null>(null);
  const fetchDiscussionRef = useRef<unknown>(null);
  const { handleToggleReaction, pendingReactionSubjectIds } =
    usePrDiscussionActions({
      aliveRef,
      activePrKeyRef,
      discussionEventSeqRef,
      discussionActionLedgerRef,
      discussionRef,
      fetchDiscussionRef,
      setDiscussion: () => {},
      loadDiscussion: async () => {},
      loadDecision: async () => {},
      toggleReaction,
    });
  return (
    <>
      <span data-testid="hook-pending">
        {Array.from(pendingReactionSubjectIds).join(',')}
      </span>
      <button
        data-testid="hook-heart"
        onClick={() => {
          void handleToggleReaction('IC_1', 'HEART', 'add');
        }}
      >
        heart
      </button>
      <button
        data-testid="hook-rocket"
        onClick={() => {
          void handleToggleReaction('IC_1', 'ROCKET', 'add');
        }}
      >
        rocket
      </button>
    </>
  );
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
  overlayStack.clear();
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
      {
        id: 'PRRT_4',
        isResolved: true,
        isOutdated: false,
        viewerCanReply: false,
        viewerCanResolve: false,
        viewerCanUnresolve: false,
        path: 'src/resolved-no-perm.ts',
        line: 33,
        comments: [
          {
            id: 'PRRC_4',
            author: 'reviewer',
            createdAt: ago(350),
            body: 'Resolved without permission to reopen.',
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
    // PRRT_4 is resolved with viewerCanUnresolve=false: no Unresolve button.
    expect(
      rootEl.querySelector('[data-testid="pr-review-thread-unresolve-PRRT_4"]'),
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

  it('keeps comment and inline reply drafts when the PR URL only changes casing, and resets for a different repo', () => {
    const { container: rootEl, rerender } = mountTimeline({
      discussion: sampleDiscussion(),
      prUrl: 'https://github.com/Org/Repo/pull/108',
      canComment: true,
      onSubmitComment: vi.fn(async () => {}),
      canReplyToThreads: true,
      onReplyToThread: vi.fn(async () => {}),
    });
    const composer = rootEl.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-discussion-composer-input"]',
    )!;
    act(() => setControlValue(composer, 'bottom draft'));
    const openReply = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-thread-reply-open-PRRT_1"]',
    )!;
    act(() => openReply.click());
    const replyInput = rootEl.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-review-thread-reply-input-PRRT_1"]',
    )!;
    act(() => setControlValue(replyInput, 'reply draft'));

    // Canonicalised owner/repo casing for the same PR must not reset drafts.
    rerender({ prUrl: 'https://github.com/org/repo/pull/108' });
    expect(
      rootEl.querySelector<HTMLTextAreaElement>(
        '[data-testid="pr-discussion-composer-input"]',
      )?.value,
    ).toBe('bottom draft');
    expect(
      rootEl.querySelector<HTMLTextAreaElement>(
        '[data-testid="pr-review-thread-reply-input-PRRT_1"]',
      )?.value,
    ).toBe('reply draft');

    // A different repo with the same PR number is a different PR.
    rerender({ prUrl: 'https://github.com/other/repo/pull/108' });
    expect(
      rootEl.querySelector<HTMLTextAreaElement>(
        '[data-testid="pr-discussion-composer-input"]',
      )?.value,
    ).toBe('');
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-input-PRRT_1"]',
      ),
    ).toBeNull();
  });

  it('closes only the reaction picker on Escape and returns focus to its trigger', () => {
    const { container: rootEl } = mountTimeline({
      discussion: sampleDiscussion(),
      canReact: true,
      onToggleReaction: vi.fn(async () => {}),
    });
    const addBtn = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-reaction-add-IC_1"]',
    )!;
    act(() => addBtn.click());
    expect(
      rootEl.querySelector('[data-testid="pr-reaction-picker-IC_1"]'),
    ).not.toBeNull();
    expect(hasOpenOverlay('popup')).toBe(true);

    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    let handled = false;
    act(() => {
      handled = dispatchOverlayEscape(event);
    });
    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(
      rootEl.querySelector('[data-testid="pr-reaction-picker-IC_1"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(addBtn);
  });

  it('serializes reaction requests per subject at the panel level', async () => {
    let resolveFirst: (() => void) | undefined;
    const toggleReaction = vi.fn(
      () =>
        new Promise<PrReactionMutationResult>((resolve) => {
          resolveFirst = () =>
            resolve({
              v: 1,
              workspaceCwd: '/repo',
              prNumber: 108,
              subjectId: 'IC_1',
              content: 'HEART',
              viewerHasReacted: true,
              reactionGroups: [
                { content: 'HEART', count: 1, viewerHasReacted: true },
              ],
            });
        }),
    );
    const host = document.createElement('div');
    document.body.appendChild(host);
    const probeRoot = createRoot(host);
    try {
      act(() => {
        probeRoot.render(
          <ReactionActionHookProbe toggleReaction={toggleReaction} />,
        );
      });
      const heart = host.querySelector<HTMLButtonElement>(
        '[data-testid="hook-heart"]',
      )!;
      const rocket = host.querySelector<HTMLButtonElement>(
        '[data-testid="hook-rocket"]',
      )!;
      act(() => heart.click());
      expect(toggleReaction).toHaveBeenCalledTimes(1);
      expect(
        host.querySelector('[data-testid="hook-pending"]')?.textContent,
      ).toBe('IC_1');
      act(() => rocket.click());
      expect(toggleReaction).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveFirst?.();
        await Promise.resolve();
      });
      expect(
        host.querySelector('[data-testid="hook-pending"]')?.textContent,
      ).toBe('');
      act(() => rocket.click());
      expect(toggleReaction).toHaveBeenCalledTimes(2);
    } finally {
      act(() => probeRoot.unmount());
      host.remove();
    }
  });

  it('renders a remounted reaction bar as busy from panel-level pending state', () => {
    const { container: rootEl } = mountTimeline({
      discussion: sampleDiscussion(),
      canReact: true,
      onToggleReaction: vi.fn(async () => {}),
      pendingReactionSubjects: new Set(['IC_1']),
    });
    const pill = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-reaction-pill-IC_1-THUMBS_UP"]',
    )!;
    const add = rootEl.querySelector<HTMLButtonElement>(
      '[data-testid="pr-reaction-add-IC_1"]',
    )!;
    expect(pill.disabled).toBe(true);
    expect(add.disabled).toBe(true);
  });

  it('keeps fallback comments read-only while the full discussion is unavailable', () => {
    const { container: rootEl } = mountTimeline({
      discussion: null,
      fallbackBody: 'Fallback body',
      fallbackAuthor: 'alice',
      fallbackComments: [
        {
          id: 'IC_FALLBACK',
          kind: 'issue_comment',
          author: 'bob',
          createdAt: ago(120),
          bodyExcerpt: 'Fallback comment.',
        },
      ],
      canReact: true,
      onToggleReaction: vi.fn(async () => {}),
    });
    expect(
      rootEl.querySelector('[data-testid="pr-discussion-comment-IC_FALLBACK"]'),
    ).not.toBeNull();
    expect(
      rootEl.querySelector('[data-testid^="pr-reaction-add-"]'),
    ).toBeNull();
  });

  it('restores bottom comment, open reply form, and reply draft after a layout-switch remount', () => {
    const store = createPrPanelDraftStore();
    const props = {
      discussion: sampleDiscussion(),
      canComment: true,
      onSubmitComment: vi.fn(async () => {}),
      canReplyToThreads: true,
      onReplyToThread: vi.fn(async () => {}),
      draftKey: 'pr:org/repo#42',
      draftStore: store,
    };
    const first = mountTimeline(props);
    const composer = first.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-discussion-composer-input"]',
    )!;
    act(() => setControlValue(composer, 'bottom draft'));
    const openReply = first.container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-review-thread-reply-open-PRRT_1"]',
    )!;
    act(() => openReply.click());
    const replyInput = first.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-review-thread-reply-input-PRRT_1"]',
    )!;
    act(() => setControlValue(replyInput, 'reply draft'));
    first.unmount();

    const second = mountTimeline(props);
    expect(
      second.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="pr-discussion-composer-input"]',
      )?.value,
    ).toBe('bottom draft');
    expect(
      second.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="pr-review-thread-reply-input-PRRT_1"]',
      )?.value,
    ).toBe('reply draft');
  });

  it('shows PR body reactions even when the description is empty', () => {
    const { container: rootEl } = mountTimeline({
      discussion: makeSampleDiscussion({
        id: 'PR_42',
        body: '',
        reactionGroups: [
          { content: 'ROCKET', count: 1, viewerHasReacted: false },
        ],
      }),
      canReact: true,
      onToggleReaction: vi.fn(async () => {}),
    });
    expect(
      rootEl.querySelector('[data-testid="pr-reaction-pill-PR_42-ROCKET"]'),
    ).not.toBeNull();
    expect(
      rootEl.querySelector('[data-testid="pr-reaction-add-PR_42"]'),
    ).not.toBeNull();
  });

  it('keeps a pending comment submission across a layout-switch remount and prevents duplicate submits', async () => {
    const store = createPrPanelDraftStore();
    let resolveSubmit!: () => void;
    const onSubmitComment = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const draftKey = 'ws-a\u0000github.com/org/repo#42';
    const props = {
      discussion: sampleDiscussion(),
      canComment: true,
      onSubmitComment,
      draftKey,
      draftStore: store,
    };
    const first = mountTimeline(props);
    const composer = first.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-discussion-composer-input"]',
    )!;
    act(() => setControlValue(composer, 'pending bottom draft'));
    act(() =>
      byTestIdIn(first.container, 'pr-discussion-composer-submit').click(),
    );
    expect(onSubmitComment).toHaveBeenCalledTimes(1);
    expect(onSubmitComment).toHaveBeenCalledWith('pending bottom draft');
    expect(store.get(draftKey).pendingComment).toBe('pending bottom draft');
    first.unmount();

    const second = mountTimeline(props);
    const composerAfter = byTestIdIn<HTMLTextAreaElement>(
      second.container,
      'pr-discussion-composer-input',
    );
    const submitAfter = byTestIdIn<HTMLButtonElement>(
      second.container,
      'pr-discussion-composer-submit',
    );
    expect(composerAfter.value).toBe('pending bottom draft');
    expect(composerAfter.disabled).toBe(true);
    expect(submitAfter.disabled).toBe(true);

    // Programmatic form submit while pending must not start a second POST.
    const form = byTestIdIn<HTMLFormElement>(
      second.container,
      'pr-discussion-composer',
    );
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(onSubmitComment).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSubmit();
      await Promise.resolve();
    });
    expect(store.get(draftKey).pendingComment).toBeUndefined();
    expect(store.get(draftKey).commentDraft).toBe('');
    expect(
      byTestIdIn<HTMLTextAreaElement>(
        second.container,
        'pr-discussion-composer-input',
      ).value,
    ).toBe('');
  });

  it('keeps a pending inline reply across a layout-switch remount and clears it on success', async () => {
    const store = createPrPanelDraftStore();
    let resolveSubmit!: () => void;
    const onReplyToThread = vi.fn(
      (_threadId: string, _body: string) =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const draftKey = 'ws-a\u0000github.com/org/repo#43';
    const props = {
      discussion: sampleDiscussion(),
      canReplyToThreads: true,
      onReplyToThread,
      draftKey,
      draftStore: store,
    };
    const first = mountTimeline(props);
    act(() =>
      byTestIdIn(first.container, 'pr-review-thread-reply-open-PRRT_1').click(),
    );
    act(() =>
      setControlValue(
        byTestIdIn<HTMLTextAreaElement>(
          first.container,
          'pr-review-thread-reply-input-PRRT_1',
        ),
        'pending reply draft',
      ),
    );
    act(() =>
      byTestIdIn(
        first.container,
        'pr-review-thread-reply-submit-PRRT_1',
      ).click(),
    );
    expect(onReplyToThread).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = mountTimeline(props);
    const inputAfter = byTestIdIn<HTMLTextAreaElement>(
      second.container,
      'pr-review-thread-reply-input-PRRT_1',
    );
    const submitAfter = byTestIdIn<HTMLButtonElement>(
      second.container,
      'pr-review-thread-reply-submit-PRRT_1',
    );
    expect(inputAfter.value).toBe('pending reply draft');
    expect(inputAfter.disabled).toBe(true);
    expect(submitAfter.disabled).toBe(true);

    const form = byTestIdIn<HTMLFormElement>(
      second.container,
      'pr-review-thread-reply-form-PRRT_1',
    );
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(onReplyToThread).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSubmit();
      await Promise.resolve();
    });
    expect(store.get(draftKey).pendingReplies).toEqual({});
    expect(store.get(draftKey).replyDrafts).toEqual({});
    expect(store.get(draftKey).openReplyThreads).toEqual([]);
    expect(
      second.container.querySelector(
        '[data-testid="pr-review-thread-reply-form-PRRT_1"]',
      ),
    ).toBeNull();
    expect(
      second.container.querySelector(
        '[data-testid="pr-review-thread-reply-open-PRRT_1"]',
      ),
    ).not.toBeNull();
  });

  it('clears both thread drafts when two replies complete in the same batch', async () => {
    const store = createPrPanelDraftStore();
    const resolvers: Array<() => void> = [];
    const onReplyToThread = vi.fn(
      (_threadId: string, _body: string) =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const fixture = sampleDiscussion();
    fixture.reviewThreads = fixture.reviewThreads.map((thread) =>
      thread.id === 'PRRT_2'
        ? { ...thread, isResolved: false, viewerCanReply: true }
        : thread,
    );
    const draftKey = 'ws-a\u0000github.com/org/repo#44';
    const { container: rootEl } = mountTimeline({
      discussion: fixture,
      canReplyToThreads: true,
      onReplyToThread,
      draftKey,
      draftStore: store,
    });
    for (const threadId of ['PRRT_1', 'PRRT_2']) {
      act(() =>
        byTestIdIn(rootEl, `pr-review-thread-reply-open-${threadId}`).click(),
      );
      act(() =>
        setControlValue(
          byTestIdIn<HTMLTextAreaElement>(
            rootEl,
            `pr-review-thread-reply-input-${threadId}`,
          ),
          `draft for ${threadId}`,
        ),
      );
    }
    act(() => {
      byTestIdIn(rootEl, 'pr-review-thread-reply-submit-PRRT_1').click();
      byTestIdIn(rootEl, 'pr-review-thread-reply-submit-PRRT_2').click();
    });
    expect(onReplyToThread).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers[0]?.();
      resolvers[1]?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store.get(draftKey).replyDrafts).toEqual({});
    expect(store.get(draftKey).openReplyThreads).toEqual([]);
    expect(store.get(draftKey).pendingReplies).toEqual({});
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-form-PRRT_1"]',
      ),
    ).toBeNull();
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-form-PRRT_2"]',
      ),
    ).toBeNull();
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-open-PRRT_1"]',
      ),
    ).not.toBeNull();
    expect(
      rootEl.querySelector(
        '[data-testid="pr-review-thread-reply-open-PRRT_2"]',
      ),
    ).not.toBeNull();
  });

  it('keeps the draft and re-enables submission when a pending reply fails after a remount', async () => {
    const store = createPrPanelDraftStore();
    let rejectSubmit!: (err: Error) => void;
    const onReplyToThread = vi.fn(
      (_threadId: string, _body: string) =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );
    const draftKey = 'ws-a\u0000github.com/org/repo#45';
    const props = {
      discussion: sampleDiscussion(),
      canReplyToThreads: true,
      onReplyToThread,
      draftKey,
      draftStore: store,
    };
    const first = mountTimeline(props);
    act(() =>
      byTestIdIn(first.container, 'pr-review-thread-reply-open-PRRT_1').click(),
    );
    act(() =>
      setControlValue(
        byTestIdIn<HTMLTextAreaElement>(
          first.container,
          'pr-review-thread-reply-input-PRRT_1',
        ),
        'draft kept on failure',
      ),
    );
    act(() =>
      byTestIdIn(
        first.container,
        'pr-review-thread-reply-submit-PRRT_1',
      ).click(),
    );
    first.unmount();

    const second = mountTimeline(props);
    await act(async () => {
      rejectSubmit(new Error('Network timeout'));
      await Promise.resolve();
    });
    expect(store.get(draftKey).pendingReplies).toEqual({});
    expect(store.get(draftKey).replyDrafts).toEqual({
      PRRT_1: 'draft kept on failure',
    });
    const input = byTestIdIn<HTMLTextAreaElement>(
      second.container,
      'pr-review-thread-reply-input-PRRT_1',
    );
    expect(input.value).toBe('draft kept on failure');
    expect(input.disabled).toBe(false);
    expect(
      byTestIdIn<HTMLButtonElement>(
        second.container,
        'pr-review-thread-reply-submit-PRRT_1',
      ).disabled,
    ).toBe(false);
    expect(store.get(draftKey).replyErrors).toEqual({
      PRRT_1: 'Network timeout',
    });
    expect(
      byTestIdIn(second.container, 'pr-review-thread-reply-error-PRRT_1')
        .textContent,
    ).toContain('Network timeout');
  });

  it('keeps the comment draft and shows its error when a pending comment fails after a remount', async () => {
    const store = createPrPanelDraftStore();
    let rejectSubmit!: (err: Error) => void;
    const onSubmitComment = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );
    const draftKey = 'ws-a\u0000github.com/org/repo#46';
    const props = {
      discussion: sampleDiscussion(),
      canComment: true,
      onSubmitComment,
      draftKey,
      draftStore: store,
    };
    const first = mountTimeline(props);
    act(() =>
      setControlValue(
        byTestIdIn<HTMLTextAreaElement>(
          first.container,
          'pr-discussion-composer-input',
        ),
        'comment kept on failure',
      ),
    );
    act(() =>
      byTestIdIn(first.container, 'pr-discussion-composer-submit').click(),
    );
    first.unmount();

    const second = mountTimeline(props);
    await act(async () => {
      rejectSubmit(new Error('Comment timeout'));
      await Promise.resolve();
    });
    expect(store.get(draftKey).pendingComment).toBeUndefined();
    expect(store.get(draftKey).commentDraft).toBe('comment kept on failure');
    expect(store.get(draftKey).commentError).toBe('Comment timeout');
    const input = byTestIdIn<HTMLTextAreaElement>(
      second.container,
      'pr-discussion-composer-input',
    );
    expect(input.value).toBe('comment kept on failure');
    expect(input.disabled).toBe(false);
    expect(
      byTestIdIn(second.container, 'pr-discussion-composer-error').textContent,
    ).toContain('Comment timeout');
  });

  it('keeps resolution pending state and its error across a layout-switch remount', async () => {
    const store = createPrPanelDraftStore();
    let rejectResolve!: (err: Error) => void;
    const onSetThreadResolution = vi.fn(
      (_threadId: string, _resolved: boolean) =>
        new Promise<void>((_resolve, reject) => {
          rejectResolve = reject;
        }),
    );
    const draftKey = 'ws-a\u0000github.com/org/repo#47';
    const props = {
      discussion: sampleDiscussion(),
      canResolveThreads: true,
      onSetThreadResolution,
      draftKey,
      draftStore: store,
    };
    const first = mountTimeline(props);
    act(() =>
      byTestIdIn(first.container, 'pr-review-thread-resolve-PRRT_1').click(),
    );
    first.unmount();

    const second = mountTimeline(props);
    const pendingButton = byTestIdIn<HTMLButtonElement>(
      second.container,
      'pr-review-thread-resolve-PRRT_1',
    );
    expect(pendingButton.disabled).toBe(true);
    await act(async () => {
      rejectResolve(new Error('Resolution timeout'));
      await Promise.resolve();
    });
    expect(store.get(draftKey).resolutionErrors).toEqual({
      PRRT_1: 'Resolution timeout',
    });
    expect(
      byTestIdIn(second.container, 'pr-review-thread-error-PRRT_1').textContent,
    ).toContain('Resolution timeout');
    expect(
      byTestIdIn<HTMLButtonElement>(
        second.container,
        'pr-review-thread-resolve-PRRT_1',
      ).disabled,
    ).toBe(false);
  });

  it('isolates drafts by the stable PR identity key', () => {
    const store = createPrPanelDraftStore();
    const baseProps = {
      discussion: sampleDiscussion(),
      canComment: true,
      onSubmitComment: vi.fn(async () => {}),
      draftStore: store,
    };
    const keyA = 'ws-a\u0000github.com/org/repo#42';
    const keyB = 'ws-b\u0000github.com/org/repo#42';
    const first = mountTimeline({ ...baseProps, draftKey: keyA });
    act(() =>
      setControlValue(
        byTestIdIn<HTMLTextAreaElement>(
          first.container,
          'pr-discussion-composer-input',
        ),
        'workspace A draft',
      ),
    );
    first.unmount();

    const other = mountTimeline({ ...baseProps, draftKey: keyB });
    expect(
      byTestIdIn<HTMLTextAreaElement>(
        other.container,
        'pr-discussion-composer-input',
      ).value,
    ).toBe('');
    other.unmount();

    const again = mountTimeline({ ...baseProps, draftKey: keyA });
    expect(
      byTestIdIn<HTMLTextAreaElement>(
        again.container,
        'pr-discussion-composer-input',
      ).value,
    ).toBe('workspace A draft');
  });
});
