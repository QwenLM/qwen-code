// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_INPUT_HISTORY_ENTRY_CHARS } from '@qwen-code/qwen-code-core/utils/input-history.js';
import {
  getShellHistoryStorageKey,
  mergeRemoteInputHistory,
  pushInputHistoryEntry,
  useInputHistory,
} from './useInputHistory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let history: ReturnType<typeof useInputHistory>;
let renderCount = 0;

function Harness({
  storageKey,
  fallback,
  remoteEnabled,
}: {
  storageKey: string;
  fallback?: string;
  remoteEnabled?: boolean;
}) {
  renderCount++;
  history = useInputHistory(storageKey, fallback, remoteEnabled);
  return null;
}

function render(
  storageKey = 'workspace',
  fallback?: string,
  remoteEnabled?: boolean,
) {
  if (!root) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  act(() =>
    root!.render(
      <Harness
        storageKey={storageKey}
        fallback={fallback}
        remoteEnabled={remoteEnabled}
      />,
    ),
  );
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  renderCount = 0;
  vi.restoreAllMocks();
  localStorage.clear();
});

function newestFirstEntries(): string[] {
  return history
    .getItems()
    .map((item) => item.text)
    .toReversed();
}

it.each([
  'navigateUp',
  'getItems',
  'getRankedMatches',
  'getLastEntry',
] as const)(
  '%s reads acceptance saved after the workspace became known',
  (read) => {
    render('legacy');
    render('workspace', 'legacy');
    pushInputHistoryEntry('legacy', 'first input');

    let result: unknown = null;
    act(() => {
      if (read === 'getLastEntry') {
        result = history.getLastEntry();
      } else if (read === 'getItems') {
        result = history.getItems().map((item) => item.text);
      } else if (read === 'getRankedMatches') {
        result = history.getRankedMatches('first').map((m) => m.item.text);
      } else {
        result = history.navigateUp('first');
      }
    });
    expect(result).toEqual(
      read === 'getItems' || read === 'getRankedMatches'
        ? ['first input']
        : 'first input',
    );
    expect(localStorage.getItem('workspace')).toBeNull();
  },
);

it('includes delayed fallback acceptance when the next input is sent directly', () => {
  render('workspace', 'legacy');
  pushInputHistoryEntry('legacy', 'first input');
  act(() => history.push('second input'));
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual([
    'first input',
    'second input',
  ]);
});

it('keeps a browsing snapshot and draft until the next navigation cycle', () => {
  pushInputHistoryEntry('workspace', 'first');
  pushInputHistoryEntry('workspace', 'second');
  render();
  act(() => expect(history.navigateUp('working draft')).toBe('second'));
  pushInputHistoryEntry('workspace', 'third');
  expect(newestFirstEntries()).toEqual(['third', 'second', 'first']);
  expect(history.getLastEntry()).toBe('third');
  act(() => expect(history.navigateUp('second')).toBe('first'));
  act(() => expect(history.navigateDown()).toBe('second'));
  act(() => expect(history.navigateDown()).toBe('working draft'));
  act(() => expect(history.navigateUp('working draft')).toBe('third'));
});

it('returns to the draft when a duplicate push arrives mid-browse', () => {
  pushInputHistoryEntry('workspace', 'a');
  pushInputHistoryEntry('workspace', 'b');
  render();
  act(() => expect(history.navigateUp('my draft')).toBe('b'));
  pushInputHistoryEntry('workspace', 'x');
  act(() => history.push('x'));
  act(() => expect(history.navigateDown()).toBe('my draft'));
  act(() => expect(history.navigateDown()).toBeNull());
});

it('uses workspace history ahead of fallback and respects disabled fallback', () => {
  pushInputHistoryEntry('workspace', 'workspace input');
  render('workspace', 'legacy');
  pushInputHistoryEntry('legacy', 'unrelated input');
  expect(newestFirstEntries()).toEqual(['workspace input']);
  render('standalone');
  expect(newestFirstEntries()).toEqual([]);
});

it('preserves unsaved input when storage still contains an older history', () => {
  pushInputHistoryEntry('workspace', 'old input');
  render();
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  act(() => history.push('unsaved input'));
  expect(history.getLastEntry()).toBe('unsaved input');
  act(() => expect(history.navigateUp('draft')).toBe('unsaved input'));
  act(() => expect(history.navigateDown()).toBe('draft'));
  act(() => history.push('another unsaved input'));
  expect(newestFirstEntries()).toEqual([
    'another unsaved input',
    'unsaved input',
    'old input',
  ]);
  save.mockRestore();
  act(() => history.push('another unsaved input'));
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual([
    'old input',
    'unsaved input',
    'another unsaved input',
  ]);
});

it('keeps in-memory history when reading storage becomes unavailable', () => {
  pushInputHistoryEntry('workspace', 'saved input');
  render();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('Access denied', 'SecurityError');
  });
  act(() => expect(history.navigateUp('draft')).toBe('saved input'));
  act(() => expect(history.navigateDown()).toBe('draft'));
  act(() => history.push('new input'));
  expect(history.getLastEntry()).toBe('new input');
});

it('does not carry unsaved history into another workspace', () => {
  pushInputHistoryEntry('other', 'other input');
  render();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  act(() => history.push('unsaved workspace input'));
  render('other');
  expect(newestFirstEntries()).toEqual(['other input']);
});

it('re-reads storage after a workspace switch that follows a failed save', () => {
  render();
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  act(() => history.push('unsaved input'));
  save.mockRestore();
  render('other');
  pushInputHistoryEntry('other', 'late acceptance');
  expect(newestFirstEntries()).toEqual(['late acceptance']);
});

it('does not re-render the host for history interactions nothing consumes', () => {
  pushInputHistoryEntry('workspace', 'first');
  pushInputHistoryEntry('workspace', 'second');
  render();
  const baseline = renderCount;

  act(() => expect(history.navigateUp('draft')).toBe('second'));
  act(() => expect(history.navigateUp('second')).toBe('first'));
  act(() => expect(history.navigateDown()).toBe('second'));
  act(() => expect(history.navigateDown()).toBe('draft'));
  act(() => history.push('next'));
  act(() => history.reset());

  expect(renderCount).toBe(baseline);
});

it('scopes shell history storage keys by workspace with legacy default', () => {
  expect(getShellHistoryStorageKey()).toBe('qwen-web-shell-command-history');
  expect(getShellHistoryStorageKey('/repo/a')).toBe(
    `qwen-web-shell-command-history:${encodeURIComponent('/repo/a')}`,
  );
});

it('merges remote history ahead at the newest tail while keeping local-only entries', () => {
  expect(
    mergeRemoteInputHistory(
      ['local-only', 'shared', 'older-local'],
      ['from-desktop-1', 'shared', 'from-desktop-2'],
    ),
  ).toEqual([
    'local-only',
    'older-local',
    'from-desktop-1',
    'shared',
    'from-desktop-2',
  ]);
});

it('keeps a just-submitted local prompt at the newest tail until the daemon confirms it', () => {
  pushInputHistoryEntry('workspace', 'older');
  pushInputHistoryEntry('workspace', 'middle');
  render('workspace', undefined, true);

  act(() => history.push('just-submitted'));
  const version = history.getMutationVersion();
  expect(history.applyRemoteEntries(['older', 'middle'], version)).toBe(false);
  expect(newestFirstEntries()).toEqual(['just-submitted', 'middle', 'older']);

  expect(
    history.applyRemoteEntries(['older', 'middle', 'from-desktop'], version),
  ).toBe(true);
  expect(newestFirstEntries()).toEqual([
    'just-submitted',
    'from-desktop',
    'middle',
    'older',
  ]);

  expect(
    history.applyRemoteEntries(
      ['older', 'middle', 'from-desktop', 'just-submitted'],
      version,
    ),
  ).toBe(false);
  expect(history.getLastEntry()).toBe('just-submitted');
});

