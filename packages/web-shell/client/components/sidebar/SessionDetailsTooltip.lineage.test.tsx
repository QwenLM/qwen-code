// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SessionActionSheet } from './SessionActionSheet';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';

let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  portalRoot.remove();
  vi.useRealTimers();
});

async function openTooltip(anchorHost: HTMLElement) {
  const trigger = anchorHost.querySelector('button');
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
}

describe('SessionDetailsTooltip parent-child lineage', () => {
  it('uses visible label as accessible name with sr-only action hint (WCAG 2.5.3) and shows child count', async () => {
    vi.useFakeTimers();
    const onOpenParent = vi.fn();
    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'child-1',
              workspaceCwd: '/work/qwen-code',
              parentSessionId: 'parent-1',
            }}
            label="Child session"
            time=""
            completedUnread={false}
            parentSession={{
              label: 'Parent task',
              hasResolvedName: true,
              onOpen: onOpenParent,
            }}
            childSessionCount={3}
          >
            <button type="button">Child session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openTooltip(container);
    const details = document.querySelector('[role="dialog"]');
    const parentButton = details?.querySelector<HTMLButtonElement>(
      'button[data-web-shell-session-details-parent]',
    );
    expect(parentButton).not.toBeNull();
    // Accessible name must NOT override the visible label via aria-label; it
    // must contain both the visible "Parent: Parent task" label and the back
    // hint in an sr-only suffix.
    expect(parentButton?.getAttribute('aria-label')).toBeNull();
    expect(parentButton?.textContent).toContain('Parent: Parent task');
    expect(parentButton?.textContent).toContain(
      'Back to parent session: Parent task',
    );
    expect(
      details?.querySelector('[data-web-shell-session-details-children]')
        ?.textContent,
    ).toContain('3 sub-sessions');

    act(() => parentButton?.click());
    expect(onOpenParent).toHaveBeenCalledOnce();
  });

  it('renders an unresolved parent as bare "Parent session" without duplicating the prefix', async () => {
    vi.useFakeTimers();
    const onOpenParent = vi.fn();
    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'orphan-child',
              workspaceCwd: '/work/qwen-code',
              parentSessionId: 'missing-parent',
            }}
            label="Orphan child"
            time=""
            completedUnread={false}
            parentSession={{
              label: 'Parent session',
              hasResolvedName: false,
              onOpen: onOpenParent,
            }}
          >
            <button type="button">Orphan child</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openTooltip(container);
    const details = document.querySelector('[role="dialog"]');
    const parentButton = details?.querySelector<HTMLButtonElement>(
      'button[data-web-shell-session-details-parent]',
    );
    expect(parentButton?.textContent?.trim()).toBe('Parent session');
    expect(parentButton?.textContent).not.toContain('Parent: Parent session');
  });

  it('renders read-only parent lineage without a button when navigation is refused', async () => {
    vi.useFakeTimers();
    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'child-ro',
              workspaceCwd: '/work/untrusted',
              parentSessionId: 'parent-1',
            }}
            label="Child ro"
            time=""
            completedUnread={false}
            readOnly
            parentSession={{ label: 'Untrusted parent', hasResolvedName: true }}
          >
            <button type="button">Child ro</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openTooltip(container);
    const details = document.querySelector('[role="dialog"]');
    expect(
      details?.querySelector('button[data-web-shell-session-details-parent]'),
    ).toBeNull();
    expect(
      details?.querySelector('[data-web-shell-session-details-parent]')
        ?.textContent,
    ).toBe('Parent: Untrusted parent');
  });

  it('passes parentSession and childSessionCount through SessionActionSheet and dismisses on parent tap', () => {
    const onOpenParent = vi.fn();
    const onOpenChange = vi.fn();
    const session: DaemonSessionSummary = {
      sessionId: 'mobile-child',
      workspaceCwd: '/repo/demo',
      parentSessionId: 'mobile-parent',
      displayName: 'Mobile child',
      updatedAt: '2026-12-10T10:00:00Z',
    };
    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionActionSheet
              open
              onOpenChange={onOpenChange}
              session={session}
              label="Mobile child"
              time="1m ago"
              completedUnread={false}
              showDetails
              parentSession={{
                label: 'Mobile parent',
                hasResolvedName: true,
                onOpen: onOpenParent,
              }}
              childSessionCount={2}
              actions={[]}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const parentButton = portalRoot.querySelector<HTMLButtonElement>(
      'button[data-web-shell-session-details-parent]',
    );
    expect(parentButton).not.toBeNull();
    expect(parentButton?.textContent).toContain('Parent: Mobile parent');
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-children]')
        ?.textContent,
    ).toContain('2 sub-sessions');

    act(() => parentButton?.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenParent).toHaveBeenCalledOnce();
  });
});

