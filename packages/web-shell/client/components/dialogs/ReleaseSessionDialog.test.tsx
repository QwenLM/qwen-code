// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { dp } from './dialogStyles';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

let sessions: DaemonSessionSummary[] = [
  {
    sessionId: 's0',
    workspaceCwd: '/work/repo',
    displayName: 'S0',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 's1',
    workspaceCwd: '/work/repo',
    displayName: 'S1',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 'me',
    workspaceCwd: '/work/repo',
    displayName: 'Current Session',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 'inactive',
    workspaceCwd: '/work/repo',
    displayName: 'Inactive Session',
    clientCount: 0,
    hasActivePrompt: false,
    updatedAt: '2026-01-01T00:00:00Z',
  },
];
const initialSessions = sessions.slice();

const releaseSessionMock = vi.fn().mockResolvedValue(undefined);
let scopedSessionsOptions: unknown;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({ sessionId: 'me' }),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: (_workspaceCwd: unknown, options: unknown) => {
    scopedSessionsOptions = options;
    return {
      sessions,
      loading: false,
      error: undefined,
      releaseSession: releaseSessionMock,
    };
  },
}));

const { ReleaseSessionDialog } = await import('./ReleaseSessionDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <ReleaseSessionDialog
          onReleased={vi.fn()}
          onError={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

function rows(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('[role="option"]'));
}

function dangerButton(): HTMLButtonElement {
  return Array.from(container!.querySelectorAll('button')).find((b) =>
    b.className.includes(dp('dialog-danger-button')),
  ) as HTMLButtonElement;
}

const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
  window.HTMLInputElement.prototype,
  'value',
)!.set!;

function typeFilter(value: string) {
  act(() => {
    const el = container!.querySelector('input')!;
    nativeInputValueSetter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const isCursor = (el: HTMLElement) => el.className.includes(dp('selected'));
const isConfirmed = (el: HTMLElement) =>
  el.className.includes(dp('picker-item-confirmed'));

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  sessions = initialSessions.slice();
});

describe('ReleaseSessionDialog selection', () => {
  it('keeps the cursor and the confirmed target separate', () => {
    mount();

    expect(scopedSessionsOptions).toEqual({
      autoLoad: true,
      maxAgeMs: 1_000,
      pageSize: 1_000,
      sourceType: null,
      liveOnly: true,
    });
    // The dialog opens with no highlight at all; Enter has nothing to act on.
    expect(rows().some(isCursor)).toBe(false);
    expect(rows().some(isConfirmed)).toBe(false);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(rows().some(isConfirmed)).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // The first ArrowDown lands on row 0 without confirming it.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(isCursor(rows()[0])).toBe(true);
    expect(isConfirmed(rows()[0])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // Arrowing to another row must not confirm/enable the destructive action.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(isCursor(rows()[1])).toBe(true);
    expect(isConfirmed(rows()[1])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // Enter confirms the current cursor row and enables the action.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(isConfirmed(rows()[1])).toBe(true);
    expect(dangerButton().disabled).toBe(false);

    // Moving the cursor again must not steal the confirmed target.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
      );
    });
    expect(isCursor(rows()[0])).toBe(true);
    expect(isConfirmed(rows()[1])).toBe(true);
    expect(isConfirmed(rows()[0])).toBe(false);
    expect(dangerButton().disabled).toBe(false);
  });

  it('moves the cursor on hover, but only Enter/click confirms the target', () => {
    mount();

    // Hover updates the cursor so the visible gray row matches Enter's target,
    // but the destructive action still stays disabled until confirmation.
    act(() => {
      rows()[1].dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(isCursor(rows()[1])).toBe(true);
    expect(isConfirmed(rows()[1])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(isConfirmed(rows()[1])).toBe(true);
    expect(dangerButton().disabled).toBe(false);
  });

  it('does not confirm the current or an inactive session on click', () => {
    mount();

    // Current session row cannot become the confirmed target.
    act(() => {
      rows()[2].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(isConfirmed(rows()[2])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // Inactive session row cannot become the confirmed target either.
    act(() => {
      rows()[3].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(isConfirmed(rows()[3])).toBe(false);
    expect(dangerButton().disabled).toBe(true);
  });

  it('lists channel sessions without dropping existing live sources', async () => {
    sessions.splice(
      0,
      sessions.length,
      {
        sessionId: 'channel-1',
        workspaceCwd: '/work/repo',
        displayName: 'Channel session',
        sourceType: 'channel',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'live-1',
        workspaceCwd: '/work/repo',
        displayName: 'Live session',
        sourceType: 'qwen-live',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'side-task-1',
        workspaceCwd: '/work/repo',
        displayName: 'Side task',
        sourceType: 'side_task',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'scheduled-task-1',
        workspaceCwd: '/work/repo',
        displayName: 'Scheduled task',
        sourceType: 'scheduled_task',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'standalone-1',
        workspaceCwd: '/work/repo',
        displayName: 'Standalone session',
        sourceType: 'standalone',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'agent-1',
        workspaceCwd: '/work/repo',
        displayName: 'Agent session',
        sourceType: 'agent',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'sub-session-1',
        workspaceCwd: '/work/repo',
        displayName: 'Sub-session',
        sourceType: 'sub_session',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    );
    releaseSessionMock.mockClear();
    mount();

    expect(rows()).toHaveLength(3);
    expect(rows()[0].textContent).toContain('Channel session');
    expect(rows()[1].textContent).toContain('Live session');
    expect(rows()[2].textContent).toContain('Sub-session');
    act(() => {
      rows()[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(dangerButton().disabled).toBe(false);
    await act(async () => {
      dangerButton().click();
      await Promise.resolve();
    });
    expect(releaseSessionMock).toHaveBeenCalledWith('channel-1');
  });

  it('clears the confirmed target and disarms release when the filter changes', () => {
    mount();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(isConfirmed(rows()[1])).toBe(true);
    expect(dangerButton().disabled).toBe(false);

    typeFilter('s1');
    expect(rows()).toHaveLength(1);
    expect(rows().some(isConfirmed)).toBe(false);
    expect(rows().some(isCursor)).toBe(false);
    expect(dangerButton().disabled).toBe(true);
  });

  it('matches a session by its bound PR number in the filter', () => {
    sessions.splice(
      0,
      sessions.length,
      {
        sessionId: 'pr-session',
        workspaceCwd: '/work/repo',
        displayName: 'Fix CI',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
        prs: [{ number: 9517, url: 'https://github.com/o/r/pull/9517' }],
      },
      {
        sessionId: 'other',
        workspaceCwd: '/work/repo',
        displayName: 'Unrelated',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    );
    mount();

    typeFilter('#9517');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('Fix CI');

    typeFilter('#9999');
    expect(rows()).toHaveLength(0);
  });

  it('does not confirm any row when all visible rows are non-releasable', () => {
    const original = sessions.slice();
    try {
      sessions.splice(
        0,
        sessions.length,
        {
          sessionId: 'me',
          displayName: 'Current Session',
          clientCount: 1,
          updatedAt: '2026-01-01T00:00:00Z',
        },
        {
          sessionId: 'inactive',
          displayName: 'Inactive Session',
          clientCount: 0,
          hasActivePrompt: false,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      );
      mount();

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
        );
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      expect(rows().some((row) => isConfirmed(row))).toBe(false);
      expect(dangerButton().disabled).toBe(true);
    } finally {
      sessions.splice(0, sessions.length, ...original);
    }
  });
});