it('applies remote entries without re-rendering and ignores stale responses after a local push', () => {
  pushInputHistoryEntry('workspace', 'local-1');
  render('workspace', undefined, true);
  const baseline = renderCount;

  const v0 = history.getMutationVersion();
  expect(history.applyRemoteEntries(['desktop-1', 'desktop-2'], v0)).toBe(true);
  expect(newestFirstEntries()).toEqual(['desktop-2', 'desktop-1', 'local-1']);
  expect(renderCount).toBe(baseline);

  // Applying the same remote entries again is a no-op.
  expect(history.applyRemoteEntries(['desktop-1', 'desktop-2'], v0)).toBe(
    false,
  );

  // A stale response captured before a local push must not clobber the new local entry.
  const staleVersion = history.getMutationVersion();
  act(() => history.push('fresh-mobile'));
  expect(history.applyRemoteEntries(['desktop-1'], staleVersion)).toBe(false);
  expect(history.getLastEntry()).toBe('fresh-mobile');
});

it('retains the order of pending local prompts across a remount until remote confirmation', () => {
  pushInputHistoryEntry('workspace', 'older');
  pushInputHistoryEntry('workspace', 'middle');
  render('workspace', undefined, true);
  act(() => history.push('first-pending'));
  act(() => history.push('second-pending'));
  expect(
    JSON.parse(localStorage.getItem('workspace:pending-remote')!).map(
      (entry: { text: string }) => entry.text,
    ),
  ).toEqual(['first-pending', 'second-pending']);
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual([
    'older',
    'middle',
    'first-pending',
    'second-pending',
  ]);

  render('other', undefined, true);
  render('workspace', undefined, true);
  expect(newestFirstEntries()).toEqual([
    'second-pending',
    'first-pending',
    'middle',
    'older',
  ]);

  const version = history.getMutationVersion();
  expect(
    history.applyRemoteEntries(['older', 'middle', 'from-desktop'], version),
  ).toBe(true);
  expect(newestFirstEntries()).toEqual([
    'second-pending',
    'first-pending',
    'from-desktop',
    'middle',
    'older',
  ]);
  expect(
    JSON.parse(localStorage.getItem('workspace:pending-remote')!).map(
      (entry: { text: string }) => entry.text,
    ),
  ).toEqual(['first-pending', 'second-pending']);

  expect(
    history.applyRemoteEntries(
      ['older', 'middle', 'from-desktop', 'first-pending'],
      version,
    ),
  ).toBe(false);
  expect(newestFirstEntries()).toEqual([
    'second-pending',
    'first-pending',
    'from-desktop',
    'middle',
    'older',
  ]);

  expect(
    history.applyRemoteEntries(
      ['older', 'middle', 'from-desktop', 'first-pending', 'second-pending'],
      version,
    ),
  ).toBe(false);
  expect(history.getLastEntry()).toBe('second-pending');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

it('restores the latest pending order on a fresh mount with the same storage key', () => {
  const previous = ['p0', 'p1', 'p2', 'p3', 'p4'];
  for (const entry of previous) pushInputHistoryEntry('workspace', entry);
  localStorage.setItem('workspace:pending-remote', JSON.stringify(previous));
  render('workspace', undefined, true);

  const version = history.getMutationVersion();
  expect(history.applyRemoteEntries([], version)).toBe(false);
  expect(newestFirstEntries()).toEqual(previous.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    previous.map((text) => ({
      text,
      missedRemoteSnapshots: 0,
      hadLocalBefore: true,
    })),
  );
});

it('uses the daemon trim convention for pending and confirmed entries', () => {
  render('workspace', undefined, true);
  act(() => history.push(' hello '));
  const version = history.getMutationVersion();

  expect(history.applyRemoteEntries([], version, 'server-1')).toBe(true);
  expect(newestFirstEntries()).toEqual(['hello']);
  // The canonical history is unchanged; only its pending marker is consumed.
  expect(history.applyRemoteEntries(['hello'], version, 'server-2')).toBe(
    false,
  );
  expect(newestFirstEntries()).toEqual(['hello']);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

it('expires pending input only after two newer remote snapshots miss it', () => {
  pushInputHistoryEntry('workspace', 'older');
  render('workspace', undefined, true);
  act(() => history.push('local-pending'));
  const version = history.getMutationVersion();
  expect(
    history.applyRemoteEntries(['older', 'other-desktop'], version, 'server-1'),
  ).toBe(true);
  act(() => history.push('local-pending'));
  expect(history.getLastEntry()).toBe('local-pending');
  const currentVersion = history.getMutationVersion();

  // This response belongs to the first submission and must not advance expiry.
  expect(
    history.applyRemoteEntries(['older', 'from-desktop'], version, 'stale'),
  ).toBe(false);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'local-pending',
        seenRemoteRevision: 'server-1',
        missedRemoteSnapshots: 0,
      },
    ],
  );

  expect(
    history.applyRemoteEntries(
      ['older', 'from-desktop'],
      currentVersion,
      'server-2',
    ),
  ).toBe(true);
  expect(history.getLastEntry()).toBe('local-pending');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'local-pending',
        seenRemoteRevision: 'server-2',
        missedRemoteSnapshots: 1,
      },
    ],
  );

  const repeated = JSON.parse(
    localStorage.getItem('workspace:pending-remote')!,
  );
  expect(
    history.applyRemoteEntries(
      ['older', 'from-desktop'],
      currentVersion,
      'server-2',
    ),
  ).toBe(false);
  expect(history.getLastEntry()).toBe('local-pending');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    repeated,
  );

  expect(
    history.applyRemoteEntries(
      ['older', 'from-desktop', 'latest-desktop'],
      currentVersion,
      'server-3',
    ),
  ).toBe(true);
  expect(history.getLastEntry()).toBe('latest-desktop');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

it('preserves local-only entries against a full remote history window', () => {
  const manyRemotes = Array.from(
    { length: 100 },
    (_, index) => `remote-${index}`,
  );
  const localEntries = [
    ...Array.from({ length: 40 }, (_, index) => `local-${index}`),
    'most-recent-local',
  ];
  const merged = mergeRemoteInputHistory(localEntries, manyRemotes);
  expect(merged).toEqual([...localEntries, ...manyRemotes.slice(41)]);
});

it('expires a lost pending prompt without displacing any of the 100 remote entries', () => {
  render('workspace', undefined, true);
  expect(history.applyRemoteEntries([], 0, 'before-submit')).toBe(false);
  act(() => history.push('lost-pending'));
  const version = history.getMutationVersion();
  const first = Array.from({ length: 99 }, (_, index) => `remote-${index}`);
  expect(history.applyRemoteEntries(first, version, 'newer-1')).toBe(true);
  expect(history.getLastEntry()).toBe('lost-pending');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'lost-pending',
        seenRemoteRevision: 'newer-1',
        missedRemoteSnapshots: 1,
      },
    ],
  );

  const fullWindow = [...first, 'remote-99'];
  expect(history.applyRemoteEntries(fullWindow, version, 'newer-2')).toBe(true);
  expect(newestFirstEntries()).toEqual(fullWindow.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

it('uses the latest full remote window instead of retaining evicted entries', () => {
  render('workspace', undefined, true);
  const initial = Array.from({ length: 100 }, (_, i) => `remote-${i}`);
  expect(history.applyRemoteEntries(initial, 0, 'first-window')).toBe(true);

  // Remount so this cover both the persisted source metadata and in-memory state.
  render('other', undefined, true);
  render('workspace', undefined, true);
  const version = history.getMutationVersion();
  const next = [...initial.slice(1), 'remote-100'];
  expect(history.applyRemoteEntries(next, version, 'next-window')).toBe(true);
  expect(newestFirstEntries()).toEqual(next.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual(next);
  expect(JSON.parse(localStorage.getItem('workspace:remote-source')!)).toEqual(
    next,
  );
});

it('keeps new remote entries visible after a full local-only history', () => {
  const locals = Array.from({ length: 100 }, (_, i) => `local-${i}`);
  for (const entry of locals) pushInputHistoryEntry('workspace', entry);
  render('workspace', undefined, true);
  const version = history.getMutationVersion();
  const first = Array.from({ length: 100 }, (_, i) => `remote-${i}`);
  expect(history.applyRemoteEntries(first, version, 'first-window')).toBe(true);
  expect(newestFirstEntries()).toEqual(
    [...locals.slice(1), 'remote-99'].toReversed(),
  );

  const next = [...first.slice(1), 'new-desktop'];
  expect(history.applyRemoteEntries(next, version, 'new-window')).toBe(true);
  expect(newestFirstEntries()).toEqual(
    [...locals.slice(1), 'new-desktop'].toReversed(),
  );
});

it('deduplicates legacy pending text after normalization', () => {
  localStorage.setItem('workspace', JSON.stringify([' foo ', 'foo']));
  localStorage.setItem(
    'workspace:pending-remote',
    JSON.stringify([' foo ', 'foo']),
  );
  render('workspace', undefined, true);

  expect(history.applyRemoteEntries([], 0)).toBe(true);
  expect(newestFirstEntries()).toEqual(['foo']);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [{ text: 'foo', missedRemoteSnapshots: 0, hadLocalBefore: true }],
  );
});

it('preserves a pre-existing local entry when its newer pending copy expires', () => {
  pushInputHistoryEntry('workspace', 'repeat');
  pushInputHistoryEntry('workspace', 'other');
  render('workspace', undefined, true);
  expect(history.applyRemoteEntries(['other'], 0, 'r0')).toBe(false);
  act(() => history.push('repeat'));
  const version = history.getMutationVersion();

  // One canonical raw slot already matches this pending state, so no history
  // or metadata rewrite is needed yet; accounting continues in pending-remote.
  expect(history.applyRemoteEntries(['other'], version, 'r1')).toBe(false);
  render('other', undefined, true);
  render('workspace', undefined, true);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'repeat',
        hadLocalBefore: true,
        seenRemoteRevision: 'r1',
        missedRemoteSnapshots: 1,
      },
    ],
  );
  const remountedVersion = history.getMutationVersion();
  expect(history.applyRemoteEntries(['later'], remountedVersion, 'r2')).toBe(
    true,
  );
  expect(newestFirstEntries()).toContain('repeat');
  expect(history.getLastEntry()).toBe('later');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

