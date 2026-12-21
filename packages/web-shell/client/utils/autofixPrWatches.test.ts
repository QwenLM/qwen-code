/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonAutofixPrWatch } from '../daemon/workspace/types';
import {
  buildAutofixPrRestartCommand,
  buildAutofixPrStartCommand,
  findOwnAutofixPrWatch,
  findWatchForPr,
  getWatchActiveStatus,
  indexAutofixPrWatches,
  isPrOpenForAutofix,
  isRecoverableAutofixWatchHealth,
  isValidAutofixPrWatchInterval,
  isWatchActivePhase,
  nonEmptyCwd,
  normalizePrUrlKey,
  parseAutofixPrInput,
  parseAutofixPrTick,
  resolveConfirmedNativeWatchOwnerCwd,
  resolveSessionAutofixPrAction,
  resumeCommand,
  stopCommand,
  summarizeAutofixPrWatches,
  summarizeSessionPrWatchStatus,
  watchOfTask,
  watchPhase,
} from './autofixPrWatches';

const watch = (
  over: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch => ({
  pr: 12,
  repo: 'o/r',
  host: 'github.com',
  url: 'https://github.com/o/r/pull/12',
  headRefName: 'feat',
  headSha: 'a'.repeat(40),
  pushes: 0,
  maxPushes: 10,
  session: 's',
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

describe('parseAutofixPrTick', () => {
  it('reads the prompt `schedule` writes, its options and instructions after', () => {
    expect(parseAutofixPrTick('Run /autofix-pr tick o/r#12')).toEqual({
      repo: 'o/r',
      pr: 12,
    });
    expect(
      parseAutofixPrTick(
        'Run /autofix-pr tick my-org/repo.js#7 --task feedc0ffee12 --no-reply -- keep the API',
      ),
    ).toEqual({ repo: 'my-org/repo.js', pr: 7, task: 'feedc0ffee12' });
    expect(
      parseAutofixPrTick(
        'Run /autofix-pr tick o/r#12 --task feedc0ffee12 --in-place --no-reply -- keep API',
      ),
    ).toEqual({ repo: 'o/r', pr: 12, task: 'feedc0ffee12' });
  });

  it('takes no other prompt for a watch', () => {
    for (const prompt of [
      'summarize the day',
      'Run /autofix-pr tick o/r#0',
      'Run /autofix-pr tick o/r#12x',
      'Run /autofix-pr status 12',
      'Please Run /autofix-pr tick o/r#12',
      'Run /autofix-pr tick o#12',
    ]) {
      expect(parseAutofixPrTick(prompt)).toBeNull();
    }
  });
});

describe('watchOfTask', () => {
  it("finds the task's watch, whatever the case of the repository", () => {
    const recorded = watch({ repo: 'O/R' });
    expect(
      watchOfTask('Run /autofix-pr tick o/r#12 --task feedc0ffee12', [
        watch({ pr: 13 }),
        recorded,
      ]),
    ).toEqual({ watch: recorded, stale: false });
    expect(watchOfTask('Run /autofix-pr tick o/r#14', [recorded])).toBeNull();
    expect(watchOfTask('Run /autofix-pr tick o/r#12', undefined)).toBeNull();
  });

  it('calls a task stale as its gate does: an ended watch, another task, or none where it has an id', () => {
    const staleOf = (prompt: string, over: Partial<DaemonAutofixPrWatch>) =>
      watchOfTask(prompt, [watch(over)])?.stale;
    const withId = 'Run /autofix-pr tick o/r#12 --task feedc0ffee12';
    const noId = 'Run /autofix-pr tick o/r#12';
    expect(staleOf(withId, {})).toBe(false);
    expect(staleOf('Run /autofix-pr tick o/r#12 --task 000000000000', {})).toBe(
      true,
    );
    expect(staleOf(withId, { watch: null })).toBe(true);
    expect(
      staleOf(withId, { ended: { at: '2026-10-26T10:00:00Z', reason: 'x' } }),
    ).toBe(true);
    // A task from before task ids is not the one recorded once there is one.
    expect(staleOf(noId, {})).toBe(true);
    // Nor stale where nothing says otherwise.
    expect(
      staleOf(noId, {
        watch: { every: 2, reply: true, instructions: '' },
      }),
    ).toBe(false);
    expect(staleOf(noId, { watch: null })).toBe(false);
  });
});

describe('watchPhase', () => {
  it('reads an ended PR first, then an ended watch, then the fix, then the checks', () => {
    const fix = { attempt: '0123456789ab', startedAt: null, fresh: true };
    expect(watchPhase(watch({ stopped: 'merged', fix }))).toBe('merged');
    expect(watchPhase(watch({ stopped: 'closed' }))).toBe('closed');
    expect(
      watchPhase(watch({ ended: { at: 'x', reason: 'stopped' }, fix })),
    ).toBe('ended');
    expect(watchPhase(watch({ watch: null, fix }))).toBe('unscheduled');
    expect(watchPhase(watch({ fix, checkedRecently: false }))).toBe('fixing');
    expect(watchPhase(watch({ fix: { ...fix, fresh: false } }))).toBe(
      'abandonedFix',
    );
    expect(watchPhase(watch())).toBe('watching');
    expect(watchPhase(watch({ checkedRecently: false }))).toBe('idle');
    // Under the health protocol, fixing never degrades to abandonedFix without
    // a file marker, paused never maps to abandonedFix, and watch:null stays unscheduled.
    expect(watchPhase(watch({ health: 'fixing', fix: null }))).toBe('fixing');
    expect(
      watchPhase(watch({ health: 'paused', fix: { ...fix, fresh: false } })),
    ).toBe('idle');
    expect(watchPhase(watch({ watch: null }))).toBe('unscheduled');
  });
});

it('stops and resumes a watch as a user types it', () => {
  expect(stopCommand(watch())).toBe('/autofix-pr stop 12');
  expect(resumeCommand(watch())).toBe('/autofix-pr resume 12');
});

describe('buildAutofixPrStartCommand', () => {
  it('builds watch, once, inPlaceWatch, interval, no-reply, and instructions commands', () => {
    expect(
      buildAutofixPrStartCommand({ pr: 'https://github.com/o/r/pull/12' }),
    ).toBe('/autofix-pr https://github.com/o/r/pull/12');
    expect(
      buildAutofixPrStartCommand({
        pr: 12,
        mode: 'watch',
        every: 5,
        noReply: true,
        instructions: '  keep the public API\nunchanged  ',
      }),
    ).toBe('/autofix-pr 12 --every 5 --no-reply keep the public API unchanged');
    expect(
      buildAutofixPrStartCommand({
        pr: 12,
        mode: 'watch',
        every: 3,
      }),
    ).toBe('/autofix-pr 12');
    expect(isValidAutofixPrWatchInterval(5)).toBe(true);
    expect(isValidAutofixPrWatchInterval(3)).toBe(false);
    expect(
      buildAutofixPrStartCommand({
        pr: 'https://github.com/o/r/pull/12',
        mode: 'once',
        every: 5,
        noReply: true,
      }),
    ).toBe('/autofix-pr https://github.com/o/r/pull/12 --once --no-reply');
    expect(
      buildAutofixPrStartCommand({
        pr: 'https://github.com/o/r/pull/12',
        inPlaceWatch: true,
        every: 5,
      }),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch --every 5',
    );
    expect(
      buildAutofixPrStartCommand({
        pr: 'https://github.com/o/r/pull/12',
        inPlaceWatch: true,
        every: 3,
      }),
    ).toBe('/autofix-pr https://github.com/o/r/pull/12 --in-place --watch');
    expect(buildAutofixPrRestartCommand(watch({ inPlace: true }))).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch',
    );
    expect(buildAutofixPrRestartCommand(watch({ inPlace: false }))).toBe(
      '/autofix-pr https://github.com/o/r/pull/12',
    );
    // R2-18 + F1: preserve non-default every, --no-reply, and instructions on restart
    // for both worktree and in-place watches.
    expect(
      buildAutofixPrRestartCommand(
        watch({
          inPlace: false,
          watch: {
            every: 30,
            reply: false,
            instructions: 'keep public API stable',
            task: 'feedc0ffee12',
          },
        }),
      ),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --every 30 --no-reply keep public API stable',
    );
    expect(
      buildAutofixPrRestartCommand(
        watch({
          inPlace: true,
          watch: {
            every: 30,
            reply: false,
            resolve: false,
            instructions: 'keep public API stable',
            task: 'feedc0ffee12',
          },
        }),
      ),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch --every 30 --no-reply --no-resolve keep public API stable',
    );
    // Real cleanup-ended shape: `watch: null` with saved settings in `lastWatch`.
    expect(
      buildAutofixPrRestartCommand(
        watch({
          inPlace: false,
          watch: null,
          ended: { at: '2026-12-06T00:00:00Z', reason: 'branch held' },
          lastWatch: {
            every: 10,
            reply: false,
            resolve: false,
            instructions: 'keep api',
          },
        }),
      ),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --every 10 --no-reply --no-resolve keep api',
    );
    expect(nonEmptyCwd('  ')).toBeUndefined();
    expect(nonEmptyCwd('/w/a')).toBe('/w/a');
  });
});

describe('normalizePrUrlKey and parseAutofixPrInput', () => {
  it('canonicalizes PR URLs case-insensitively and strips PR sub-page paths', () => {
    expect(normalizePrUrlKey('https://GitHub.com/Acme/Widgets/pull/12/')).toBe(
      'github.com/acme/widgets#12',
    );
    expect(
      normalizePrUrlKey('https://github.com/Acme/Widgets/pull/12/files'),
    ).toBe('github.com/acme/widgets#12');
    expect(
      normalizePrUrlKey('https://github.com/Acme/Widgets/pull/12/checks?x=1'),
    ).toBe('github.com/acme/widgets#12');
    expect(
      normalizePrUrlKey('https://github.com/Acme/Widgets/pull/12.diff'),
    ).toBe('github.com/acme/widgets#12');
    expect(
      normalizePrUrlKey('https://git.corp.example:8443/Org/Repo/pull/7'),
    ).toBe('git.corp.example:8443/org/repo#7');
    expect(normalizePrUrlKey('javascript:alert(1)')).toBeNull();
    expect(normalizePrUrlKey('https://github.com/o/r/issues/12')).toBeNull();
    expect(normalizePrUrlKey('https://github.com/o/r/pull/0')).toBeNull();
    expect(normalizePrUrlKey('https://github.com/o/r/pull/12x')).toBeNull();
  });

  it('parses bare numbers, #numbers, and http(s) PR URLs including sub-paths', () => {
    expect(parseAutofixPrInput('42')).toEqual({ kind: 'number', number: 42 });
    expect(parseAutofixPrInput('#42')).toEqual({ kind: 'number', number: 42 });
    expect(
      parseAutofixPrInput('https://github.com/Acme/Widgets/pull/42/'),
    ).toEqual({
      kind: 'url',
      url: 'https://github.com/Acme/Widgets/pull/42',
      number: 42,
    });
    expect(
      parseAutofixPrInput(
        'https://github.com/Acme/Widgets/pull/42/files#diff-123',
      ),
    ).toEqual({
      kind: 'url',
      url: 'https://github.com/Acme/Widgets/pull/42',
      number: 42,
    });
    for (const invalid of [
      '',
      '0',
      '#0',
      '-1',
      'abc',
      'ftp://x/o/r/pull/1',
      'https://github.com/o/r/pull/12x',
      'https://github.com/o%20--yes/r/pull/12',
    ]) {
      expect(parseAutofixPrInput(invalid)).toBeNull();
    }
  });
});

describe('indexAutofixPrWatches and helpers', () => {
  it('deduplicates linked checkouts of the same clone and aggregates needsHuman across independent clones', () => {
    const idleWithNeedsHuman = watch({
      session: 'sA-own-session',
      checkedRecently: false,
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Clone A' },
      ],
    });
    const fixingCloneB = watch({
      session: 'sB-index-owner',
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
      needsHuman: [],
    });
    const index = indexAutofixPrWatches(
      new Map([
        [
          '',
          {
            available: true,
            root: '/clones/a',
            watches: [idleWithNeedsHuman],
          },
        ],
        [
          'linked-a',
          {
            available: true,
            root: '/clones/a',
            watches: [idleWithNeedsHuman],
          },
        ],
        [
          'clone-b',
          {
            available: true,
            root: '/clones/b',
            watches: [fixingCloneB],
          },
        ],
      ]),
      new Map([
        ['', '/w/main'],
        ['linked-a', '/w/linked-a'],
        ['clone-b', '/w/second'],
      ]),
    );
    const found = findWatchForPr(index, 'https://GITHUB.com/O/R/pull/12/');
    expect(found?.phase).toBe('fixing');
    expect(found?.workspaceCwd).toBe('/w/second');
    // Same-clone linked checkout counted once; independent clone A's needsHuman preserved!
    expect(found?.needsHumanCount).toBe(1);
    expect(summarizeAutofixPrWatches(index)).toEqual({
      activeCount: 1,
      needsHumanCount: 1,
    });
    expect(
      findWatchForPr(index, 'https://github.com/other/repo/pull/12'),
    ).toBeUndefined();
  });

  it('resolves ownership from the session workspace list even when the index elected another clone', () => {
    const ownWatch = watch({
      session: 'sA-own-session',
      ended: { at: '2026-01-01T00:00:00.000Z', reason: 'stopped' },
    });
    const elected = watch({
      session: 'sB-index-owner',
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
    });
    const cloneAList = {
      available: true,
      root: '/clones/a',
      watches: [ownWatch],
    };
    const cloneBList = {
      available: true,
      root: '/clones/b',
      watches: [elected],
    };
    const lists = new Map([
      ['clone-a', cloneAList],
      ['clone-b', cloneBList],
    ]);
    const url = 'https://github.com/o/r/pull/12';

    // The elected clone's owner is somebody else, which is precisely why a gate
    // reading that watch cannot decide what this session may restart.
    expect(
      findWatchForPr(indexAutofixPrWatches(lists), url)?.watch.session,
    ).toBe('sB-index-owner');
    const own = findOwnAutofixPrWatch(cloneAList, url, 'sA-own-session');
    expect(own?.watch.session).toBe('sA-own-session');
    expect(own?.phase).toBe('ended');

    // A session moved into another workspace sees only that workspace's list,
    // so a watch prepared in clone A is not offered when sitting in clone B.
    expect(
      findOwnAutofixPrWatch(cloneBList, url, 'sA-own-session'),
    ).toBeUndefined();
    expect(
      findOwnAutofixPrWatch(cloneAList, url, 'somebody-else'),
    ).toBeUndefined();
    expect(
      findOwnAutofixPrWatch(undefined, url, 'sA-own-session'),
    ).toBeUndefined();
    // An empty session id must never match a malformed watch with session: ''.
    const emptyOwner = {
      available: true,
      root: '/broken',
      watches: [watch({ session: '' })],
    };
    expect(findOwnAutofixPrWatch(emptyOwner, url, '')).toBeUndefined();
  });

  it('ranks PR terminal states (merged/closed) above per-clone live watches across clones', () => {
    const mergedCloneA = watch({
      stopped: 'merged',
      checkedRecently: false,
      needsHuman: [],
    });
    const laggingWatchingCloneB = watch({
      checkedRecently: true,
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Stale' },
      ],
    });
    const index = indexAutofixPrWatches(
      new Map([
        ['a', { available: true, root: '/clones/a', watches: [mergedCloneA] }],
        [
          'b',
          {
            available: true,
            root: '/clones/b',
            watches: [laggingWatchingCloneB],
          },
        ],
      ]),
    );
    const entry = findWatchForPr(index, 'https://github.com/o/r/pull/12');
    expect(entry?.phase).toBe('merged');
    expect(entry?.activeCloneCount).toBe(0);
    expect(entry?.needsHumanCount).toBe(0);
    expect(summarizeAutofixPrWatches(index)).toEqual({
      activeCount: 0,
      needsHumanCount: 0,
    });
  });

  it('distinguishes active watch phases and open PR states', () => {
    expect(isWatchActivePhase('watching')).toBe(true);
    expect(isWatchActivePhase('fixing')).toBe(true);
    expect(isWatchActivePhase('abandonedFix')).toBe(true);
    expect(isWatchActivePhase('idle')).toBe(false);
    expect(isWatchActivePhase('ended')).toBe(false);
    expect(isWatchActivePhase('merged')).toBe(false);

    expect(isPrOpenForAutofix('open')).toBe(true);
    expect(isPrOpenForAutofix('draft')).toBe(true);
    expect(isPrOpenForAutofix(undefined)).toBe(true);
    expect(isPrOpenForAutofix('merged')).toBe(false);
    expect(isPrOpenForAutofix('closed')).toBe(false);
  });

  it('summarizes active watches, needsHuman counts, and per-session PR watch status', () => {
    const watching = watch({ pr: 10, url: 'https://github.com/o/r/pull/10' });
    const fixing = watch({
      pr: 11,
      url: 'https://github.com/o/r/pull/11',
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
    });
    const waitingIdle = watch({
      pr: 12,
      url: 'https://github.com/o/r/pull/12',
      checkedRecently: false,
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Decide A' },
        { sha: 'a'.repeat(40), at: '2026-11-28T00:01:00Z', text: 'Decide B' },
      ],
    });
    const endedWithOldNeedsHuman = watch({
      pr: 13,
      url: 'https://github.com/o/r/pull/13',
      ended: { at: '2026-11-28T00:00:00Z', reason: 'stopped' },
      needsHuman: [
        { sha: 'a'.repeat(40), at: '2026-11-28T00:00:00Z', text: 'Old' },
      ],
    });
    const index = indexAutofixPrWatches(
      new Map([
        [
          '',
          {
            available: true,
            watches: [watching, fixing, waitingIdle, endedWithOldNeedsHuman],
          },
        ],
      ]),
    );

    expect(summarizeAutofixPrWatches(index)).toEqual({
      activeCount: 2,
      needsHumanCount: 2,
    });
    expect(getWatchActiveStatus(endedWithOldNeedsHuman)).toBeNull();
    expect(
      summarizeSessionPrWatchStatus(index, [
        { url: 'https://github.com/o/r/pull/10', state: 'open' },
        { url: 'https://github.com/o/r/pull/11', state: 'open' },
      ]),
    ).toEqual({ status: 'fixing', needsHumanCount: 0 });
    // Merged PRs do not contribute a watch badge.
    expect(
      summarizeSessionPrWatchStatus(index, [
        { url: 'https://github.com/o/r/pull/12', state: 'merged' },
      ]),
    ).toBeNull();
    expect(
      summarizeSessionPrWatchStatus(index, [
        { url: 'https://github.com/o/r/pull/10', state: 'open' },
        { url: 'https://github.com/o/r/pull/12', state: 'open' },
        // Duplicate PR binding with trailing slash / case difference must not double-count needsHuman.
        { url: 'https://GITHUB.com/O/R/pull/12/', state: 'open' },
      ]),
    ).toEqual({ status: 'needsHuman', needsHumanCount: 2 });
  });

  it('pins every adjacent SESSION_PRIORITY edge, clone order determinism, and terminal wins', () => {
    const mk = (n: number, over: Partial<DaemonAutofixPrWatch> = {}) =>
      watch({ pr: n, url: `https://github.com/o/r/pull/${n}`, ...over });
    const pending = mk(10, { checkedRecently: false, lastCheck: null });
    const watching = mk(11);
    const fixing = mk(12, {
      fix: { fresh: true, attempt: '0123456789ab', startedAt: null },
    });
    const overdue = mk(13, {
      checkedRecently: false,
      lastCheck: '2026-01-01T00:00:00Z',
    });
    const retrying = mk(14, {
      fix: { fresh: false, attempt: null, startedAt: null },
    });
    const needsHuman = mk(15, {
      needsHuman: [{ sha: 'a', at: 'now', text: 'inspect' }],
    });
    const pairStatus = (a: DaemonAutofixPrWatch, b: DaemonAutofixPrWatch) =>
      summarizeSessionPrWatchStatus(
        indexAutofixPrWatches(
          new Map([['m', { available: true, root: '/a', watches: [a, b] }]]),
        ),
        [a, b],
      )?.status;
    // Pin every adjacent edge: needsHuman > retrying > overdue > fixing > watching > pending.
    expect(pairStatus(retrying, needsHuman)).toBe('needsHuman');
    expect(pairStatus(overdue, retrying)).toBe('retrying');
    expect(pairStatus(fixing, overdue)).toBe('overdue');
    expect(pairStatus(watching, fixing)).toBe('fixing');
    expect(pairStatus(pending, watching)).toBe('watching');

    const twoClones = (a: DaemonAutofixPrWatch, b: DaemonAutofixPrWatch) =>
      [
        [a, b],
        [b, a],
      ].map(([x, y]) =>
        indexAutofixPrWatches(
          new Map([
            ['w1', { available: true, root: '/c1', watches: [x!] }],
            ['w2', { available: true, root: '/c2', watches: [y!] }],
          ]),
        ),
      );
    // Two idle clones of one PR yield overdue in either lists order.
    const idleOverdue = mk(20, {
      checkedRecently: false,
      lastCheck: '2026-01-01T00:00:00Z',
    });
    const idlePending = mk(20, { checkedRecently: false, lastCheck: null });
    for (const idx of twoClones(idleOverdue, idlePending)) {
      expect(summarizeSessionPrWatchStatus(idx, [idlePending])).toEqual({
        status: 'overdue',
        needsHumanCount: 0,
      });
    }
    // Non-idle clones (ended / one-off) must not poison an idle pending watch.
    const freshPending = mk(21, { checkedRecently: false, lastCheck: null });
    const endedOld = mk(21, {
      ended: { at: '2026-01-01T00:00:00Z', reason: 'stopped' },
      lastCheck: '2026-01-01T00:00:00Z',
    });
    const onceOld = mk(21, {
      watch: null,
      checkedRecently: false,
      lastCheck: '2026-01-01T00:00:00Z',
    });
    for (const nonIdle of [endedOld, onceOld]) {
      for (const idx of twoClones(nonIdle, freshPending)) {
        expect(summarizeSessionPrWatchStatus(idx, [freshPending])).toEqual({
          status: 'pending',
          needsHumanCount: 0,
        });
      }
    }
    // Terminal clone suppresses overdue and clears idleCheckedOnce in either order.
    const closedClone = { ...idleOverdue, stopped: 'closed' as const };
    for (const idx of twoClones(closedClone, idleOverdue)) {
      expect(findWatchForPr(idx, idleOverdue.url)?.idleCheckedOnce).toBe(false);
      expect(summarizeSessionPrWatchStatus(idx, [idleOverdue])).toBeNull();
    }
    // Linked checkouts share root (deduplicated); distinct clones sum needsHumanCount.
    const lists = new Map([
      ['c1', { available: true, root: '/c', watches: [needsHuman] }],
      ['c2', { available: true, root: '/c', watches: [needsHuman] }],
      ['d1', { available: true, root: '/d', watches: [needsHuman] }],
    ]);
    expect(
      summarizeSessionPrWatchStatus(indexAutofixPrWatches(lists), [needsHuman]),
    ).toEqual({ status: 'needsHuman', needsHumanCount: 2 });
  });

  it('resolves session-owned autofix actions consistently across fresh start, resume, restart, ownership, and unavailable rows', () => {
    const url = 'https://github.com/o/r/pull/12';
    const emptyList = { available: true, watches: [] };
    const emptyIndex = indexAutofixPrWatches(new Map([['', emptyList]]));

    // Fresh start on an open PR sends --in-place --watch.
    expect(
      resolveSessionAutofixPrAction({
        prUrl: `${url}/files?w=1`,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: emptyIndex,
        sessionWatchList: emptyList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toEqual({
      kind: 'start',
      prompt: `/autofix-pr ${url} --in-place --watch`,
    });

    // Empty / whitespace sessionId fails closed instead of letting dispatch
    // fall back to whichever chat is active.
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: '   ',
        watchIndex: emptyIndex,
        sessionWatchList: emptyList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();

    // Unready watch state or unavailable workspace withholds fresh start.
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: emptyIndex,
        sessionWatchList: emptyList,
        watchStateReady: false,
        canStartInWorkspace: true,
      }),
    ).toBeNull();
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: emptyIndex,
        sessionWatchList: emptyList,
        watchStateReady: true,
        canStartInWorkspace: false,
      }),
    ).toBeNull();

    // Unavailable session (archived or worktreeRemoved) withholds start/resume,
    // keeps active status jump for a different live owner, and hides active
    // status jump when this unavailable session itself owns the watch.
    const activeOther = watch({ session: 'sess-live-owner' });
    const activeOtherList = { available: true, watches: [activeOther] };
    const activeOtherIndex = indexAutofixPrWatches(
      new Map([['', activeOtherList]]),
    );
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-unavailable',
        sessionUnavailable: true,
        watchIndex: activeOtherIndex,
        sessionWatchList: activeOtherList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toMatchObject({ kind: 'open', entry: { watch: activeOther } });
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-live-owner',
        sessionUnavailable: true,
        watchIndex: activeOtherIndex,
        sessionWatchList: activeOtherList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-unavailable',
        sessionUnavailable: true,
        watchIndex: emptyIndex,
        sessionWatchList: emptyList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();

    // Idle watch: owner gets resume; sibling / moved session gets null.
    const idleOwn = watch({ session: 'sess-own', checkedRecently: false });
    const idleList = { available: true, watches: [idleOwn] };
    const idleIndex = indexAutofixPrWatches(new Map([['', idleList]]));
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: idleIndex,
        sessionWatchList: idleList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toEqual({
      kind: 'resume',
      watch: idleOwn,
      prompt: '/autofix-pr resume 12',
    });
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: idleIndex,
        sessionWatchList: idleList,
        watchStateReady: false,
        canStartInWorkspace: true,
      }),
    ).toBeNull();
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-sibling',
        watchIndex: idleIndex,
        sessionWatchList: idleList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();
    // Moved session: index holds the watch in clone A, but this session's new
    // workspace list does not have it -> withheld.
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: idleIndex,
        sessionWatchList: emptyList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();

    // Real cleanup-ended watch has `watch: null` and keeps restart settings in
    // `lastWatch`: preserve every, --no-reply, --no-resolve, and instructions.
    const endedWorktree = watch({
      session: 'sess-own',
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
    const endedWorktreeList = { available: true, watches: [endedWorktree] };
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: indexAutofixPrWatches(new Map([['', endedWorktreeList]])),
        sessionWatchList: endedWorktreeList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toEqual({
      kind: 'start',
      prompt: `/autofix-pr ${url} --every 10 --no-reply --no-resolve keep api`,
    });
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: indexAutofixPrWatches(new Map([['', endedWorktreeList]])),
        sessionWatchList: endedWorktreeList,
        watchStateReady: false,
        canStartInWorkspace: true,
      }),
    ).toBeNull();

    const endedInPlace = watch({
      session: 'sess-own',
      inPlace: true,
      checkedRecently: false,
      watch: null,
      ended: { at: '2026-11-28T00:00:00Z', reason: 'stopped' },
    });
    const endedInPlaceList = { available: true, watches: [endedInPlace] };
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        watchIndex: indexAutofixPrWatches(new Map([['', endedInPlaceList]])),
        sessionWatchList: endedInPlaceList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toEqual({
      kind: 'start',
      prompt: `/autofix-pr ${url} --in-place --watch`,
    });

    // P2: composite session identity (sessionId + clone root / workspace cwd).
    // Clone A holds an active watch owned by session 'S'; an archived session
    // with the same id 'S' in independent clone B (empty watch list) still gets
    // the read-only jump to A, while A's actual archived owner (and a linked
    // worktree sharing clone A's root) hides it.
    const activeCloneA = watch({ session: 'S' });
    const cloneAList = {
      available: true,
      root: '/clones/a',
      watches: [activeCloneA],
    };
    const cloneBList = {
      available: true,
      root: '/clones/b',
      watches: [],
    };
    const crossCloneIndex = indexAutofixPrWatches(
      new Map([
        ['', cloneAList],
        ['b', cloneBList],
      ]),
      new Map([
        ['', '/clones/a'],
        ['b', '/clones/b'],
      ]),
    );
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'S',
        sessionWorkspaceCwd: '/clones/b',
        sessionUnavailable: true,
        watchIndex: crossCloneIndex,
        sessionWatchList: cloneBList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toMatchObject({ kind: 'open', entry: { watch: activeCloneA } });
    // Actual archived owner in clone A is withheld.
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'S',
        sessionWorkspaceCwd: '/clones/a',
        sessionUnavailable: true,
        watchIndex: crossCloneIndex,
        sessionWatchList: cloneAList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();
    // Archived owner in a linked worktree sharing clone A's root is also withheld.
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'S',
        sessionWorkspaceCwd: '/clones/a-wt2',
        sessionUnavailable: true,
        watchIndex: crossCloneIndex,
        sessionWatchList: cloneAList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();

    // P3: non-git workspace (`available: false`) withholds fresh in-place start
    // but preserves jumping to an active watch running in another workspace.
    const nonGitList = { available: false, watches: [] };
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-no-git',
        sessionWorkspaceCwd: '/tmp/not-a-git-repo',
        watchIndex: indexAutofixPrWatches(new Map([['', nonGitList]])),
        sessionWatchList: nonGitList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-no-git',
        sessionWorkspaceCwd: '/tmp/not-a-git-repo',
        watchIndex: crossCloneIndex,
        sessionWatchList: nonGitList,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toMatchObject({ kind: 'open', entry: { watch: activeCloneA } });
  });

  it('pins the cwd-equality fallback of unavailable-row owner matching when the two sides do not both carry a clone root', () => {
    const url = 'https://github.com/o/r/pull/12';
    // The daemon roots every available list (`buildWatchesView`: root =
    // worktrees[0]) and emits a root-less view only when unavailable
    // ({ available: false, watches: [] }). So the cwd-equality tier is reachable
    // ONE-SIDED in production: the elected entry is rooted while the hovered
    // session's own workspace list is absent or unavailable. The rooted-pair
    // cases above never reach this tier.
    const activeA = watch({ session: 'S' });
    // Distinct headSha so the open-jump assertion pins the ELECTED owner
    // (activeA) rather than the hovered session's own clone entry (activeB).
    const activeB = watch({ session: 'S', headSha: 'b'.repeat(40) });
    const rootedA = { available: true, root: '/ws/a', watches: [activeA] };
    const index = indexAutofixPrWatches(
      new Map([['', rootedA]]),
      new Map([['', '/ws/a']]),
    );
    const elected = [...index.values()][0]!;
    expect(elected.listRoot).toBe('/ws/a');
    expect(elected.workspaceCwd).toBe('/ws/a');

    // Daemon-reachable one-sided shape: the session's own list is unavailable
    // (root-less, no own watch), so the root tier is skipped and cwd equality
    // decides. Same cwd -> this unavailable row IS the elected owner -> hide.
    const unavailable = { available: false, watches: [] };
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'S',
        sessionWorkspaceCwd: '/ws/a',
        sessionUnavailable: true,
        watchIndex: index,
        sessionWatchList: unavailable,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toBeNull();
    // Different cwd -> the elected owner lives in another cwd -> keep the jump.
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'S',
        sessionWorkspaceCwd: '/ws/b',
        sessionUnavailable: true,
        watchIndex: index,
        sessionWatchList: unavailable,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toMatchObject({ kind: 'open', entry: { watch: activeA } });

    // Unit-level isolation of the tier with a root-less session list that still
    // owns an active watch — a synthetic shape (the daemon roots available
    // lists), used because this is the direction that kills dropping the cwd
    // tier: the ownEntry-active branch below would otherwise hide the jump.
    // activeB's distinct headSha pins that the jump targets the elected owner.
    const rootlessB = { available: true, watches: [activeB] };
    expect(
      resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'S',
        sessionWorkspaceCwd: '/ws/b',
        sessionUnavailable: true,
        watchIndex: index,
        sessionWatchList: rootlessB,
        watchStateReady: true,
        canStartInWorkspace: true,
      }),
    ).toMatchObject({ kind: 'open', entry: { watch: activeA } });
  });

  it('gates health resume on task, identity, and fleet pause and never marks paused health overdue', () => {
    const url = 'https://github.com/o/r/pull/12';
    const stalled = watch({
      session: 'sess-own',
      health: 'stalled',
      checkedRecently: false,
    });
    const resolve = (
      target: DaemonAutofixPrWatch,
      fleetPaused = false,
      nativeOwnerCwd?: string,
    ) => {
      const list = { available: true, watches: [target] };
      return resolveSessionAutofixPrAction({
        prUrl: url,
        prState: 'open',
        sessionId: 'sess-own',
        sessionWorkspaceCwd: '/repo',
        watchIndex: indexAutofixPrWatches(new Map([['', list]])),
        sessionWatchList: list,
        watchStateReady: true,
        canStartInWorkspace: true,
        fleetPaused,
        resolveNativeWatchOwnerCwd: nativeOwnerCwd
          ? () => nativeOwnerCwd
          : undefined,
      });
    };
    expect(resolve(stalled)).toMatchObject({
      kind: 'resume',
      prompt: '/autofix-pr resume 12',
    });
    expect(
      resolve(
        watch({
          ...stalled,
          watch: { every: 2, reply: true, instructions: '' },
        }),
      ),
    ).toBeNull();
    expect(resolve({ ...stalled, host: 'other.example' })).toBeNull();
    expect(resolve({ ...stalled, pr: 99 })).toBeNull();
    expect(resolve(stalled, true)).toBeNull();
    expect(resolve({ ...stalled, health: 'paused' })).toBeNull();
    expect(resolve({ ...stalled, health: 'completed' })).toBeNull();
    const nativeStalled = { ...stalled, nativeWorkspaceId: 'ws-native' };
    expect(resolve(nativeStalled)).toBeNull();
    expect(resolve(nativeStalled, false, '/repo')).toMatchObject({
      kind: 'resume',
    });
    expect(resolve(nativeStalled, false, '/elsewhere')).toBeNull();
    expect(
      resolve({
        ...stalled,
        health: 'degraded',
        fix: { attempt: null, startedAt: null, fresh: false },
      }),
    ).toMatchObject({ kind: 'resume' });

    for (const health of ['paused', 'stalled', 'degraded'] as const) {
      const paused = watch({ health, checkedRecently: false });
      const list = { available: true, watches: [paused] };
      expect(getWatchActiveStatus(paused)).toBeNull();
      expect(
        summarizeSessionPrWatchStatus(
          indexAutofixPrWatches(new Map([['', list]])),
          [{ url, state: 'open' }],
        ),
      ).toBeNull();
    }
  });

  it('confirms native ownership independently of per-listing derived health', () => {
    const owner = watch({
      session: 'sess-own',
      nativeWorkspaceId: 'ws-native',
      health: 'stalled',
    });
    const aggregate = watch({
      ...owner,
      health: 'watching',
    });
    const ownList = {
      available: true,
      root: '/clone',
      watches: [aggregate],
    };
    const workspaces = [
      { id: 'ws-native', cwd: '/clone', trusted: true, primary: true },
    ];
    const keyForWorkspaceId = () => '';
    expect(
      resolveConfirmedNativeWatchOwnerCwd(
        owner,
        '/clone',
        new Map([['', ownList]]),
        workspaces,
        keyForWorkspaceId,
      ),
    ).toBe('/clone');
    expect(
      resolveConfirmedNativeWatchOwnerCwd(
        {
          ...owner,
          watch: { ...owner.watch!, task: 'ffffffffffff' },
        },
        '/clone',
        new Map([['', ownList]]),
        workspaces,
        keyForWorkspaceId,
      ),
    ).toBeUndefined();
    expect(isRecoverableAutofixWatchHealth('stalled')).toBe(true);
    expect(isRecoverableAutofixWatchHealth('degraded')).toBe(true);
    expect(isRecoverableAutofixWatchHealth('paused')).toBe(false);
    expect(isRecoverableAutofixWatchHealth(undefined)).toBe(false);
  });
});
