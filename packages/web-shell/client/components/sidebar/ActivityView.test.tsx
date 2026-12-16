// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ActivityView,
  useActivityOperations,
  type ActivityViewProps,
} from './ActivityView';
import { ACTIVITY_MESSAGES_EN } from './activity-messages';
import { ActivityPreviewTooLargeError } from './activity-preview';
import type { ActivityEntry } from './activity-model';
import { installSidebarDomShims } from '../../test/sidebarHarness';

vi.mock('../../i18n', () => ({
  useI18n: () => ({
    language: 'en',
    t: (key: string, vars?: Record<string, string | number>) => {
      const message =
        ACTIVITY_MESSAGES_EN[key] ??
        (key === 'sidebar.untitledSession' ? 'Untitled session' : undefined);
      return typeof message === 'function' ? message(vars) : (message ?? key);
    },
  }),
}));

const stamp = '2026-10-31T12:00:00.000Z';
const makeEntry = (key: string): ActivityEntry => ({
  key,
  unread: true,
  session: {
    sessionId: key,
    workspaceCwd: '/project',
    displayName: `Chat ${key}`,
    updatedAt: stamp,
  },
});
let container: HTMLDivElement;
let root: Root;
let props: Omit<ActivityViewProps, 'operations'>;
const openSession = vi.fn();
const settle = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (element) =>
      element.textContent === text ||
      element.getAttribute('aria-label') === text,
  )!;