it('does not discard source-unknown history merely because windows overlap', () => {
  const previous = Array.from({ length: 100 }, (_, index) => `remote-${index}`);
  for (const entry of previous) pushInputHistoryEntry('workspace', entry);
  render('workspace', undefined, true);

  const next = [...previous.slice(1), 'remote-100'];
  expect(history.applyRemoteEntries(next, 0, 'next-window')).toBe(true);
  const after = [previous[0], ...next.slice(1)];
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual(after);
  const newer = [...next.slice(1), 'remote-101'];
  expect(history.applyRemoteEntries(newer, 0, 'newer-window')).toBe(true);
  expect(newestFirstEntries()).toEqual(
    [previous[0], ...newer.slice(1)].reverse(),
  );
  expect(JSON.parse(localStorage.getItem('workspace:remote-source')!)).toEqual(
    newer.slice(1),
  );
});

it('does not erase independent local history on one shared entry', () => {
  const local = Array.from({ length: 99 }, (_, index) => `local-${index}`);
  const remote = Array.from({ length: 99 }, (_, index) => `remote-${index}`);
  expect(
    mergeRemoteInputHistory([...local, 'shared'], ['shared', ...remote], null),
  ).toEqual([...local, 'remote-98']);
});

it('keeps more than four rapid pending inputs ordered across a remount', () => {
  render('workspace', undefined, true);
  for (let index = 0; index < 5; index++) {
    act(() => history.push(`pending-${index}`));
  }
  expect(history.applyRemoteEntries(['desktop'], 5, 'r0')).toBe(true);
  render('workspace', undefined, true);
  render('other', undefined, true);
  render('workspace', undefined, true);
  const restoredVersion = history.getMutationVersion();
  expect(history.applyRemoteEntries(['desktop'], restoredVersion, 'r1')).toBe(
    false,
  );
  expect(newestFirstEntries()).toEqual([
    'pending-4',
    'pending-3',
    'pending-2',
    'pending-1',
    'pending-0',
    'desktop',
  ]);

  expect(history.applyRemoteEntries(['later'], restoredVersion, 'r2')).toBe(
    true,
  );
  expect(newestFirstEntries()).toEqual(['later']);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

it('follows a multi-step authoritative window after confirming a prior local copy', () => {
  const previous = Array.from({ length: 100 }, (_, index) => `remote-${index}`);
  for (const entry of previous) pushInputHistoryEntry('workspace', entry);
  localStorage.setItem('workspace:remote-source', JSON.stringify(previous));
  render('workspace', undefined, true);
  act(() => history.push('remote-99'));
  const version = history.getMutationVersion();

  const next = [...previous.slice(2), 'remote-100', 'remote-101'];
  expect(history.applyRemoteEntries(next, version, 'next-window')).toBe(true);
  expect(newestFirstEntries()).toEqual(next.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual(next);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
  expect(history.applyRemoteEntries(next, version, 'next-window')).toBe(false);
});

it('expires a repeated remote-owned entry without reclaiming its stale copy', () => {
  render('workspace', undefined, true);
  const first = Array.from({ length: 100 }, (_, index) => `remote-${index}`);
  expect(history.applyRemoteEntries(first, 0, 'r0')).toBe(true);
  act(() => history.push('remote-0'));
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'remote-0',
        seenRemoteRevision: 'r0',
        missedRemoteSnapshots: 0,
      },
    ],
  );

  const version = history.getMutationVersion();
  const second = [...first.slice(1), 'remote-100'];
  const third = [...second.slice(1), 'remote-101'];
  expect(history.applyRemoteEntries(second, version, 'r1')).toBe(true);
  expect(history.applyRemoteEntries(third, version, 'r2')).toBe(true);
  expect(newestFirstEntries()).toEqual(third.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual(third);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

it('does not queue oversized text as permanently pending remote history', () => {
  render('workspace', undefined, true);
  act(() => history.push('x'.repeat(MAX_INPUT_HISTORY_ENTRY_CHARS + 1)));
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

it('does not track pending order without a supported daemon', () => {
  render('workspace');
  act(() => history.push('local-only-input'));
  expect(localStorage.getItem('workspace:pending-remote')).toBeNull();
});

it('tracks repeat counts, pins, removals, and ranked sections while keeping navigateUp strictly chronological', () => {
  render('workspace');
  const initialRenders = renderCount;

  act(() => {
    history.push('alpha');
    history.push('beta');
    history.push('alpha');
    history.push('alpha');
    history.push('gamma');
    history.setPinned('beta', true);
  });

  // No hook re-renders caused by mutations.
  expect(renderCount).toBe(initialRenders);

  // Arrow-key recall remains strictly chronological (MRU).
  act(() => expect(history.navigateUp('draft')).toBe('gamma'));
  act(() => expect(history.navigateUp('gamma')).toBe('alpha'));
  act(() => expect(history.navigateUp('alpha')).toBe('beta'));
  act(() => expect(history.navigateDown()).toBe('alpha'));
  act(() => expect(history.navigateDown()).toBe('gamma'));
  act(() => expect(history.navigateDown()).toBe('draft'));

  // Ranked panel orders pinned -> frequent -> recent without duplicates.
  const ranked = history.getRankedMatches('');
  expect(
    ranked.map((m) => ({
      text: m.item.text,
      section: m.section,
      count: m.item.count,
      pinned: Boolean(m.item.pinned),
    })),
  ).toEqual([
    { text: 'beta', section: 'pinned', count: 1, pinned: true },
    { text: 'alpha', section: 'frequent', count: 3, pinned: false },
    { text: 'gamma', section: 'recent', count: 1, pinned: false },
  ]);

  // Consecutive duplicate pushes still increment count.
  act(() => history.push('gamma'));
  expect(history.getItems().find((item) => item.text === 'gamma')?.count).toBe(
    2,
  );

  // Removing a pinned entry cleans storage and prevents reappearance.
  act(() => expect(history.remove('beta')).toBe(true));
  expect(history.getItems().map((item) => item.text)).toEqual([
    'alpha',
    'gamma',
  ]);
  expect(history.remove('beta')).toBe(false);
});

it('returns true on remote metadata-only changes and preserves remote pinned items past 100 regular entries', () => {
  render('workspace', undefined, true);
  const regular = Array.from({ length: 100 }, (_, i) => `regular-${i}`);
  const remoteItems = [
    {
      text: 'pinned-favorite',
      count: 7,
      lastUsedAt: 1000,
      pinned: true,
      pinnedAt: 900,
    },
    ...regular.map((text, i) => ({
      text,
      count: 1,
      lastUsedAt: 2000 + i,
    })),
  ];
  const remoteEntries = remoteItems.map((item) => item.text);

  expect(history.applyRemoteEntries(remoteEntries, 0, 'r1', remoteItems)).toBe(
    true,
  );
  const firstRanked = history.getRankedMatches('');
  expect(firstRanked[0]?.section).toBe('pinned');
  expect(firstRanked[0]?.item).toMatchObject({
    text: 'pinned-favorite',
    count: 7,
    pinned: true,
  });

  // Same entries text order, only metadata (count/pinned) changed -> must return true.
  const updatedItems = remoteItems.map((item) =>
    item.text === 'regular-99'
      ? { ...item, count: 4, pinned: true, pinnedAt: 5000 }
      : item,
  );
  expect(history.applyRemoteEntries(remoteEntries, 0, 'r2', updatedItems)).toBe(
    true,
  );
  expect(
    history
      .getRankedMatches('')
      .filter((m) => m.section === 'pinned')
      .map((m) => m.item.text),
  ).toEqual(['regular-99', 'pinned-favorite']);

  // Identical entries + identical metadata -> returns false.
  expect(history.applyRemoteEntries(remoteEntries, 0, 'r2', updatedItems)).toBe(
    false,
  );

  // A pinned entry at the newest tail must stay newest for ArrowUp MRU recall.
  act(() => expect(history.navigateUp('draft')).toBe('regular-99'));
  act(() => expect(history.navigateDown()).toBe('draft'));
});

it('preserves local pinned entries when syncing against a legacy daemon without items metadata', () => {
  render('workspace', undefined, true);
  act(() => {
    history.push('local-pin');
    history.setPinned('local-pin', true);
  });
  const version = history.getMutationVersion();
  const remoteEntries = Array.from({ length: 100 }, (_, i) => `remote-${i}`);
  expect(history.applyRemoteEntries(remoteEntries, version, 'legacy-r1')).toBe(
    true,
  );
  const pinned = history
    .getRankedMatches('')
    .filter((m) => m.section === 'pinned');
  expect(pinned.map((m) => m.item.text)).toEqual(['local-pin']);
});

it('preserves metadata for a prompt whose text is __proto__', () => {
  pushInputHistoryEntry('workspace', '__proto__');
  pushInputHistoryEntry('workspace', '__proto__');
  render('workspace');
  const item = history.getItems().find((entry) => entry.text === '__proto__');
  expect(item?.count).toBe(2);
  expect(
    Object.keys(JSON.parse(localStorage.getItem('workspace:meta')!)),
  ).toEqual(['__proto__']);

  // A later unrelated push must not silently drop the stored metadata.
  act(() => history.push('another prompt'));
  const stored = JSON.parse(localStorage.getItem('workspace:meta')!);
  expect(Object.keys(stored).sort()).toEqual(['__proto__', 'another prompt']);
  expect(stored['__proto__'].count).toBe(2);

  // Removing an unrelated prompt must preserve `__proto__` metadata and
  // Object.prototype keys like `constructor` / `toString` must never collide.
  act(() => {
    expect(history.remove('another prompt')).toBe(true);
    history.push('constructor');
    history.push('toString');
  });
  const afterRemove = JSON.parse(localStorage.getItem('workspace:meta')!);
  expect(Object.keys(afterRemove).sort()).toEqual([
    '__proto__',
    'constructor',
    'toString',
  ]);
  expect(afterRemove['__proto__'].count).toBe(2);
  expect(afterRemove['constructor'].count).toBe(1);
  expect(afterRemove['toString'].count).toBe(1);

  // Even when localStorage is unavailable (in-memory fallback), `remove` +
  // `push('__proto__')` keeps the own property instead of mutating prototype.
  const setItemSpy = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
  try {
    act(() => {
      history.push('__proto__');
      history.remove('toString');
    });
    expect(
      history.getItems().find((entry) => entry.text === '__proto__')?.count,
    ).toBe(3);
  } finally {
    setItemSpy.mockRestore();
  }
});

it('does not leak Object.prototype methods into metadata when pruning legacy entries named toString or constructor', () => {
  // Legacy v1 string[] with 100 entries and no :meta sidecar yet; the 101st
  // push triggers pruneEntriesWithMeta with the map returned by recordMetaUsage.
  const legacy = [
    ...Array.from({ length: 98 }, (_, i) => `legacy-${i}`),
    'toString',
    'constructor',
  ];
  localStorage.setItem('workspace-proto', JSON.stringify(legacy));
  render('workspace-proto');
  act(() => {
    history.push('overflow-101');
  });
  const stored = JSON.parse(localStorage.getItem('workspace-proto:meta')!);
  expect(Object.keys(stored)).toEqual(['overflow-101']);
  expect(history.getItems().find((entry) => entry.text === 'toString')).toEqual(
    {
      text: 'toString',
      count: 1,
      lastUsedAt: 0,
    },
  );
});

it('preserves __proto__ metadata across >100-entry pruning and remote sync', () => {
  // 1) Pin pruneEntriesWithMeta: two __proto__ pushes survive 100 subsequent one-offs.
  render('workspace-proto-prune');
  act(() => {
    history.push('__proto__');
    history.push('__proto__');
    for (let i = 0; i < 100; i++) {
      history.push(`oneoff-${i}`);
    }
  });
  const prunedMeta = JSON.parse(
    localStorage.getItem('workspace-proto-prune:meta')!,
  );
  expect(Object.prototype.hasOwnProperty.call(prunedMeta, '__proto__')).toBe(
    true,
  );
  expect(prunedMeta['__proto__'].count).toBe(2);

  // 2) Pin applyRemoteEntries: __proto__ metadata survives a remote snapshot merge.
  render('workspace-proto-sync', undefined, true);
  act(() => {
    history.push('__proto__');
    history.push('__proto__');
    history.push('other prompt');
  });
  expect(
    history.applyRemoteEntries(
      ['__proto__', 'other prompt', 'new remote'],
      undefined,
      'rev-proto-1',
    ),
  ).toBe(true);
  const syncedMeta = JSON.parse(
    localStorage.getItem('workspace-proto-sync:meta')!,
  );
  expect(Object.prototype.hasOwnProperty.call(syncedMeta, '__proto__')).toBe(
    true,
  );
  expect(syncedMeta['__proto__'].count).toBe(2);
});

it('preserves a locally pinned offline entry past the 100-entry window when syncing against a v2 daemon, without resurrecting remote-deleted pins', () => {
  // 100 local-only entries accumulated offline, with the oldest pinned locally.
  localStorage.setItem(
    'workspace-v2-pin-rescue',
    JSON.stringify(Array.from({ length: 100 }, (_, i) => `local-${i + 1}`)),
  );
  render('workspace-v2-pin-rescue', undefined, true);
  act(() => {
    history.setPinned('local-1', true, 5000);
  });
  const version = history.getMutationVersion();

  const remoteItems = Array.from({ length: 100 }, (_, i) => ({
    text: `remote-${i + 1}`,
    count: 1,
    lastUsedAt: 10_000 + i,
  }));
  const remoteEntries = remoteItems.map((item) => item.text);

  expect(
    history.applyRemoteEntries(remoteEntries, version, 'v2-r1', remoteItems),
  ).toBe(true);
  const pinnedAfterV2Sync = history
    .getRankedMatches('')
    .filter((m) => m.section === 'pinned');
  expect(pinnedAfterV2Sync.map((m) => m.item.text)).toEqual(['local-1']);

  // Negative control: a pin that CAME from the daemon (`remoteSource`) and was
  // subsequently deleted on another device must NOT be resurrected by local rescue.
  render('workspace-v2-remote-delete', undefined, true);
  const initialRemote = [
    {
      text: 'remote-pin',
      count: 2,
      lastUsedAt: 1000,
      pinned: true,
      pinnedAt: 1000,
    },
    { text: 'remote-stay', count: 1, lastUsedAt: 2000 },
  ];
  expect(
    history.applyRemoteEntries(
      initialRemote.map((i) => i.text),
      history.getMutationVersion(),
      'v2-d1',
      initialRemote,
    ),
  ).toBe(true);
  expect(
    history
      .getRankedMatches('')
      .filter((m) => m.section === 'pinned')
      .map((m) => m.item.text),
  ).toEqual(['remote-pin']);

  const afterRemoteDelete = [
    { text: 'remote-stay', count: 1, lastUsedAt: 2000 },
  ];
  expect(
    history.applyRemoteEntries(
      ['remote-stay'],
      history.getMutationVersion(),
      'v2-d2',
      afterRemoteDelete,
    ),
  ).toBe(true);
  expect(history.getItems().map((i) => i.text)).toEqual(['remote-stay']);

  // Cap guard: when the daemon already holds 30 pinned + 100 regular items,
  // local rescue must not create an orphan 31st pin in metadata.
  localStorage.setItem(
    'workspace-v2-cap',
    JSON.stringify(Array.from({ length: 100 }, (_, i) => `off-${i + 1}`)),
  );
  render('workspace-v2-cap', undefined, true);
  act(() => {
    history.setPinned('off-1', true, 5000);
  });
  const fullRemoteItems = [
    ...Array.from({ length: 30 }, (_, i) => ({
      text: `rpin-${i + 1}`,
      count: 1,
      lastUsedAt: 1000 + i,
      pinned: true,
      pinnedAt: 1000 + i,
    })),
    ...Array.from({ length: 100 }, (_, i) => ({
      text: `rreg-${i + 1}`,
      count: 1,
      lastUsedAt: 2000 + i,
    })),
  ];
  expect(
    history.applyRemoteEntries(
      fullRemoteItems.map((i) => i.text),
      history.getMutationVersion(),
      'v2-full',
      fullRemoteItems,
    ),
  ).toBe(true);
  const pinnedAtCap = history
    .getRankedMatches('')
    .filter((m) => m.section === 'pinned');
  expect(pinnedAtCap).toHaveLength(30);
  // All candidates must reach the final pinnedAt comparison, not a
  // remaining-room prefilter: off-1 is newer than every remote pin, so the
  // oldest remote pin gives way while the total stays at 30.
  expect(pinnedAtCap.map((m) => m.item.text)).toContain('off-1');
  expect(pinnedAtCap.map((m) => m.item.text)).not.toContain('rpin-1');
});

it('reads the primary history storage key only once per getRankedMatches call', () => {
  render('workspace-single-read');
  act(() => {
    history.push('alpha');
    history.push('beta');
  });
  const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
  history.getRankedMatches('');
  const historyReads = getItemSpy.mock.calls.filter(
    ([key]) => key === 'workspace-single-read',
  );
  expect(historyReads).toHaveLength(1);
});

it('does not resurrect legacy fallback history after removing the last scoped entry', () => {
  localStorage.setItem('legacy-global', JSON.stringify(['old-a', 'old-b']));
  localStorage.setItem(
    'legacy-global:meta',
    JSON.stringify({
      'old-a': { count: 2, lastUsedAt: 1000, pinned: true, pinnedAt: 1000 },
    }),
  );
  localStorage.setItem(
    'scoped-ws',
    JSON.stringify(['old-a', 'old-b', 'new-c']),
  );
  render('scoped-ws', 'legacy-global');

  act(() => {
    expect(history.remove('new-c')).toBe(true);
    expect(history.remove('old-b')).toBe(true);
    expect(history.remove('old-a')).toBe(true);
  });

  expect(history.getItems()).toEqual([]);
  expect(history.getRankedMatches('')).toEqual([]);
  expect(history.remove('old-a')).toBe(false);
});

it('keeps in-memory metadata consistent when localStorage throws only on :meta writes', () => {
  render('workspace-meta-quota');
  act(() => {
    history.push('pinned prompt');
    history.push('other prompt');
    history.setPinned('pinned prompt', true, 1000);
  });

  const origSetItem = Storage.prototype.setItem;
  const setItemSpy = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.endsWith(':meta')) {
        throw new Error('QuotaExceededError');
      }
      return origSetItem.call(this, key, value);
    });
  try {
    act(() => {
      expect(history.remove('pinned prompt')).toBe(true);
    });
    expect(history.getItems().map((item) => item.text)).toEqual([
      'other prompt',
    ]);
    expect(history.getRankedMatches('').map((m) => m.item.text)).toEqual([
      'other prompt',
    ]);
  } finally {
    setItemSpy.mockRestore();
  }
});

it('does not increment usage counts when push is called with recordUsage: false', () => {
  render('workspace-draft-preserve');
  act(() => {
    history.push('unsent draft', {
      keepLocalOnRemoteMiss: true,
      recordUsage: false,
    });
    history.push('unsent draft', {
      keepLocalOnRemoteMiss: true,
      recordUsage: false,
    });
  });
  expect(
    history.getItems().find((item) => item.text === 'unsent draft')?.count,
  ).toBe(1);
  expect(
    history.getRankedMatches('').map((m) => ({
      text: m.item.text,
      section: m.section,
    })),
  ).toEqual([{ text: 'unsent draft', section: 'recent' }]);
});

it('keeps locally deleted prompts suppressed by tombstone across subsequent remote snapshots until re-pushed', () => {
  render('workspace-tombstone', undefined, true);
  act(() => {
    history.push('delete me');
    history.push('keep me');
  });
  expect(
    history.applyRemoteEntries(
      ['delete me', 'keep me'],
      history.getMutationVersion(),
      'r1',
    ),
  ).toBe(false);

  act(() => {
    expect(history.remove('delete me')).toBe(true);
  });

  // Next remote snapshot still includes `delete me` (e.g. legacy daemon or failed DELETE).
  expect(
    history.applyRemoteEntries(
      ['delete me', 'keep me', 'from peer'],
      history.getMutationVersion(),
      'r2',
    ),
  ).toBe(true);
  expect(history.getItems().map((i) => i.text)).toEqual([
    'keep me',
    'from peer',
  ]);
  expect(
    JSON.parse(localStorage.getItem('workspace-tombstone:deleted')!),
  ).toEqual(['delete me']);

  // A snapshot that no longer carries the text confirms the deletion, so the
  // tombstone must retire instead of suppressing a peer's later re-send. The
  // visible entries are unchanged here, so the return value stays false.
  expect(
    history.applyRemoteEntries(
      ['keep me', 'from peer'],
      history.getMutationVersion(),
      'r3',
    ),
  ).toBe(false);
  expect(localStorage.getItem('workspace-tombstone:deleted')).toBeNull();
  expect(
    history.applyRemoteEntries(
      ['delete me', 'keep me', 'from peer'],
      history.getMutationVersion(),
      'r4',
    ),
  ).toBe(true);
  expect(history.getItems().map((i) => i.text)).toContain('delete me');

  // Re-pinning a deleted prompt also clears its tombstone.
  act(() => {
    expect(history.remove('delete me')).toBe(true);
  });
  expect(
    JSON.parse(localStorage.getItem('workspace-tombstone:deleted')!),
  ).toEqual(['delete me']);
  act(() => {
    expect(history.setPinned('delete me', true, 9000)).toBe(true);
  });
  expect(localStorage.getItem('workspace-tombstone:deleted')).toBeNull();
  // The re-pinned entry already matches the remote list, so the merge reports
  // no visible change; what matters is that the tombstone cleared and the
  // remote text is accepted back into the pinned section.
  expect(
    history.applyRemoteEntries(
      ['delete me', 'keep me', 'from peer'],
      history.getMutationVersion(),
      'r5',
    ),
  ).toBe(false);
  expect(
    history
      .getRankedMatches('')
      .filter((m) => m.section === 'pinned')
      .map((m) => m.item.text),
  ).toEqual(['delete me']);

  // A fresh local submission clears the tombstone.
  act(() => {
    expect(history.remove('delete me')).toBe(true);
  });
  act(() => {
    history.push('delete me');
  });
  expect(localStorage.getItem('workspace-tombstone:deleted')).toBeNull();
  expect(history.getItems().map((i) => i.text)).toContain('delete me');
});

it('keeps an unpinned entry alive at the 100-entry cap by protecting it from the prune pass', () => {
  const entries = Array.from({ length: 101 }, (_, i) => `e${i + 1}`);
  const meta: Record<string, { count: number; lastUsedAt: number }> = {};
  for (const [index, text] of entries.entries()) {
    meta[text] = { count: 1, lastUsedAt: index + 1 };
  }
  localStorage.setItem('workspace-unpin-cap', JSON.stringify(entries));
  localStorage.setItem('workspace-unpin-cap:meta', JSON.stringify(meta));
  render('workspace-unpin-cap');

  // Pinning the oldest entry exempts it from the regular cap: 100 regular + 1 pinned.
  act(() => {
    expect(history.setPinned('e1', true, 5000)).toBe(true);
  });
  expect(history.getItems()).toHaveLength(101);

  // Unpinning pushes regular usage back to 101, so one entry must be evicted —
  // and it must be the oldest *other* entry, not the one just unpinned.
  act(() => {
    expect(history.setPinned('e1', false, 6000)).toBe(true);
  });
  const texts = history.getItems().map((item) => item.text);
  expect(texts).toHaveLength(100);
  expect(texts).toContain('e1');
  expect(texts).not.toContain('e2');
  expect(history.getLastEntry()).toBe('e101');
});

it('places a prompt pinned while absent ahead of equally unstamped peers', () => {
  // A pre-meta v1 store has no `:meta` file: every peer reports recency 0, so
  // the >= tie-break cannot fall back to the newest tail like a strict > does.
  localStorage.setItem(
    'workspace-v1-absent-pin',
    JSON.stringify(['alpha', 'beta']),
  );
  render('workspace-v1-absent-pin');
  act(() => {
    expect(history.setPinned('never-sent', true, 1000)).toBe(true);
  });
  expect(history.getItems().map((item) => item.text)).toEqual([
    'never-sent',
    'alpha',
    'beta',
  ]);
  expect(history.getLastEntry()).toBe('beta');
});

it('places a prompt pinned while absent at the oldest end and demotes it in place', () => {
  render('workspace-unpin-recency');
  act(() => {
    history.push('older');
    history.push('newer');
  });
  act(() => {
    expect(history.setPinned('offline-pin', true, 1000)).toBe(true);
  });
  // A prompt with no recency of its own belongs at the oldest end, not the
  // newest tail: pinning must not make it the first ArrowUp recall.
  expect(history.getItems().map((item) => item.text)).toEqual([
    'offline-pin',
    'older',
    'newer',
  ]);
  expect(history.getLastEntry()).toBe('newer');

  act(() => {
    expect(history.setPinned('offline-pin', false, 2000)).toBe(true);
  });
  expect(history.getLastEntry()).toBe('newer');
  expect(history.getItems().map((item) => item.text)).toEqual([
    'offline-pin',
    'older',
    'newer',
  ]);
});

it('keeps the newest entry at the tail when pinning and unpinning it in an all-unstamped history', () => {
  // v1-style store: present entries carry no metadata at all.
  localStorage.setItem(
    'workspace-unpin-newest',
    JSON.stringify(['alpha', 'beta', 'gamma']),
  );
  render('workspace-unpin-newest');
  act(() => {
    expect(history.setPinned('gamma', true, 1000)).toBe(true);
  });
  act(() => {
    expect(history.setPinned('gamma', false, 2000)).toBe(true);
  });
  expect(history.getItems().map((item) => item.text)).toEqual([
    'alpha',
    'beta',
    'gamma',
  ]);
  expect(history.getLastEntry()).toBe('gamma');
});

it('counts the first genuine send of a never-stamped entry as 1 on the client too', () => {
  localStorage.setItem('workspace-count-clamp', JSON.stringify(['draft']));
  localStorage.setItem(
    'workspace-count-clamp:meta',
    JSON.stringify({ draft: { count: 1, lastUsedAt: 0 } }),
  );
  render('workspace-count-clamp');
  act(() => {
    history.push('draft');
  });
  expect(history.getItems().find((i) => i.text === 'draft')?.count).toBe(1);
  act(() => {
    history.push('draft');
  });
  expect(history.getItems().find((i) => i.text === 'draft')?.count).toBe(2);
});

it('increments an unstamped entry that already carries count above 1 on the client', () => {
  localStorage.setItem('workspace-count-high', JSON.stringify(['hot']));
  localStorage.setItem(
    'workspace-count-high:meta',
    JSON.stringify({ hot: { count: 3, lastUsedAt: 0 } }),
  );
  render('workspace-count-high');
  act(() => {
    history.push('hot');
  });
  expect(history.getItems().find((i) => i.text === 'hot')?.count).toBe(4);
});

it('evicts by frecency, not by insertion order, when an unpinned entry is protected', () => {
  const entries = Array.from({ length: 101 }, (_, i) => `e${i + 1}`);
  const meta: Record<string, { count: number; lastUsedAt: number }> = {};
  for (const [index, text] of entries.entries()) {
    meta[text] = { count: 1, lastUsedAt: index + 1 };
  }
  // e2 is second-oldest but heavily used: FIFO would drop it, frecency keeps it.
  meta['e2'] = { count: 40, lastUsedAt: 5000 };
  localStorage.setItem('workspace-unpin-cap-frecency', JSON.stringify(entries));
  localStorage.setItem(
    'workspace-unpin-cap-frecency:meta',
    JSON.stringify(meta),
  );
  render('workspace-unpin-cap-frecency');
  act(() => {
    expect(history.setPinned('e1', true, 5000)).toBe(true);
  });
  act(() => {
    expect(history.setPinned('e1', false, 6000)).toBe(true);
  });
  const texts = history.getItems().map((item) => item.text);
  expect(texts).toHaveLength(100);
  expect(texts).toContain('e1');
  expect(texts).toContain('e2');
  expect(texts).not.toContain('e3');
});

it('keeps a demoted entry ahead of equally unstamped peers instead of at the newest tail', () => {
  // Peers pushed through `history.push` are stamped with the real clock, so a
  // strictly-newer peer always exists and `>` resolves like `>=`. Seed the
  // all-unstamped population through storage to make the tie-break load-bearing.
  const entries = ['draft-a', 'draft-b'];
  const meta: Record<string, { count: number; lastUsedAt: number }> = {
    'draft-a': { count: 1, lastUsedAt: 0 },
    'draft-b': { count: 1, lastUsedAt: 0 },
  };
  localStorage.setItem('workspace-unpin-tie', JSON.stringify(entries));
  localStorage.setItem('workspace-unpin-tie:meta', JSON.stringify(meta));
  render('workspace-unpin-tie');

  act(() => {
    expect(history.setPinned('draft-a', true, 1000)).toBe(true);
  });
  act(() => {
    expect(history.setPinned('draft-a', false, 2000)).toBe(true);
  });
  expect(history.getItems().map((item) => item.text)).toEqual([
    'draft-a',
    'draft-b',
  ]);
  expect(history.getLastEntry()).toBe('draft-b');
});

it('keeps an optimistically pinned absent prompt at the oldest end after the PATCH snapshot arrives', () => {
  localStorage.setItem(
    'workspace-patch-order',
    JSON.stringify(['older', 'newer']),
  );
  render('workspace-patch-order', undefined, true);
  act(() => {
    expect(history.setPinned('fresh-pin', true, 100)).toBe(true);
  });
  expect(history.getItems().map((item) => item.text)).toEqual([
    'fresh-pin',
    'older',
    'newer',
  ]);

  let accepted = false;
  act(() => {
    accepted = history.applyRemoteEntries(
      ['fresh-pin'],
      history.getMutationVersion(),
      'r1',
      [
        {
          text: 'fresh-pin',
          count: 1,
          lastUsedAt: 0,
          pinned: true,
          pinnedAt: 100,
        },
      ],
    );
  });
  // The optimistic order already matches the authoritative snapshot, so the
  // merge reports no visible change; the order itself is the load-bearing check.
  expect(accepted).toBe(false);
  expect(history.getItems().map((item) => item.text)).toEqual([
    'fresh-pin',
    'older',
    'newer',
  ]);
  expect(history.getLastEntry()).toBe('newer');
});

it('preserves an existing v1 tail position when applying a remote pinned snapshot', () => {
  localStorage.setItem(
    'workspace-remote-v1-tail',
    JSON.stringify(['alpha', 'beta', 'gamma']),
  );
  render('workspace-remote-v1-tail', undefined, true);
  act(() => {
    expect(history.setPinned('gamma', true, 100)).toBe(true);
  });
  act(() => {
    history.applyRemoteEntries(
      ['alpha', 'beta', 'gamma'],
      history.getMutationVersion(),
      'r1',
      [{ text: 'gamma', count: 1, lastUsedAt: 0, pinned: true, pinnedAt: 100 }],
    );
  });
  expect(history.getItems().map((item) => item.text)).toEqual([
    'alpha',
    'beta',
    'gamma',
  ]);
  expect(history.getLastEntry()).toBe('gamma');
});

it('keeps a meta-only pinned entry as ordinary history when demoted', () => {
  localStorage.setItem('workspace-meta-only-pin', JSON.stringify([]));
  localStorage.setItem(
    'workspace-meta-only-pin:meta',
    JSON.stringify({
      fresh: { count: 7, lastUsedAt: 42, pinned: true, pinnedAt: 100 },
    }),
  );
  render('workspace-meta-only-pin');
  expect(history.getItems().map((item) => item.text)).toEqual(['fresh']);

  act(() => {
    expect(history.setPinned('fresh', false, 200)).toBe(true);
  });
  expect(history.getItems().map((item) => item.text)).toEqual(['fresh']);
  expect(history.getItems()[0]).toMatchObject({ count: 7, lastUsedAt: 42 });
  expect(
    JSON.parse(localStorage.getItem('workspace-meta-only-pin:meta')!).fresh,
  ).toEqual({ count: 7, lastUsedAt: 42 });
});

it('keeps a remote-only pin between its authoritative peers after a local-only prefix', () => {
  localStorage.setItem(
    'workspace-remote-pin-peers',
    JSON.stringify(['local-only']),
  );
  render('workspace-remote-pin-peers', undefined, true);
  act(() => {
    history.applyRemoteEntries(
      ['remote-before', 'remote-pin', 'remote-after'],
      history.getMutationVersion(),
      'r1',
      [
        { text: 'remote-before', count: 1, lastUsedAt: 1 },
        {
          text: 'remote-pin',
          count: 1,
          lastUsedAt: 2,
          pinned: true,
          pinnedAt: 100,
        },
        { text: 'remote-after', count: 1, lastUsedAt: 3 },
      ],
    );
  });
  expect(history.getItems().map((item) => item.text)).toEqual([
    'local-only',
    'remote-before',
    'remote-pin',
    'remote-after',
  ]);
});

it('enforces the 30-pin cap after merging local and remote pins', () => {
  pushInputHistoryEntry('workspace-merged-pin-cap', 'local-pin', undefined, 1);
  render('workspace-merged-pin-cap', undefined, true);
  act(() => {
    expect(history.setPinned('local-pin', true, 2)).toBe(true);
  });
  const remoteItems = Array.from({ length: 30 }, (_, index) => ({
    text: `remote-pin-${index}`,
    count: 1,
    lastUsedAt: 0,
    pinned: true,
    pinnedAt: 100 + index,
  }));
  act(() => {
    history.applyRemoteEntries(
      remoteItems.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      remoteItems,
    );
  });
  const pinnedTexts = history
    .getRankedMatches('')
    .filter((match) => match.section === 'pinned')
    .map((match) => match.item.text);
  expect(pinnedTexts).toHaveLength(30);
  expect(pinnedTexts).not.toContain('local-pin');
});

it('keeps a surviving remote pin in place when an older predecessor is deleted remotely', () => {
  render('workspace-delete-predecessor', undefined, true);
  const first = [
    { text: 'older', count: 1, lastUsedAt: 1 },
    { text: 'pin', count: 1, lastUsedAt: 2, pinned: true, pinnedAt: 100 },
    { text: 'peer', count: 1, lastUsedAt: 3 },
  ];
  act(() => {
    history.applyRemoteEntries(
      first.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      first,
    );
  });
  const second = first.slice(1);
  act(() => {
    history.applyRemoteEntries(
      second.map((item) => item.text),
      history.getMutationVersion(),
      'r2',
      second,
    );
  });
  expect(history.getItems().map((item) => item.text)).toEqual(['pin', 'peer']);
});

it('lets the newest local pin win the final cap comparison even when it fell outside the merge window', () => {
  const localItems = Array.from({ length: 100 }, (_, index) => ({
    text: `local-${index}`,
    count: 1,
    lastUsedAt: 0,
    ...(index === 0 ? { pinned: true, pinnedAt: 10000 } : {}),
  }));
  localStorage.setItem(
    'workspace-newest-rescue-pin',
    JSON.stringify(localItems.map((item) => item.text)),
  );
  localStorage.setItem(
    'workspace-newest-rescue-pin:meta',
    JSON.stringify(
      Object.fromEntries(localItems.map((item) => [item.text, item])),
    ),
  );
  render('workspace-newest-rescue-pin', undefined, true);
  const remoteItems = [
    ...Array.from({ length: 30 }, (_, index) => ({
      text: `remote-pin-${index}`,
      count: 1,
      lastUsedAt: 0,
      pinned: true,
      pinnedAt: 100 + index,
    })),
    ...Array.from({ length: 70 }, (_, index) => ({
      text: `remote-regular-${index}`,
      count: 1,
      lastUsedAt: 1000 + index,
    })),
  ];
  act(() => {
    history.applyRemoteEntries(
      remoteItems.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      remoteItems,
    );
  });
  const pinnedTexts = history
    .getRankedMatches('')
    .filter((match) => match.section === 'pinned')
    .map((match) => match.item.text);
  expect(pinnedTexts).toHaveLength(30);
  expect(pinnedTexts).toContain('local-0');
  expect(pinnedTexts).not.toContain('remote-pin-0');
});

it('does not roll a pin behind a successor that another client just reused', () => {
  const key = 'workspace-reused-successor';
  render(key, undefined, true);
  const first = [
    { text: 'pin', count: 1, lastUsedAt: 1, pinned: true, pinnedAt: 100 },
    { text: 'reused', count: 1, lastUsedAt: 2 },
    { text: 'tail', count: 1, lastUsedAt: 3 },
  ];
  act(() => {
    history.applyRemoteEntries(
      first.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      first,
    );
  });
  const second = [
    first[0]!,
    first[2]!,
    { text: 'reused', count: 2, lastUsedAt: 4 },
  ];
  act(() => {
    history.applyRemoteEntries(
      second.map((item) => item.text),
      history.getMutationVersion(),
      'r2',
      second,
    );
  });
  expect(history.getItems().map((item) => item.text)).toEqual([
    'pin',
    'tail',
    'reused',
  ]);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
    'pin',
    'tail',
    'reused',
  ]);
});

