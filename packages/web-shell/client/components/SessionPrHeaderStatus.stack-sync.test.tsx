// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { StackSession } from './sidebar/session-stack-lifecycle';

const catalog = vi.hoisted(() => ({ sessions: [] as DaemonSessionSummary[] }));

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogQuery: () => ({ sessions: catalog.sessions }),
  useSessionCatalogController: () => ({ refreshWorkspace: vi.fn() }),
}));
vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

const { I18nProvider } = await import('../i18n');
const { WebShellPortalRootContext } = await import('../portalRoot');
const { WorkspaceRuntimeContext } = await import('../utils/workspace-context');
const { SessionPrHeaderStatus } = await import('./SessionPrHeaderStatus');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const UPSTREAM_SHA = '1234567890abcdef1234567890abcdef12345678';
const OTHER_SHA = 'fedcba0987654321fedcba0987654321fedcba09';

function makeStack(): { upstream: StackSession; downstream: StackSession } {
  const upstream: StackSession = {
    sessionId: 'upstream-session',
    workspaceCwd: '/repo',
    displayName: 'Upstream slice',
    worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
    prs: [
      {
        number: 11,
        url: 'https://github.com/acme/widgets/pull/11',
        state: 'open',
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: '2026-12-13T00:00:00Z', headSha: UPSTREAM_SHA },
      },
    ],
  };
  const downstream: StackSession = {
    sessionId: 'downstream-session',
    workspaceCwd: '/repo',
    displayName: 'Downstream slice',
    worktree: {
      slug: 'down',
      path: '/wt/down',
      branch: 'feat/down',
      baseBranch: 'feat/up',
      baseCommit: OTHER_SHA,
    },
    prs: [
      {
        number: 12,
        url: 'https://github.com/acme/widgets/pull/12',
        state: 'open',
        headRefName: 'feat/down',
        baseRefName: 'feat/up',
      },
    ],
  };
  return { upstream, downstream };
}

const mountedRoots: Root[] = [];

function renderHeader(
  session: DaemonSessionSummary,
  onSendSyncFollowUp?: (id: string, prompt: string) => Promise<void>,
  hidePrSummary = false,
) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const tree = (hidden: boolean) => (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <WorkspaceRuntimeContext.Provider
          value={
            {
              client: {} as never,
              baseUrl: 'http://127.0.0.1:1',
              status: 'ready',
              actions: {} as never,
            } as never
          }
        >
          <SessionPrHeaderStatus
            session={session}
            label="Upstream slice"
            compact={false}
            hidePrSummary={hidden}
            onOpen={vi.fn()}
            {...(onSendSyncFollowUp ? { onSendSyncFollowUp } : {})}
          />
        </WorkspaceRuntimeContext.Provider>
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
  act(() => {
    root.render(tree(hidePrSummary));
  });
  return {
    container,
    portalRoot,
    setHidden: (hidden: boolean) => act(() => root.render(tree(hidden))),
  };
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  document.body.replaceChildren();
  catalog.sessions = [];
});

describe('SessionPrHeaderStatus stack sync wiring', () => {
  it('mounts the stack card next to the PR summary when the host can send', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { container } = renderHeader(
      upstream,
      vi.fn().mockResolvedValue(undefined),
    );
    expect(
      container.querySelector('[data-web-shell-session-pr-summary]'),
    ).not.toBeNull();
    const trigger = container.querySelector(
      '[data-testid="session-stack-sync-trigger"]',
    );
    expect(trigger?.getAttribute('data-stack-state')).toBe(
      'upstream-updated-stale',
    );
  });

  it('keeps the stack card out when the host cannot send a follow-up', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { container } = renderHeader(upstream);
    expect(
      container.querySelector('[data-web-shell-session-pr-summary]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="session-stack-sync-trigger"]'),
    ).toBeNull();
  });

  it('still surfaces the stack sync trigger when the sidebar hides the PR summary badge', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { container } = renderHeader(
      upstream,
      vi.fn().mockResolvedValue(undefined),
      true,
    );
    expect(
      container.querySelector('[data-web-shell-session-pr-summary]'),
    ).toBeNull();
    const trigger = container.querySelector(
      '[data-testid="session-stack-sync-trigger"]',
    );
    expect(trigger?.getAttribute('data-stack-state')).toBe(
      'upstream-updated-stale',
    );
  });

  it('closes the details popover when hiding the trigger, so re-showing it stays closed', () => {
    const { upstream, downstream } = makeStack();
    catalog.sessions = [upstream, downstream];
    const { container, portalRoot, setHidden } = renderHeader(
      upstream,
      vi.fn().mockResolvedValue(undefined),
    );
    const summary = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-pr-summary]',
      );
    act(() => summary()!.click());
    expect(summary()?.getAttribute('aria-expanded')).toBe('true');

    // Collapse the sidebar: the trigger unmounts while the popover is open.
    setHidden(true);
    expect(summary()).toBeNull();
    // Expand it again — the popover must not re-open by itself.
    setHidden(false);

    expect(summary()?.getAttribute('aria-expanded')).toBe('false');
    expect(
      portalRoot.querySelector('[data-web-shell-session-panel]'),
    ).toBeNull();
  });
});
