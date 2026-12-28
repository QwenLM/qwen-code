// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonAutofixPrWatch } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from './AutofixPrContext';
import { AutofixPrActionButton } from './AutofixPrActionButton';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

const makeWatch = (
  over: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch => ({
  pr: 42,
  repo: 'acme/widgets',
  host: 'github.com',
  url: 'https://github.com/acme/widgets/pull/42',
  headRefName: 'fix/ci',
  headSha: 'a'.repeat(40),
  pushes: 1,
  maxPushes: 10,
  session: 'session-watch',
  preparedAt: null,
  lastCheck: null,
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  ...over,
});

function makeContext(
  watches: DaemonAutofixPrWatch[] = [],
  overrides: Partial<AutofixPrContextValue> = {},
): AutofixPrContextValue {
  const lists = new Map([['', { available: true, watches }]]);
  return {
    watchIndex: indexAutofixPrWatches(lists, new Map([['', '/repo']])),
    lists,
    error: null,
    loaded: true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: vi.fn(() => true),
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    startInSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function renderButton(
  ctx: AutofixPrContextValue | null,
  props: Partial<Parameters<typeof AutofixPrActionButton>[0]> = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <AutofixPrContext.Provider value={ctx}>
          <AutofixPrActionButton
            prNumber={42}
            prUrl="https://github.com/acme/widgets/pull/42"
            prState="open"
            workspaceCwd="/repo"
            {...props}
          />
        </AutofixPrContext.Provider>
      </I18nProvider>,
    );
  });
  return container.querySelector<HTMLButtonElement>(
    '[data-testid="autofix-pr-action"]',
  );
}

async function openOwner() {
  const panel = document.querySelector('[data-testid="watch-details"]')!;
  expect(panel.textContent).toContain('Every 2 min');
  expect(panel.textContent).not.toContain('Stop watch');
  await act(async () =>
    Array.from(panel.querySelectorAll('button'))
      .find((b) => b.textContent === 'Open session')!
      .click(),
  );
}