it.each([false, true])(
  'honours a reused pin predecessor from the authoritative snapshot (variant pinAtChanged=%s)',
  (pinAtChanged) => {
    const key = `workspace-reused-predecessor-${pinAtChanged}`;
    render(key, undefined, true);
    const first = [
      { text: 'reused', count: 1, lastUsedAt: 1000 },
      { text: 'pin', count: 1, lastUsedAt: 2000, pinned: true, pinnedAt: 3000 },
    ];
    act(() => {
      history.applyRemoteEntries(
        first.map((item) => item.text),
        history.getMutationVersion(),
        'r1',
        first,
      );
    });
    const second = [
      pinAtChanged ? { ...first[1]!, pinnedAt: 5000 } : first[1]!,
      { text: 'reused', count: 2, lastUsedAt: 4000 },
    ];
    act(() => {
      history.applyRemoteEntries(
        second.map((item) => item.text),
        history.getMutationVersion(),
        'r2',
        second,
      );
    });
    expect(history.getItems().map((item) => item.text)).toEqual([
      'pin',
      'reused',
    ]);
  },
);

it('does not move a pin after a new remote successor when every local peer vanished', () => {
  render('workspace-no-local-anchor', undefined, true);
  const first = [
    { text: 'older', count: 1, lastUsedAt: 1 },
    { text: 'pin', count: 1, lastUsedAt: 2, pinned: true, pinnedAt: 100 },
    { text: 'old-tail', count: 1, lastUsedAt: 3 },
  ];
  act(() => {
    history.applyRemoteEntries(
      first.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      first,
    );
  });
  act(() => {
    history.applyRemoteEntries(
      ['pin', 'new'],
      history.getMutationVersion(),
      'r2',
      [first[1]!, { text: 'new', count: 1, lastUsedAt: 4 }],
    );
  });
  expect(history.getItems().map((item) => item.text)).toEqual(['pin', 'new']);
});