const click = async (text: string) => {
  await act(async () => {
    button(text).click();
  });
};
const menu = async () => {
  await act(async () => {
    button('Activity options').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
};
const menuClick = async (text: string) => {
  await menu();
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
  ].find((element) => element.textContent === text)!;
  expect(item).toBeDefined();
  await act(async () => {
    item.click();
  });
};
function ActivityHarness({
  visible,
  scope,
}: {
  visible: boolean;
  scope: string;
}) {
  const operations = useActivityOperations(scope);
  return visible ? <ActivityView {...props} operations={operations} /> : null;
}
const render = async (visible = true, scope = 'workspace') => {
  await act(async () => {
    root.render(<ActivityHarness visible={visible} scope={scope} />);
  });
};

beforeEach(() => {
  openSession.mockReset();
  installSidebarDomShims();
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  props = {
    entries: [makeEntry('a'), makeEntry('b')],
    loading: false,
    unavailable: false,
    hasMore: false,
    onLoadMore: vi.fn(),
    onRetry: vi.fn(),
    renderSession: vi.fn((entry: ActivityEntry, preview?: string) => (
      <button
        type="button"
        data-shared-session
        onClick={() => openSession(entry)}
      >
        {entry.session.displayName}
        {preview && <span>{preview}</span>}
      </button>
    )),
    onMarkRead: vi.fn().mockResolvedValue(undefined),
    onArchive: vi.fn().mockResolvedValue({ succeeded: [], failed: 0 }),
    onUndo: vi.fn().mockResolvedValue({ succeeded: [], failed: 0 }),
    loadPreview: vi.fn().mockResolvedValue('Assistant preview'),
    canArchive: true,
    pinnedExpanded: true,
    onPinnedExpandedChange: vi.fn(),
  };
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
});

describe('ActivityView', () => {
  it('refreshes preview on transcript changes without moving turn recency', async () => {
    const entry = makeEntry('a');
    entry.session.recencyAt = stamp;
    props.entries = [entry];
    await render();
    await settle();
    expect(props.loadPreview).toHaveBeenCalledTimes(1);
    props.entries = [
      {
        ...entry,
        session: { ...entry.session, updatedAt: '2026-10-31T12:01:00.000Z' },
      },
    ];
    await render();
    await settle();
    expect(props.loadPreview).toHaveBeenCalledTimes(2);
    expect(props.loadPreview).toHaveBeenLastCalledWith(props.entries[0]);
  });

  it.each([false, true])(
    'retains archive progress and undo across closing the view (reopen before completion: %s)',
    async (reopenBeforeCompletion) => {
      const archived = props.entries[0];
      let finishArchive!: (value: {
        succeeded: ActivityEntry[];
        failed: number;
      }) => void;
      props.onArchive = vi.fn(
        () =>
          new Promise((resolve) => {
            finishArchive = resolve;
          }),
      );
      let finishUndo!: (value: {
        succeeded: ActivityEntry[];
        failed: number;
      }) => void;
      props.onUndo = vi.fn(
        () =>
          new Promise((resolve) => {
            finishUndo = resolve;
          }),
      );
      await render();
      await menuClick('Archive chats');
      await click('Archive');
      await render(false);
      expect(container.querySelector('[data-web-shell-activity]')).toBeNull();
      if (reopenBeforeCompletion) {
        await render();
        await menu();
        const archive = [
          ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ].find((item) => item.textContent === 'Archive chats')!;
        expect(archive.getAttribute('data-disabled')).not.toBeNull();
        await act(async () => {
          archive
            .closest('[role="menu"]')!
            .dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            );
        });
      }
      props.entries = props.entries.filter(
        (entry) => entry.key !== archived.key,
      );
      await act(async () =>
        finishArchive({ succeeded: [archived], failed: 1 }),
      );
      await render();
      expect(container.textContent).toContain('1 succeeded · 1 failed');
      expect(container.querySelector('[data-activity-key="a"]')).toBeNull();
      await click('Undo');
      expect(props.onUndo).toHaveBeenCalledWith([archived]);
      await render(false);
      props.entries = [archived, ...props.entries];
      await act(async () => finishUndo({ succeeded: [archived], failed: 0 }));
      await render();
      expect(button('Undo')).toBeUndefined();
      expect(container.textContent).toContain('1 succeeded · 0 failed');
      expect(container.querySelector('[data-activity-key="a"]')).not.toBeNull();
    },
  );

  it('discards pending operation results when the workspace scope changes', async () => {
    let finishArchive!: (value: {
      succeeded: ActivityEntry[];
      failed: number;
    }) => void;
    props.onArchive = vi.fn(
      () =>
        new Promise((resolve) => {
          finishArchive = resolve;
        }),
    );
    await render();
    await menuClick('Archive chats');
    await click('Archive');
    await render(false, 'another-workspace');
    await render();
    await act(async () =>
      finishArchive({ succeeded: [props.entries[0]], failed: 0 }),
    );
    expect(button('Undo')).toBeUndefined();
    expect(container.textContent).not.toContain('succeeded');
    expect(container.querySelector('[data-activity-key="a"]')).not.toBeNull();
  });

  it('anchors its only options menu to the first enabled section without a fixed title', async () => {
    props.entries = [
      makeEntry('priority'),
      {
        ...makeEntry('pin'),
        session: { ...makeEntry('pin').session, isPinned: true },
      },
      {
        ...makeEntry('recent'),
        unread: false,
        session: {
          ...makeEntry('recent').session,
          updatedAt: new Date().toISOString(),
        },
      },
    ];
    await render();
    const anchor = () =>
      button('Activity options')
        .closest('[data-activity-section]')
        ?.getAttribute('data-activity-section');
    expect(container.querySelector('h2')).toBeNull();
    expect(anchor()).toBe('priority');
    await menuClick('Pinned');
    await menuClick('Priority section');
    expect(anchor()).toBe('pinned');
    await menuClick('Pinned');
    expect(anchor()).toBe('recent');
    expect(
      container.querySelectorAll('button[aria-label="Activity options"]'),
    ).toHaveLength(1);
    props.entries = [];
    await render();
    expect(
      button('Activity options').closest('[data-activity-section]')
        ?.textContent,
    ).toContain('Today');
    await menu();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it('does not spend the row budget or load previews for collapsed pinned rows', async () => {
    localStorage.setItem(
      'qwen-code-activity-options-v1',
      JSON.stringify({ priority: false, pinned: true, scheduled: false }),
    );
    props.pinnedExpanded = false;
    props.entries = [
      ...Array.from({ length: 12 }, (_, i) => ({
        ...makeEntry(`pin-${i}`),
        unread: false,
        session: { ...makeEntry(`pin-${i}`).session, isPinned: true },
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        ...makeEntry(`recent-${i}`),
        unread: false,
        session: {
          ...makeEntry(`recent-${i}`).session,
          updatedAt: new Date().toISOString(),
        },
      })),
    ];
    await render();
    expect(button('Pinned').getAttribute('aria-expanded')).toBe('false');
    expect(
      container
        .querySelector('[data-activity-section="pinned"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(0);
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(10);
    expect(props.loadPreview).toHaveBeenCalledTimes(10);
    expect(
      vi
        .mocked(props.loadPreview)
        .mock.calls.every(([entry]) => entry.key.startsWith('recent-')),
    ).toBe(true);
    await click('Show more');
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(12);
    expect(button('Show more')).toBeUndefined();
    await click('Pinned');
    expect(props.onPinnedExpandedChange).toHaveBeenCalledWith(true);
    props.pinnedExpanded = true;
    await render();
    expect(
      container
        .querySelector('[data-activity-section="pinned"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(12);
  });

  it('folds priority without hiding its menu or consuming recent rows budget', async () => {
    props.entries = [
      ...Array.from({ length: 12 }, (_, i) => makeEntry(`priority-${i}`)),
      ...Array.from({ length: 12 }, (_, i) => ({
        ...makeEntry(`recent-${i}`),
        unread: false,
        session: {
          ...makeEntry(`recent-${i}`).session,
          updatedAt: new Date().toISOString(),
        },
      })),
    ];
    await render();
    await click('Priority');
    expect(button('Priority').getAttribute('aria-expanded')).toBe('false');
    expect(
      button('Activity options')
        .closest('[data-activity-section]')
        ?.getAttribute('data-activity-section'),
    ).toBe('priority');
    expect(
      container
        .querySelector('[data-activity-section="priority"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(0);
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(10);
    expect(
      vi
        .mocked(props.loadPreview)
        .mock.calls.slice(10)
        .every(([entry]) => entry.key.startsWith('recent-')),
    ).toBe(true);
    await click('Priority');
    expect(button('Priority').getAttribute('aria-expanded')).toBe('true');
    expect(
      container
        .querySelector('[data-activity-section="priority"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(10);
  });

  it('offers a keyboard-accessible icon reset in the Display header', async () => {
    await render();
    await menu();
    expect(
      document.querySelector('[aria-label="Reset display options"]'),
    ).toBeNull();
    await act(async () => {
      document
        .querySelector('[role="menu"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await menuClick('Pinned');
    await menuClick('Scheduled tasks');
    await menuClick('Priority section');
    await menu();
    const reset = document.querySelector<HTMLElement>(
      '[role="menuitem"][aria-label="Reset display options"]',
    )!;
    expect(reset).not.toBeNull();
    expect(reset.textContent).toBe('');
    expect(reset.parentElement?.textContent).toContain('Display');
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].some(
        (item) => item.textContent === 'Reset display options',
      ),
    ).toBe(false);
    await act(async () => {
      reset.focus();
      reset.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const checks = [...document.querySelectorAll('[role="menuitemcheckbox"]')];
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.activeElement).toBe(checks[0]);
    expect(
      document.querySelector('[aria-label="Reset display options"]'),
    ).toBeNull();
    expect(
      checks.map((item) => [
        item.textContent,
        item.getAttribute('aria-checked'),
      ]),
    ).toEqual([
      ['Priority section', 'true'],
      ['Pinned', 'false'],
      ['Scheduled tasks', 'false'],
    ]);
  });

  it('loads only the shared visible budget and delegates rows and previews to the shared renderer', async () => {
    props.entries = Array.from({ length: 12 }, (_, i) =>
      makeEntry(String(i).padStart(2, '0')),
    );
    await render();
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(10);
    expect(props.loadPreview).toHaveBeenCalledTimes(10);
    const row = container.querySelector<HTMLButtonElement>(
      '[data-activity-key="00"] button',
    )!;
    expect(row.type).toBe('button');
    await act(async () => row.click());
    expect(openSession).toHaveBeenCalledWith(props.entries[0]);
    expect(props.renderSession).toHaveBeenCalledWith(
      props.entries[0],
      'Assistant preview',
    );
    await click('Show more');
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(12);
    expect(props.loadPreview).toHaveBeenCalledTimes(12);
  });

  it('keeps read rows in the snapshot but clears them explicitly', async () => {
    await render();
    await menuClick('Mark all as read');
    expect(props.onMarkRead).toHaveBeenCalledWith(props.entries);
    props.entries = props.entries.map((entry) => ({
      ...entry,
      unread: false,
    }));
    await render();
    expect(
      container
        .querySelector('[data-activity-section="priority"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(2);
    await menuClick('Clear read chats');
    expect(
      container
        .querySelector('[data-activity-section="priority"]')
        ?.querySelectorAll('[data-activity-key]'),
    ).toHaveLength(0);
  });

  it('reports partial archive failure and undoes only successful entries', async () => {
    props.onArchive = vi
      .fn()
      .mockResolvedValue({ succeeded: [props.entries[0]], failed: 1 });
    props.onUndo = vi
      .fn()
      .mockResolvedValue({ succeeded: [props.entries[0]], failed: 0 });
    await render();
    await menuClick('Archive chats');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Recent and separately pinned conversations are not included.',
    );
    await click('Archive');
    expect(props.onArchive).toHaveBeenCalledWith(props.entries);
    expect(container.textContent).toContain('1 succeeded · 1 failed');
    expect(container.querySelector('[data-activity-key="a"]')).toBeNull();
    expect(container.querySelector('[data-activity-key="b"]')).not.toBeNull();
    await click('Undo');
    expect(props.onUndo).toHaveBeenCalledWith([props.entries[0]]);
    expect(
      [...container.querySelectorAll('[data-activity-key]')].map((row) =>
        row.getAttribute('data-activity-key'),
      ),
    ).toEqual(['a', 'b']);
  });

  it('warns that background-only work will stop when archiving', async () => {
    // Nothing else about this entry is busy: no turn, and the daemon grades it
    // idle, so only the background flag can produce the warning and the
    // stop-and-archive label.
    const base = makeEntry('a');
    props.entries = [
      {
        ...base,
        session: {
          ...base.session,
          hasRunningBackgroundTasks: true,
          activeWorkState: 'idle',
        },
      },
    ];
    await render();
    await menuClick('Archive chats');
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(
      'Running work in these conversations will stop.',
    );
    expect(dialog?.textContent).toContain('Stop and archive');
  });

  it('skips detached-running rows from a mixed bulk archive and names them', async () => {
    // Archiving cannot stop a shell owned by a previous runtime, so the row
    // is excluded exactly like the sidebar's canArchiveSession blocks it,
    // while the rest of the batch still archives. The stop-work copy is
    // scoped to the submitted rows: the detached row alone must not produce
    // "Stop and archive" (R1-1).
    const orphan = makeEntry('orphan');
    const attached = makeEntry('attached');
    props.entries = [
      {
        ...orphan,
        session: {
          ...orphan.session,
          detachedBackgroundWork: 'running',
        },
      },
      {
        ...attached,
        session: {
          ...attached.session,
          hasRunningBackgroundTasks: true,
          activeWorkState: 'idle',
        },
      },
    ];
    await render();
    await menuClick('Archive chats');
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Skipped — detached background');
    expect(dialog?.textContent).toContain('Chat orphan');
    expect(dialog?.textContent).toContain('Stop and archive');
    await click('Stop and archive');
    expect(props.onArchive).toHaveBeenCalledTimes(1);
    expect(props.onArchive).toHaveBeenCalledWith([props.entries[1]]);
  });

  it('drops a row that settles into detached-running after the dialog opened', async () => {
    // The dialog stores only the selected keys, so a catalog refresh between
    // open and confirm must re-resolve them: the row that settled into a
    // detached-running shell is skipped, the rest still archives, and the
    // stop-work copy follows the submitted rows (R1-8).
    const orphan = makeEntry('orphan');
    const attached = makeEntry('attached');
    props.entries = [
      { ...orphan, session: { ...orphan.session, activeWorkState: 'idle' } },
      {
        ...attached,
        session: {
          ...attached.session,
          hasRunningBackgroundTasks: true,
          activeWorkState: 'idle',
        },
      },
    ];
    await render();
    await menuClick('Archive chats');
    props.entries = [
      {
        ...orphan,
        session: { ...orphan.session, detachedBackgroundWork: 'running' },
      },
      {
        ...attached,
        session: {
          ...attached.session,
          hasRunningBackgroundTasks: true,
          activeWorkState: 'idle',
        },
      },
    ];
    await render();
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Skipped — detached background');
    expect(dialog?.textContent).toContain('Chat orphan');
    expect(dialog?.textContent).toContain('Stop and archive');
    await click('Stop and archive');
    expect(props.onArchive).toHaveBeenCalledTimes(1);
    expect(props.onArchive).toHaveBeenCalledWith([props.entries[1]]);
  });

  it('drops selected rows that left the catalog before confirm', async () => {
    const orphan = makeEntry('orphan');
    props.entries = [orphan];
    await render();
    await menuClick('Archive chats');
    props.entries = [];
    await render();
    // Every paragraph of the body resolves from the target sets, so the
    // all-gone state must still explain itself instead of rendering a bare
    // title with a permanently disabled button (R2-2).
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('no longer in the list');
    const confirm = button('Archive');
    expect(confirm.disabled).toBe(true);
    await act(async () => confirm.click());
    expect(props.onArchive).not.toHaveBeenCalled();
  });

  it('names a skipped untitled session the way the sidebar labels it', async () => {
    // The skipped-rows notice falls back the way the sidebar labels rows
    // (trimmed displayName, untitled label, id prefix); a raw optional
    // displayName would name the conversation by an empty string (R2-3).
    const orphan = makeEntry('sid12345678');
    props.entries = [
      {
        ...orphan,
        session: {
          ...orphan.session,
          displayName: undefined,
          detachedBackgroundWork: 'running',
        },
      },
    ];
    await render();
    await menuClick('Archive chats');
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Skipped — detached background');
    expect(dialog?.textContent).toContain('Untitled session');
    expect(dialog?.textContent).not.toContain(': .');
  });

  it('disables the bulk archive when every candidate has detached work', async () => {
    const orphan = makeEntry('orphan');
    props.entries = [
      {
        ...orphan,
        session: {
          ...orphan.session,
          detachedBackgroundWork: 'running',
        },
      },
    ];
    await render();
    await menuClick('Archive chats');
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Skipped — detached background');
    const confirm = button('Archive');
    expect(confirm.disabled).toBe(true);
    await act(async () => confirm.click());
    expect(props.onArchive).not.toHaveBeenCalled();
  });

  it('excludes separate pinned and recent sections from bulk operations', async () => {
    const recentStamp = new Date().toISOString();
    props.entries = [
      makeEntry('priority'),
      {
        ...makeEntry('pin'),
        session: { ...makeEntry('pin').session, isPinned: true },
      },
      {
        ...makeEntry('recent'),
        unread: false,
        session: {
          ...makeEntry('recent').session,
          updatedAt: recentStamp,
        },
      },
    ];
    await render();
    await menuClick('Pinned');
    expect(
      container.querySelector('[data-activity-section="pinned"]')?.textContent,
    ).toContain('Chat pin');
    expect(
      container.querySelector('[data-activity-section="recent"]')?.textContent,
    ).toContain('Chat recent');
    await menuClick('Mark all as read');
    expect(props.onMarkRead).toHaveBeenCalledWith([props.entries[0]]);
    await menuClick('Archive chats');
    await click('Archive');
    expect(props.onArchive).toHaveBeenCalledWith([props.entries[0]]);
  });

  it('restores the original position before the catalog sees an undo', async () => {
    const original = props.entries;
    props.onArchive = vi.fn().mockResolvedValue({
      succeeded: [original[0]],
      failed: 1,
    });
    props.onUndo = vi.fn().mockResolvedValue({
      succeeded: [original[0]],
      failed: 0,
    });
    await render();
    await menuClick('Archive chats');
    await click('Archive');
    props.entries = [original[1]];
    await render();
    await click('Undo');
    expect(
      [...container.querySelectorAll('[data-activity-key]')].map((row) =>
        row.getAttribute('data-activity-key'),
      ),
    ).toEqual(['a', 'b']);
    props.entries = [...original];
    await render();
    props.entries = [original[1]];
    await render();
    expect(container.querySelector('[data-activity-key="a"]')).toBeNull();
  });

  it('preserves rows after rejected bulk actions and exposes retry for previews', async () => {
    props.onArchive = vi.fn().mockRejectedValue(new Error('offline'));
    props.loadPreview = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue('Recovered');
    await render();
    expect(container.textContent).toContain('Preview unavailable');
    await click('Preview unavailable · Retry preview');
    expect(container.textContent).not.toContain('Preview unavailable');
    await menuClick('Archive chats');
    await click('Archive');
    expect(container.textContent).toContain('The action failed.');
    expect(container.querySelectorAll('[data-activity-key]')).toHaveLength(2);
  });

  it('shows a non-retryable state when the transcript is too large to preview', async () => {
    props.loadPreview = vi
      .fn()
      .mockRejectedValue(new ActivityPreviewTooLargeError());
    await render();
    expect(container.textContent).toContain(
      'Preview unavailable: transcript too large',
    );
    expect(container.textContent).not.toContain('Retry preview');
    expect(container.querySelector('button[class*="retry"]')).toBeNull();
  });

  it('distinguishes partial failure and loading from an empty queue', async () => {
    props.entries = [];
    props.unavailable = true;
    await render();
    expect(container.textContent).toContain(
      'Some conversations are unavailable.',
    );
    expect(container.textContent).not.toContain(
      'No conversations need attention.',
    );
    await click('Retry');
    expect(props.onRetry).toHaveBeenCalledOnce();
    props.unavailable = false;
    props.loading = true;
    await render();
    expect(container.textContent).toContain('Checking conversations');
    props.loading = false;
    await render();
    expect(container.textContent).toContain('No conversations need attention.');
  });

  it('does not apply a stale preview after the row changes', async () => {
    let finish: (value: string) => void = () => {};
    props.loadPreview = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue('New preview');
    props.entries = [makeEntry('a')];
    await render();
    props.entries = [
      {
        ...props.entries[0],
        session: {
          ...props.entries[0].session,
          updatedAt: '2026-11-01T00:00:00Z',
        },
      },
    ];
    await render();
    await act(async () => finish('Stale preview'));
    await settle();
    expect(container.textContent).toContain('New preview');
    expect(container.textContent).not.toContain('Stale preview');
  });
});