describe('AutofixPrActionButton', () => {
  it('opens decisions and dispatches stop only to the matching session', async () => {
    const ctx = makeContext([
      makeWatch({ needsHuman: [{ text: 'Choose', at: 'today', sha: 'a' }] }),
    ]);
    const btn = renderButton(ctx, {
      targetSession: { sessionId: 'session-watch' },
    });
    await act(async () => btn!.click());
    const panel = document.querySelector('[data-testid="watch-details"]')!;
    expect(panel.querySelector('details')?.open).toBe(true);
    expect(panel.textContent).toContain('This session');
    await act(async () =>
      Array.from(panel.querySelectorAll('button'))
        .find((b) => b.textContent === 'Stop watch')!
        .click(),
    );
    expect(ctx.startInSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-watch',
        workspaceCwd: '/repo',
        prompt: '/autofix-pr stop 42',
      }),
    );
    expect(ctx.openWatch).not.toHaveBeenCalled();
  });
  it('resumes a stranded fix only with clean ownership data', async () => {
    const watch = makeWatch({
      fix: { attempt: null, startedAt: null, fresh: false },
    });
    const targetSession = { sessionId: watch.session };
    const stale = makeContext([watch], {
      error: 'offline',
      isWatchStateReady: () => true,
    });
    const blocked = renderButton(stale, { targetSession });
    await act(async () => blocked!.click());
    expect(
      document.querySelector('[data-testid="watch-details"]')?.textContent,
    ).toContain('offline');
    expect(
      document.querySelector('[data-testid="watch-details"]')?.textContent,
    ).not.toMatch(/Stop watch|Resume watch/);
    act(() => root?.unmount());
    const ctx = makeContext([watch]);
    const active = renderButton(ctx, { targetSession });
    await act(async () => active!.click());
    await act(async () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-testid="watch-details"] button',
        ),
      )
        .find((b) => b.textContent === 'Resume watch')!
        .click(),
    );
    expect(ctx.startInSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: watch.session,
        workspaceCwd: '/repo',
        prompt: '/autofix-pr resume 42',
      }),
    );
  });

  it('renders nothing without context, on closed/merged PRs, or in an unavailable workspace', () => {
    expect(renderButton(null)).toBeNull();
    act(() => root?.unmount());
    expect(renderButton(makeContext(), { prState: 'merged' })).toBeNull();
    act(() => root?.unmount());
    expect(renderButton(makeContext(), { prState: 'closed' })).toBeNull();
    act(() => root?.unmount());
    expect(
      renderButton(makeContext([], { canStartInWorkspace: () => false })),
    ).toBeNull();
  });

  it('starts /autofix-pr in a new session for an unwatched open PR', async () => {
    const ctx = makeContext();
    const onTriggered = vi.fn();
    const btn = renderButton(ctx, { onTriggered });
    expect(btn?.textContent).toBe('Watch and fix');
    expect(btn?.title).toBe(
      'Watch PR #42 in a new session to automatically fix CI failures, address review feedback, and resolve merge conflicts',
    );
    expect(btn?.dataset.autofixPrState).toBe('start');

    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(onTriggered).toHaveBeenCalledOnce();
    expect(ctx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/acme/widgets/pull/42',
      workspaceCwd: '/repo',
      sessionTitle: 'Watch PR #42',
      surfaceFailure: true,
    });
  });

  it('shows active watch states and jumps to the watch when clicked', async () => {
    const fixing = makeWatch({
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
    });
    const ctx = makeContext([fixing]);
    const btn = renderButton(ctx);
    expect(btn?.textContent).toBe('Fixing');
    expect(btn?.dataset.autofixPrState).toBe('fixing');

    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(ctx.openWatch).not.toHaveBeenCalled();
    await openOwner();
    expect(ctx.openWatch).toHaveBeenCalledWith(
      expect.objectContaining({ watch: fixing, phase: 'fixing' }),
    );
    expect(ctx.startInNewSession).not.toHaveBeenCalled();
  });

  it('prioritizes needsHuman count over watching/fixing', () => {
    const ctx = makeContext([
      makeWatch({
        needsHuman: [
          { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Decision' },
          { sha: 'a'.repeat(40), at: '2026-11-28T00:01:00Z', text: 'Other' },
        ],
      }),
    ]);
    const btn = renderButton(ctx);
    expect(btn?.textContent).toBe('Needs you (2)');
    expect(btn?.dataset.autofixPrState).toBe('needsHuman');
  });

  it('offers Resume for an idle watch and sends /autofix-pr resume', async () => {
    const ctx = makeContext([makeWatch({ checkedRecently: false })]);
    const btn = renderButton(ctx);
    expect(btn?.textContent).toBe('Resume');
    expect(btn?.dataset.autofixPrState).toBe('idle');

    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(ctx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr resume 42',
      workspaceCwd: '/repo',
      sessionTitle: 'Watch PR #42',
      surfaceFailure: true,
    });
  });

  it('surfaces attention health states without spawning a new session', async () => {
    for (const [health, label, state] of [
      ['stalled', 'Interrupted', 'stalled'],
      ['degraded', 'Degraded', 'degraded'],
      ['paused', 'Paused', 'paused'],
      ['needs_human', 'Needs your decision', 'needsHuman'],
    ] as const) {
      const ctx = makeContext([
        makeWatch({
          health,
          nativeWorkspaceId: 'ws-linked',
          checkedRecently: false,
        }),
      ]);
      const btn = renderButton(ctx);
      expect(btn).not.toBeNull();
      expect(btn!.textContent).toContain(label);
      expect(btn!.dataset.autofixPrState).toBe(state);
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(ctx.startInNewSession).not.toHaveBeenCalled();
      act(() => root?.unmount());
    }
  });

  it('withholds health-completed restart and fleet-paused legacy resume', () => {
    const completed = makeContext([
      makeWatch({ health: 'completed', stopped: null, ended: null }),
    ]);
    expect(renderButton(completed)).toBeNull();
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    const paused = makeContext([makeWatch({ checkedRecently: false })], {
      fleet: {
        preferences: { mode: 'auto', auditOnStart: false },
        snapshot: { paused: true, items: [] },
        pendingPrKeys: new Set(),
        admittedPrKeys: new Set(),
        queuedPrKeys: new Set(),
      } as never,
    });
    expect(renderButton(paused)).toBeNull();
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    const pausedStart = makeContext([], {
      fleet: {
        preferences: { mode: 'auto', auditOnStart: false },
        snapshot: { paused: true, items: [] },
        pendingPrKeys: new Set(),
        admittedPrKeys: new Set(),
        queuedPrKeys: new Set(),
      } as never,
    });
    expect(renderButton(pausedStart)).toBeNull();
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    const ended = makeContext([
      makeWatch({
        health: 'completed',
        ended: { at: '2026-11-28T00:00:00Z', reason: 'stopped' },
      }),
    ]);
    expect(renderButton(ended)?.textContent).toBe('Watch and fix');
  });

  it('offers Autofix restart for an ended watch on an open PR, preserving --in-place --watch when inPlace is true', async () => {
    const ctx = makeContext([
      makeWatch({ ended: { at: '2026-11-28T00:00:00Z', reason: 'stopped' } }),
    ]);
    const btn = renderButton(ctx);
    expect(btn?.textContent).toBe('Watch and fix');
    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(ctx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/acme/widgets/pull/42',
      workspaceCwd: '/repo',
      sessionTitle: 'Watch PR #42',
      surfaceFailure: true,
    });

    act(() => root?.unmount());
    const inPlaceCtx = makeContext([
      makeWatch({
        watch: null,
        inPlace: true,
        checkedRecently: false,
      }),
    ]);
    const inPlaceBtn = renderButton(inPlaceCtx);
    expect(inPlaceBtn?.textContent).toBe('Watch and fix');
    await act(async () => {
      inPlaceBtn!.click();
      await Promise.resolve();
    });
    expect(inPlaceCtx.startInNewSession).toHaveBeenCalledWith({
      prompt:
        '/autofix-pr https://github.com/acme/widgets/pull/42 --in-place --watch',
      workspaceCwd: '/repo',
      sessionTitle: 'Watch PR #42',
      surfaceFailure: true,
    });
  });

  it('prefers the watch clone workspaceCwd over the surface workspaceCwd when resuming across workspaces', async () => {
    const lists = new Map([
      ['', { available: true, watches: [] }],
      [
        'second',
        {
          available: true,
          watches: [makeWatch({ checkedRecently: false })],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([
          ['', '/w/a'],
          ['second', '/w/b'],
        ]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: vi.fn((cwd) => cwd === '/w/b'),
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    const btn = renderButton(ctx, { workspaceCwd: '/w/a' });
    expect(btn?.textContent).toBe('Resume');
    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(ctx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr resume 42',
      workspaceCwd: '/w/b',
      sessionTitle: 'Watch PR #42',
      surfaceFailure: true,
    });
  });

  it('withholds retained resume and restart actions while watch state is not ready', () => {
    const idle = makeWatch({ checkedRecently: false });
    expect(
      renderButton(makeContext([idle], { isWatchStateReady: () => false })),
    ).toBeNull();
    act(() => root?.unmount());
    expect(
      renderButton(
        makeContext(
          [
            makeWatch({
              checkedRecently: false,
              watch: null,
              ended: { at: '2026-12-06T00:00:00Z', reason: 'branch held' },
            }),
          ],
          { isWatchStateReady: () => false },
        ),
      ),
    ).toBeNull();
    act(() => root?.unmount());
    expect(
      renderButton(makeContext([idle], { isWatchStateReady: () => false }), {
        targetSession: { sessionId: idle.session },
      }),
    ).toBeNull();
    act(() => root?.unmount());
    expect(
      renderButton(
        makeContext([makeWatch()], { isWatchStateReady: () => false }),
      )?.textContent,
    ).toBe('Watching');
  });

  it('suppresses start buttons when watch state is merged/closed, still loading, errored, or URL is malformed, and canonicalizes sub-page URLs', async () => {
    // Terminal watch state suppresses button even when session PR state is stale 'open'.
    expect(
      renderButton(
        makeContext([makeWatch({ stopped: 'merged', checkedRecently: false })]),
        { prState: 'open' },
      ),
    ).toBeNull();
    act(() => root?.unmount());
    // Cold-start !loaded suppresses unwatched Autofix start button.
    expect(renderButton(makeContext([], { loaded: false }))).toBeNull();
    act(() => root?.unmount());
    // Failed watch listing suppresses unwatched Autofix start button.
    expect(
      renderButton(makeContext([], { error: 'daemon offline' })),
    ).toBeNull();
    act(() => root?.unmount());
    // Hostile or malformed PR URL never renders an actionable trigger.
    expect(
      renderButton(makeContext(), {
        prUrl: 'https://github.com/o%20--yes/r/pull/42',
      }),
    ).toBeNull();
    act(() => root?.unmount());
    // Sub-page PR URL is canonicalized before emitting /autofix-pr command.
    const subCtx = makeContext();
    const subBtn = renderButton(subCtx, {
      prUrl: 'https://github.com/acme/widgets/pull/42/files?w=1',
    });
    expect(subBtn?.textContent).toBe('Watch and fix');
    await act(async () => {
      subBtn!.click();
      await Promise.resolve();
    });
    expect(subCtx.startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/acme/widgets/pull/42',
      workspaceCwd: '/repo',
      sessionTitle: 'Watch PR #42',
      surfaceFailure: true,
    });
  });

  it('surfaces cross-clone needsHuman count over a fixing clone and suppresses actions when any clone sees merged', async () => {
    const fixingClone = makeWatch({
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
      needsHuman: [],
    });
    const waitingClone = makeWatch({
      checkedRecently: false,
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Decision A' },
        { sha: 'a'.repeat(40), at: '2026-11-28T00:01:00Z', text: 'Decision B' },
      ],
    });
    const lists = new Map([
      ['a', { available: true, root: '/clones/a', watches: [fixingClone] }],
      ['b', { available: true, root: '/clones/b', watches: [waitingClone] }],
    ]);
    const crossCloneCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    const btn = renderButton(crossCloneCtx);
    expect(btn?.textContent).toBe('Needs you (2)');
    expect(btn?.dataset.autofixPrState).toBe('needsHuman');

    await act(async () => btn!.click());
    const panel = document.querySelector('[data-testid="watch-details"]')!;
    expect(panel.textContent).toContain('/clones/b');
    expect(panel.textContent).toContain('Decision A');
    expect(panel.textContent).toContain('Decision B');
    expect(panel.querySelector('section button')).toBeNull();
    act(() => root?.unmount());
    const mergedLists = new Map([
      [
        'a',
        {
          available: true,
          root: '/clones/a',
          watches: [makeWatch({ stopped: 'merged', checkedRecently: false })],
        },
      ],
      ['b', { available: true, root: '/clones/b', watches: [makeWatch()] }],
    ]);
    expect(
      renderButton({
        ...crossCloneCtx,
        watchIndex: indexAutofixPrWatches(mergedLists),
        lists: mergedLists,
      }),
    ).toBeNull();
  });

  describe('targetSession mode (session-owned surfaces)', () => {
    it('dispatches fresh starts into targetSession with --in-place --watch and uses the in-session tooltip hint', async () => {
      const ctx = makeContext();
      const onTriggered = vi.fn();
      const btn = renderButton(ctx, {
        targetSession: { sessionId: 'sess-current' },
        onTriggered,
      });
      expect(btn?.textContent).toBe('Watch and fix');
      expect(btn?.title).toBe(
        'Watch PR #42 in this session to automatically fix CI failures, address review feedback, and resolve merge conflicts',
      );

      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(onTriggered).toHaveBeenCalledOnce();
      expect(ctx.startInSession).toHaveBeenCalledWith({
        prompt:
          '/autofix-pr https://github.com/acme/widgets/pull/42 --in-place --watch',
        sessionId: 'sess-current',
        workspaceCwd: '/repo',
        surfaceFailure: true,
        failureFallback: 'Could not start /autofix-pr',
      });
      expect(ctx.startInNewSession).not.toHaveBeenCalled();
    });

    it('resumes an idle watch inside targetSession with resume failure fallback, and hides it for non-owners', async () => {
      const idleWatch = makeWatch({
        session: 'sess-owner',
        checkedRecently: false,
      });
      const ctx = makeContext([idleWatch]);
      const btn = renderButton(ctx, {
        targetSession: { sessionId: 'sess-owner' },
      });
      expect(btn?.textContent).toBe('Resume');

      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(ctx.startInSession).toHaveBeenCalledWith({
        prompt: '/autofix-pr resume 42',
        sessionId: 'sess-owner',
        workspaceCwd: '/repo',
        failureFallback: 'Could not resume the watch',
        surfaceFailure: true,
      });
      expect(ctx.startInNewSession).not.toHaveBeenCalled();

      act(() => root?.unmount());
      expect(
        renderButton(ctx, { targetSession: { sessionId: 'sess-sibling' } }),
      ).toBeNull();
    });

    it('preserves worktree mode and recorded options when restarting an ended watch owned by targetSession', async () => {
      const endedWorktree = makeWatch({
        session: 'sess-owner',
        inPlace: false,
        checkedRecently: false,
        watch: null,
        ended: { at: '2026-12-06T00:00:00Z', reason: 'branch held' },
        lastWatch: {
          every: 10,
          reply: false,
          resolve: false,
          instructions: 'keep api',
        },
      });
      const ctx = makeContext([endedWorktree]);
      const btn = renderButton(ctx, {
        targetSession: { sessionId: 'sess-owner' },
      });
      expect(btn?.textContent).toBe('Watch and fix');

      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(ctx.startInSession).toHaveBeenCalledWith({
        prompt:
          '/autofix-pr https://github.com/acme/widgets/pull/42 --every 10 --no-reply --no-resolve keep api',
        sessionId: 'sess-owner',
        workspaceCwd: '/repo',
        surfaceFailure: true,
        failureFallback: 'Could not start /autofix-pr',
      });
      expect(ctx.startInNewSession).not.toHaveBeenCalled();
    });

    it('resolves ownership from getWatchListForWorkspace regardless of clone election order and fails closed across workspaces without a resolver', async () => {
      const otherCloneWatch = makeWatch({
        session: 'sess-other',
        checkedRecently: false,
        ended: { at: '2026-11-28T00:00:00Z', reason: 'stopped' },
      });
      const ownCloneWatch = makeWatch({
        session: 'sess-own',
        inPlace: true,
        watch: null,
        checkedRecently: false,
        ended: { at: '2026-11-28T00:00:00Z', reason: 'stopped' },
      });
      const lists = new Map([
        [
          'clone-b',
          { available: true, root: '/clones/b', watches: [otherCloneWatch] },
        ],
        ['', { available: true, root: '/clones/a', watches: [ownCloneWatch] }],
      ]);
      const multiCtx: AutofixPrContextValue = {
        watchIndex: indexAutofixPrWatches(
          lists,
          new Map([
            ['clone-b', '/clones/b'],
            ['', '/clones/a'],
          ]),
        ),
        lists,
        error: null,
        loaded: true,
        reload: vi.fn().mockResolvedValue(undefined),
        getWatchListForWorkspace: (cwd) =>
          cwd === '/clones/a'
            ? lists.get('')
            : cwd === '/clones/b'
              ? lists.get('clone-b')
              : undefined,
        canStartInWorkspace: () => true,
        startInNewSession: vi.fn().mockResolvedValue(undefined),
        startInSession: vi.fn().mockResolvedValue(undefined),
        openWatch: vi.fn().mockResolvedValue(undefined),
      };

      // Even though clone-b was enumerated first and won watchIndex election,
      // sess-own in clone-a still resolves its own watch from clone-a's list.
      const ownBtn = renderButton(multiCtx, {
        workspaceCwd: '/clones/a',
        targetSession: { sessionId: 'sess-own' },
      });
      expect(ownBtn?.textContent).toBe('Watch and fix');
      await act(async () => {
        ownBtn!.click();
        await Promise.resolve();
      });
      expect(multiCtx.startInSession).toHaveBeenCalledWith({
        prompt:
          '/autofix-pr https://github.com/acme/widgets/pull/42 --in-place --watch',
        sessionId: 'sess-own',
        workspaceCwd: '/clones/a',
        surfaceFailure: true,
        failureFallback: 'Could not start /autofix-pr',
      });

      // A session moved to clone-b does not see clone-a's watch as its own.
      act(() => root?.unmount());
      expect(
        renderButton(multiCtx, {
          workspaceCwd: '/clones/b',
          targetSession: { sessionId: 'sess-own' },
        }),
      ).toBeNull();

      // Without getWatchListForWorkspace, a multi-workspace context fails closed.
      act(() => root?.unmount());
      const { getWatchListForWorkspace: _omit, ...noResolverCtx } = multiCtx;
      expect(
        renderButton(noResolverCtx, {
          workspaceCwd: '/clones/a',
          targetSession: { sessionId: 'sess-own' },
        }),
      ).toBeNull();
    });

    it('withholds actions on archived, worktree-removed, or empty-id sessions while keeping active jumps to a different live owner', async () => {
      // Archived / worktreeRemoved hide fresh starts.
      expect(
        renderButton(makeContext(), {
          targetSession: { sessionId: 'sess-1', isArchived: true },
        }),
      ).toBeNull();
      act(() => root?.unmount());
      expect(
        renderButton(makeContext(), {
          targetSession: { sessionId: 'sess-1', worktreeRemoved: true },
        }),
      ).toBeNull();
      act(() => root?.unmount());
      // Empty sessionId fails closed.
      expect(
        renderButton(makeContext(), {
          targetSession: { sessionId: '   ' },
        }),
      ).toBeNull();
      act(() => root?.unmount());

      // Active watch owned by another live session stays clickable on archived
      // and worktreeRemoved rows, but is withheld if this unavailable row itself
      // owns the watch.
      const activeWatch = makeWatch({ session: 'sess-live' });
      const activeCtx = makeContext([activeWatch]);
      const archivedForeignBtn = renderButton(activeCtx, {
        targetSession: { sessionId: 'sess-archived', isArchived: true },
      });
      expect(archivedForeignBtn?.textContent).toBe('Watching');
      await act(async () => {
        archivedForeignBtn!.click();
        await Promise.resolve();
      });
      expect(activeCtx.openWatch).not.toHaveBeenCalled();
      await openOwner();
      expect(activeCtx.openWatch).toHaveBeenCalledWith(
        expect.objectContaining({ watch: activeWatch }),
      );

      act(() => root?.unmount());
      expect(
        renderButton(activeCtx, {
          targetSession: { sessionId: 'sess-live', isArchived: true },
        }),
      ).toBeNull();
      act(() => root?.unmount());
      expect(
        renderButton(activeCtx, {
          targetSession: { sessionId: 'sess-live', worktreeRemoved: true },
        }),
      ).toBeNull();
    });

    it('keeps active watch jump for a same-ID archived session in another clone while withholding it for the actual archived owner, and withholds fresh start in a non-git workspace', async () => {
      const activeCloneA = makeWatch({ session: 'shared-id' });
      const lists = new Map([
        ['', { available: true, root: '/clones/a', watches: [activeCloneA] }],
        ['b', { available: true, root: '/clones/b', watches: [] }],
        ['nogit', { available: false, watches: [] }],
      ]);
      const ctx: AutofixPrContextValue = {
        watchIndex: indexAutofixPrWatches(
          lists,
          new Map([
            ['', '/clones/a'],
            ['b', '/clones/b'],
            ['nogit', '/tmp/plain-dir'],
          ]),
        ),
        lists,
        error: null,
        loaded: true,
        reload: vi.fn().mockResolvedValue(undefined),
        getWatchListForWorkspace: (cwd) =>
          cwd === '/clones/a'
            ? lists.get('')
            : cwd === '/clones/b'
              ? lists.get('b')
              : cwd === '/tmp/plain-dir'
                ? lists.get('nogit')
                : undefined,
        canStartInWorkspace: () => true,
        startInNewSession: vi.fn().mockResolvedValue(undefined),
        startInSession: vi.fn().mockResolvedValue(undefined),
        openWatch: vi.fn().mockResolvedValue(undefined),
      };

      // Clone B archived session with same id 'shared-id' can still jump to A.
      const jumpBtn = renderButton(ctx, {
        workspaceCwd: '/clones/b',
        targetSession: { sessionId: 'shared-id', isArchived: true },
      });
      expect(jumpBtn?.textContent).toBe('Watching');
      await act(async () => {
        jumpBtn!.click();
        await Promise.resolve();
      });
      expect(ctx.openWatch).not.toHaveBeenCalled();
      await openOwner();
      expect(ctx.openWatch).toHaveBeenCalledWith(
        expect.objectContaining({ watch: activeCloneA }),
      );

      // Clone A's actual archived owner hides the jump.
      act(() => root?.unmount());
      expect(
        renderButton(ctx, {
          workspaceCwd: '/clones/a',
          targetSession: { sessionId: 'shared-id', isArchived: true },
        }),
      ).toBeNull();

      // Non-git workspace keeps jump to clone A's active watch...
      act(() => root?.unmount());
      const nonGitJump = renderButton(ctx, {
        workspaceCwd: '/tmp/plain-dir',
        targetSession: { sessionId: 'sess-plain' },
      });
      expect(nonGitJump?.textContent).toBe('Watching');

      // ...but withholds fresh in-place start for an unwatched PR.
      act(() => root?.unmount());
      expect(
        renderButton(ctx, {
          prNumber: 99,
          prUrl: 'https://github.com/acme/widgets/pull/99',
          workspaceCwd: '/tmp/plain-dir',
          targetSession: { sessionId: 'sess-plain' },
        }),
      ).toBeNull();
    });
  });

  describe('fleet non-preemptive start & semantic badges', () => {
    function makeFleetContext(
      watches: DaemonAutofixPrWatch[] = [],
      fleetOverrides: Partial<NonNullable<AutofixPrContextValue['fleet']>> = {},
    ) {
      const fleet: NonNullable<AutofixPrContextValue['fleet']> = {
        preferences: { mode: 'auto', auditOnStart: false },
        setMode: vi.fn(),
        setAuditOnStart: vi.fn(),
        setStrict: vi.fn(),
        snapshot: {
          paused: false,
          running: 1,
          maxConcurrent: 4,
          queued: 0,
          items: [],
        },
        fleetApiAvailable: true,
        fleetMutationAvailable: true,
        directStartAvailable: true,
        pendingPrKeys: new Set(),
        admittedPrKeys: new Set(),
        queuedPrKeys: new Set(),
        busyAction: null,
        batchProgress: null,
        lastNotice: null,
        clearNotice: vi.fn(),
        startWatchNonPreemptive: vi.fn().mockResolvedValue({
          ok: true,
          transport: 'rest',
          queued: false,
        }),
        startBatchWatch: vi.fn().mockResolvedValue({
          total: 0,
          started: 0,
          queued: 0,
          degradedCount: 0,
          failed: [],
        }),
        pauseFleet: vi.fn().mockResolvedValue(undefined),
        resumeFleet: vi.fn().mockResolvedValue(undefined),
        reloadFleet: vi.fn().mockResolvedValue(undefined),
        ...fleetOverrides,
      };
      return {
        ctx: makeContext(watches, { fleet }),
        fleet,
      };
    }

    it('uses fleet.startWatchNonPreemptive instead of legacy startInSession without switching views', async () => {
      const { ctx, fleet } = makeFleetContext();
      const btn = renderButton(ctx, {
        targetSession: { sessionId: 'sess-bg' },
      });
      expect(btn?.textContent).toBe('Watch and fix');
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(fleet.startWatchNonPreemptive).toHaveBeenCalledWith({
        prUrl: 'https://github.com/acme/widgets/pull/42',
        prNumber: 42,
        sessionId: 'sess-bg',
        workspaceCwd: '/repo',
        fallbackPrompt:
          '/autofix-pr https://github.com/acme/widgets/pull/42 --in-place --watch',
      });
      expect(ctx.startInSession).not.toHaveBeenCalled();
      expect(ctx.startInNewSession).not.toHaveBeenCalled();
    });

    it('localizes a start rejected because the fleet paused before dispatch', async () => {
      const { ctx } = makeFleetContext([], {
        startWatchNonPreemptive: vi.fn().mockResolvedValue({
          ok: false,
          transport: 'rest',
          paused: true,
          error: 'Autofix fleet is paused.',
        }),
      });
      const btn = renderButton(
        ctx,
        { targetSession: { sessionId: 'sess-bg' } },
        'zh-CN',
      );
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(
        container.querySelector('[data-testid="autofix-pr-action-error"]')
          ?.textContent,
      ).toBe('所有 PR 监视已暂停。');
    });

    it('shows independent Starting… and Queued states plus Ready to Merge and Auto badges', () => {
      const pending = makeFleetContext([], {
        pendingPrKeys: new Set(['github.com/acme/widgets#42']),
      });
      const pendingBtn = renderButton(pending.ctx, {
        targetSession: { sessionId: 'sess-bg' },
      });
      expect(pendingBtn?.dataset.autofixPrState).toBe('starting');
      expect(pendingBtn?.disabled).toBe(true);
      expect(pendingBtn?.textContent).toBe('Starting…');

      act(() => root?.unmount());
      const queued = makeFleetContext([], {
        queuedPrKeys: new Set(['github.com/acme/widgets#42']),
        snapshot: {
          paused: false,
          running: 4,
          maxConcurrent: 4,
          queued: 2,
          items: [
            {
              prKey: 'github.com/acme/widgets#42',
              state: 'queued',
              queuePosition: 2,
              autonomous: true,
            },
          ],
        },
      });
      const queuedBtn = renderButton(queued.ctx, {
        targetSession: { sessionId: 'sess-bg' },
      });
      expect(queuedBtn?.dataset.autofixPrState).toBe('queued');
      expect(queuedBtn?.textContent).toContain('Queued #2');
      expect(
        queuedBtn?.querySelector('[data-autofix-pr-badge="auto"]')?.textContent,
      ).toBe('Auto');

      act(() => root?.unmount());
      const ready = makeFleetContext([makeWatch()]);
      renderButton(ready.ctx, {
        prActivity: {
          reviewDecision: 'APPROVED',
          checks: 'passing',
          unresolvedReviewThreads: 0,
          mergeable: 'mergeable',
        },
      });
      expect(
        container?.querySelector('[data-autofix-pr-badge="ready-to-merge"]')
          ?.textContent,
      ).toBe('Ready to Merge');
      expect(
        container?.querySelector('[data-autofix-pr-badge="auto"]')?.textContent,
      ).toBe('Auto');
    });

    it('surfaces a failed direct start outcome as an alert message', async () => {
      const { ctx } = makeFleetContext([], {
        startWatchNonPreemptive: vi.fn().mockResolvedValue({
          ok: false,
          transport: 'rest',
          error: 'boom',
        }),
      });
      const btn = renderButton(ctx, {
        targetSession: { sessionId: 'sess-bg' },
      });
      await act(async () => {
        btn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
        'boom',
      );
    });

    it('disables a batch-admitted PR button so it cannot be dispatched twice', async () => {
      const { ctx, fleet } = makeFleetContext([], {
        admittedPrKeys: new Set(['github.com/acme/widgets#42']),
      });
      const btn = renderButton(ctx, {
        targetSession: { sessionId: 'sess-bg' },
      });
      expect(btn?.disabled).toBe(true);
      expect(btn?.dataset.autofixPrState).toBe('starting');
      expect(btn?.textContent).toBe('Starting…');
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(fleet.startWatchNonPreemptive).not.toHaveBeenCalled();
    });

    it('disables the idle-watch Resume while the PR is fleet-queued', async () => {
      const idleWatch = makeWatch({
        stopped: null,
        ended: null,
        checkedRecently: false,
      });
      const { ctx } = makeFleetContext([idleWatch], {
        queuedPrKeys: new Set(['github.com/acme/widgets#42']),
        snapshot: {
          paused: false,
          running: 4,
          maxConcurrent: 4,
          queued: 1,
          items: [
            {
              prKey: 'github.com/acme/widgets#42',
              state: 'queued',
              autonomous: true,
            },
          ],
        },
      });
      const btn = renderButton(ctx, {
        targetSession: { sessionId: 'session-watch' },
      });
      expect(btn?.textContent).toBe('Resume');
      expect(btn?.disabled).toBe(true);
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(ctx.startInSession).not.toHaveBeenCalled();
      expect(ctx.startInNewSession).not.toHaveBeenCalled();
    });

    it('marks locally started only for fresh direct starts, not already-in-flight outcomes', async () => {
      const markLocallyStarted = vi.fn();
      const onStarted = vi.fn();
      const inFlight = makeFleetContext([], {
        startWatchNonPreemptive: vi.fn().mockResolvedValue({
          ok: true,
          transport: 'rest',
          queued: false,
          alreadyInFlight: true,
        }),
      });
      const inFlightBtn = renderButton(
        { ...inFlight.ctx, markLocallyStarted },
        { targetSession: { sessionId: 'sess-bg' }, onStarted },
      );
      await act(async () => {
        inFlightBtn!.click();
        await Promise.resolve();
      });
      expect(markLocallyStarted).not.toHaveBeenCalled();
      expect(onStarted).not.toHaveBeenCalled();

      act(() => root?.unmount());
      root = null;
      container?.remove();
      container = null;

      const freshMark = vi.fn();
      const freshStarted = vi.fn();
      const fresh = makeFleetContext();
      const freshBtn = renderButton(
        { ...fresh.ctx, markLocallyStarted: freshMark },
        { targetSession: { sessionId: 'sess-bg' }, onStarted: freshStarted },
      );
      await act(async () => {
        freshBtn!.click();
        await Promise.resolve();
      });
      expect(freshMark).toHaveBeenCalledWith('github.com/acme/widgets#42');
      expect(freshStarted).toHaveBeenCalledOnce();
    });
  });

  it('does not call onStarted when start dispatch fails in either start mode', async () => {
    const onStarted = vi.fn();
    const markLocallyStarted = vi.fn();
    const startInSession = vi.fn().mockRejectedValue(new Error('session busy'));
    const startInNewSession = vi
      .fn()
      .mockRejectedValue(new Error('session create failed'));

    const ctx1 = makeContext([]);
    const btn1 = renderButton(
      { ...ctx1, startInSession, markLocallyStarted },
      { targetSession: { sessionId: 'sess-1' }, onStarted },
    );
    await act(async () => {
      btn1!.click();
      await Promise.resolve();
    });
    expect(startInSession).toHaveBeenCalledWith(
      expect.objectContaining({ surfaceFailure: true }),
    );
    expect(onStarted).not.toHaveBeenCalled();
    startInSession.mockResolvedValueOnce(false);
    await act(async () => {
      btn1!.click();
      await Promise.resolve();
    });
    expect(markLocallyStarted).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();

    act(() => root?.unmount());
    root = null;

    const ctx2 = makeContext([]);
    const btn2 = renderButton({ ...ctx2, startInNewSession }, { onStarted });
    await act(async () => {
      btn2!.click();
      await Promise.resolve();
    });
    expect(startInNewSession).toHaveBeenCalledWith(
      expect.objectContaining({ surfaceFailure: true }),
    );
    expect(onStarted).not.toHaveBeenCalled();
  });
});