it('retains 100 regular + 30 pinned items when pins occupy the remote tail', () => {
  render('workspace-full-mixed-tail-window', undefined, true);
  const regular = Array.from({ length: 100 }, (_, i) => ({
    text: `r${i}`,
    count: 1,
    lastUsedAt: 1000 + i,
  }));
  const pins = Array.from({ length: 30 }, (_, i) => ({
    text: `p${i}`,
    count: 1,
    lastUsedAt: 2000 + i,
    pinned: true,
    pinnedAt: 3000 + i,
  }));
  const items = [...regular, ...pins];
  act(() => {
    history.applyRemoteEntries(
      items.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      items,
    );
  });
  const texts = history.getItems().map((item) => item.text);
  expect(texts).toHaveLength(130);
  expect(texts).toContain('r0');
  expect(
    history.getRankedMatches('').filter((m) => m.section === 'pinned'),
  ).toHaveLength(30);
});

it('does not confirm pending usage merely because an unrelated entry advanced the revision', () => {
  render('workspace-unrelated-revision', undefined, true);
  const first = [
    { text: 'pin', count: 1, lastUsedAt: 100, pinned: true, pinnedAt: 500 },
    { text: 'tail', count: 1, lastUsedAt: 200 },
  ];
  act(() => {
    history.applyRemoteEntries(
      first.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      first,
    );
  });
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  act(() => {
    history.push('pin');
  });
  const staleAdvanced = [
    ...first,
    { text: 'unrelated', count: 1, lastUsedAt: 1100 },
  ];
  act(() => {
    history.applyRemoteEntries(
      staleAdvanced.map((item) => item.text),
      history.getMutationVersion(),
      'r2',
      staleAdvanced,
    );
  });
  expect(history.getItems().find((item) => item.text === 'pin')).toMatchObject({
    count: 2,
    lastUsedAt: 1000,
  });
  expect(history.getLastEntry()).toBe('pin');
});