describe('SessionDetailsTooltip stack chain', () => {
  const stack = (onOpenUpstream: () => void, onOpenDownstream: () => void) => ({
    position: 2,
    size: 3,
    entries: [
      {
        sessionId: 's-a',
        label: '#101',
        current: false,
        onOpen: onOpenUpstream,
      },
      { sessionId: 's-b', label: '#102', current: true },
      {
        sessionId: 's-c',
        label: '#103',
        current: false,
        onOpen: onOpenDownstream,
      },
    ],
  });

  it('shows the whole chain bottom to top and marks the current member', async () => {
    vi.useFakeTimers();
    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <SessionDetailsTooltip
            session={{ sessionId: 's-b', workspaceCwd: '/work/qwen-code' }}
            label="Stacked child"
            time=""
            completedUnread={false}
            stack={stack(vi.fn(), vi.fn())}
          >
            <button type="button">Stacked child</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openTooltip(container);
    const details = document.querySelector('[role="dialog"]');
    const row = details?.querySelector(
      '[data-web-shell-session-details-stack]',
    );
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('Stack 2/3');
    expect(row?.textContent).toContain('#101');
    expect(row?.textContent).toContain('#102 (current)');
    expect(row?.textContent).toContain('#103');

    const members = [
      ...(row?.querySelectorAll<HTMLButtonElement>(
        'button[data-web-shell-session-details-stack-member]',
      ) ?? []),
    ];
    expect(members.map((button) => button.textContent)).toEqual([
      '#101',
      '#103',
    ]);
    // A bare `#101` says nothing about navigating to another stacked session,
    // and `title` only repeats the visible text.
    expect(members.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Open stacked session: #101',
      'Open stacked session: #103',
    ]);
    expect(
      row?.querySelector('[data-web-shell-session-details-stack-current]')
        ?.textContent,
    ).toContain('#102 (current)');
  });

  // Navigation dismisses the card, so each jump gets its own mount.
  for (const [index, name] of [
    [0, 'upstream'],
    [1, 'downstream'],
  ] as const) {
    it(`jumps to the ${name} member and dismisses the card`, async () => {
      vi.useFakeTimers();
      const onOpenUpstream = vi.fn();
      const onOpenDownstream = vi.fn();
      act(() => {
        root.render(
          <I18nProvider initialLanguage="en">
            <SessionDetailsTooltip
              session={{ sessionId: 's-b', workspaceCwd: '/work/qwen-code' }}
              label="Stacked child"
              time=""
              completedUnread={false}
              stack={stack(onOpenUpstream, onOpenDownstream)}
            >
              <button type="button">Stacked child</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });

      await openTooltip(container);
      const member = document
        .querySelector('[role="dialog"]')
        ?.querySelectorAll<HTMLButtonElement>(
          'button[data-web-shell-session-details-stack-member]',
        )[index];
      expect(member).toBeDefined();
      act(() => member?.click());
      expect(
        index === 0 ? onOpenUpstream : onOpenDownstream,
      ).toHaveBeenCalledOnce();
      expect(
        index === 0 ? onOpenDownstream : onOpenUpstream,
      ).not.toHaveBeenCalled();
    });
  }

  it('renders the same chain in the mobile action sheet', () => {
    const onOpenUpstream = vi.fn();
    const session: DaemonSessionSummary = {
      sessionId: 's-b',
      workspaceCwd: '/work/qwen-code',
      createdAt: '2026-12-10T09:00:00Z',
      updatedAt: '2026-12-10T10:00:00Z',
    };
    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionActionSheet
              open
              onOpenChange={vi.fn()}
              session={session}
              label="Mobile stacked child"
              time="1m ago"
              completedUnread={false}
              showDetails
              stack={stack(onOpenUpstream, vi.fn())}
              actions={[]}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const row = portalRoot.querySelector(
      '[data-web-shell-session-details-stack]',
    );
    expect(row?.textContent).toContain('Stack 2/3');
    expect(row?.textContent).toContain('#102 (current)');
    const member = portalRoot.querySelector<HTMLButtonElement>(
      'button[data-web-shell-session-details-stack-member]',
    );
    act(() => member?.click());
    expect(onOpenUpstream).toHaveBeenCalledOnce();
  });

  it('hides the chain for a session that is not stacked', async () => {
    vi.useFakeTimers();
    act(() => {
      root.render(
        <I18nProvider initialLanguage="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'solo', workspaceCwd: '/work/qwen-code' }}
            label="Solo session"
            time=""
            completedUnread={false}
          >
            <button type="button">Solo session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openTooltip(container);
    expect(
      document.querySelector('[data-web-shell-session-details-stack]'),
    ).toBeNull();
  });
});
