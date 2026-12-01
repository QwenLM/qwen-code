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
  isValidAutofixPrWatchInterval,
  isWatchActivePhase,
  nonEmptyCwd,
  normalizePrUrlKey,
  parseAutofixPrInput,
  parseAutofixPrTick,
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
            instructions: 'keep public API stable',
            task: 'feedc0ffee12',
          },
        }),
      ),
    ).toBe(
      '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch --every 30 --no-reply keep public API stable',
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
});