it('retains an old frequent remote entry while its frecency remains competitive', () => {
  localStorage.setItem(
    'workspace-old-hot-remote',
    JSON.stringify(['local-only']),
  );
  localStorage.setItem(
    'workspace-old-hot-remote:meta',
    JSON.stringify({ 'local-only': { count: 100, lastUsedAt: 1 } }),
  );
  render('workspace-old-hot-remote', undefined, true);
  const remoteItems = [
    { text: 'hot', count: 100, lastUsedAt: 1 },
    ...Array.from({ length: 99 }, (_, i) => ({
      text: `r${i}`,
      count: 1,
      lastUsedAt: i + 2,
    })),
  ];
  act(() => {
    history.applyRemoteEntries(
      remoteItems.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      remoteItems,
    );
  });
  const items = history.getItems();
  const texts = items.map((item) => item.text);
  // The original window dropped the old remote hot entry entirely. Preserve it
  // without mistaking the equal-score original-index tiebreak for an r0 rule.
  expect(items).toHaveLength(100);
  expect(texts).toContain('hot');
  expect(items.find((item) => item.text === 'hot')?.count).toBe(100);
});

it('keeps a pending reuse when equal usage replays its already-seen revision', () => {
  const key = 'workspace-pending-reuse-revision';
  render(key, undefined, true);
  const first = [
    { text: 'pin', count: 1, lastUsedAt: 100, pinned: true, pinnedAt: 500 },
    { text: 'tail', count: 1, lastUsedAt: 200 },
  ];
  act(() => {
    history.applyRemoteEntries(
      first.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      first,
    );
  });
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  act(() => {
    history.push('pin');
  });
  expect(history.getItems().find((item) => item.text === 'pin')).toMatchObject({
    count: 2,
    lastUsedAt: 1000,
  });
  const caughtUp = [first[1]!, { ...first[0]!, count: 2, lastUsedAt: 1000 }];
  act(() => {
    history.applyRemoteEntries(
      caughtUp.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      caughtUp,
    );
  });
  expect(history.getItems().find((item) => item.text === 'pin')).toMatchObject({
    count: 2,
    lastUsedAt: 1000,
  });
  expect(history.getLastEntry()).toBe('pin');
  expect(
    JSON.parse(localStorage.getItem(`${key}:pending-remote`)!).map(
      (entry: { text: string }) => entry.text,
    ),
  ).toEqual(['pin']);

  const advanced = caughtUp;
  act(() => {
    history.applyRemoteEntries(
      advanced.map((item) => item.text),
      history.getMutationVersion(),
      'r2',
      advanced,
    );
  });
  expect(history.getLastEntry()).toBe('pin');
  expect(JSON.parse(localStorage.getItem(`${key}:pending-remote`)!)).toEqual(
    [],
  );
});

it.each([0, 50])(
  'preserves 100 ordinary items plus a local pin regardless of pin position (%s)',
  (pinIndex) => {
    const key = `workspace-local-pin-window-${pinIndex}`;
    const texts = Array.from({ length: 100 }, (_, index) => `local-${index}`);
    localStorage.setItem(key, JSON.stringify(texts));
    localStorage.setItem(`${key}:remote-source`, '[]');
    localStorage.setItem(
      `${key}:meta`,
      JSON.stringify({
        [`local-${pinIndex}`]: {
          count: 1,
          lastUsedAt: 0,
          pinned: true,
          pinnedAt: 1,
        },
      }),
    );
    render(key, undefined, true);
    act(() => {
      history.applyRemoteEntries(
        ['remote'],
        history.getMutationVersion(),
        'r1',
      );
    });
    expect(history.getItems()).toHaveLength(101);
    expect(history.getItems().map((item) => item.text)).toContain('local-0');
    expect(history.getItems().map((item) => item.text)).toContain('remote');
  },
);

it('settles preservation when a newer snapshot contains its non-counting metadata', () => {
  const key = 'workspace-draft-revision-confirmation';
  render(key, undefined, true);
  const first = [
    { text: 'alpha', count: 2, lastUsedAt: 100 },
    { text: 'beta', count: 1, lastUsedAt: 200 },
  ];
  act(() => {
    history.applyRemoteEntries(
      first.map((item) => item.text),
      history.getMutationVersion(),
      'r1',
      first,
    );
  });
  act(() => {
    history.push('alpha', { recordUsage: false });
  });
  const staleAdvanced = [
    ...first,
    { text: 'gamma', count: 1, lastUsedAt: 300 },
  ];
  act(() => {
    history.applyRemoteEntries(
      staleAdvanced.map((item) => item.text),
      history.getMutationVersion(),
      'r2',
      staleAdvanced,
    );
  });
  expect(
    JSON.parse(localStorage.getItem(`${key}:pending-remote`)!),
  ).toHaveLength(0);
  expect(
    history.getItems().find((item) => item.text === 'alpha'),
  ).toMatchObject({
    count: 2,
    lastUsedAt: 100,
  });
  expect(history.getLastEntry()).toBe('gamma');
});

it('retries a previously unsaved metadata write even when the remote snapshot is unchanged', () => {
  const key = 'workspace-unchanged-unsaved-meta';
  localStorage.setItem(key, JSON.stringify(['alpha']));
  const metaKey = `${key}:meta`;
  const originalSetItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(
    function (storageKey, value) {
      if (storageKey === metaKey) throw new Error('quota metadata only');
      return originalSetItem.call(this, storageKey, value);
    },
  );
  render(key, undefined, true);
  act(() => {
    expect(history.setPinned('alpha', true, 100)).toBe(true);
  });
  vi.restoreAllMocks();
  expect(localStorage.getItem(metaKey)).toBeNull();

  let accepted: boolean | undefined;
  act(() => {
    accepted = history.applyRemoteEntries(
      ['alpha'],
      history.getMutationVersion(),
      'r1',
    );
  });
  expect(accepted).toBe(true);
  expect(JSON.parse(localStorage.getItem(metaKey)!)).toMatchObject({
    alpha: { pinned: true, pinnedAt: 100 },
  });
});

it('does not evict the oldest ordinary item before a local pin gets its own cap budget', () => {
  const key = 'workspace-local-pin-101';
  const entries = Array.from({ length: 101 }, (_, i) => `e${i}`);
  const meta = { e99: { count: 1, lastUsedAt: 0, pinned: true, pinnedAt: 1 } };
  localStorage.setItem(key, JSON.stringify(entries));
  localStorage.setItem(`${key}:meta`, JSON.stringify(meta));
  localStorage.setItem(`${key}:remote-source`, '[]');
  render(key, undefined, true);

  let changed: boolean | undefined;
  act(() => {
    changed = history.applyRemoteEntries(
      [],
      history.getMutationVersion(),
      'r-empty',
      [],
    );
  });
  expect(changed).toBe(false);
  expect(history.getItems()).toHaveLength(101);
  expect(history.getItems().map((item) => item.text)).toContain('e0');
});
