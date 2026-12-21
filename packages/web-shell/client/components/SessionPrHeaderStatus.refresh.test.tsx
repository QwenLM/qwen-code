// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { resetPrAttentionAckForTests } from '../utils/prAttention';
import { SessionPrHeaderStatus } from './SessionPrHeaderStatus';

vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type HeaderStatusProps = Parameters<typeof SessionPrHeaderStatus>[0];

const mountedRoots: Root[] = [];
const nowIso = new Date().toISOString();

function makePr(
  number: number,
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'open',
    ...overrides,
  };
}

function makeSession(prs: DaemonSessionPrInfo[]): DaemonSessionSummary {
  return {
    sessionId: 'sess-pr-header-refresh',
    workspaceCwd: '/repo/demo',
    displayName: 'Refresh from the conversation header',
    updatedAt: nowIso,
    clientCount: 1,
    prs,
  };
}

function renderStatus(overrides: Partial<HeaderStatusProps> = {}) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const initialProps: HeaderStatusProps = {
    session: makeSession([makePr(42)]),
    label: 'Refresh from the conversation header',
    compact: false,
    onOpen: vi.fn(),
    ...overrides,
  };
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <SessionPrHeaderStatus {...initialProps} />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { container, portalRoot };
}

function summary(container: HTMLElement): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-pr-summary]',
  );
  expect(element).not.toBeNull();
  return element!;
}

function refreshButton(
  scope: HTMLElement,
  url: string,
): HTMLButtonElement | null {
  return scope.querySelector<HTMLButtonElement>(
    `[data-web-shell-session-pr-refresh="${url}"]`,
  );
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

describe('SessionPrHeaderStatus PR refresh', () => {
  it('offers the per-PR refresh in the desktop details and adopts the returned snapshot', async () => {
    const pr = makePr(42);
    let resolveRefresh: ((value: DaemonSessionPrInfo) => void) | undefined;
    const onRefreshPr = vi.fn(
      () =>
        new Promise<DaemonSessionPrInfo>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const { container, portalRoot } = renderStatus({
      session: makeSession([pr]),
      onRefreshPr,
    });

    act(() => summary(container).click());
    const details = portalRoot.querySelector(
      '[data-web-shell-session-details-content]',
    );
    expect(details).not.toBeNull();
    const button = refreshButton(details as HTMLElement, pr.url);
    expect(button).not.toBeNull();

    act(() => button!.click());
    expect(onRefreshPr).toHaveBeenCalledTimes(1);
    expect(onRefreshPr).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42, url: pr.url }),
    );
    expect(button!.disabled).toBe(true);
    expect(button!.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolveRefresh!({ ...pr, state: 'merged' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The adopted snapshot is terminal, so the refresh affordance must drop
    // off the row — proof the returned PR replaced the catalog binding.
    expect(refreshButton(portalRoot, pr.url)).toBeNull();
    expect(portalRoot.textContent).toContain('Merged');
  });

  it('offers the per-PR refresh in the compact bottom sheet', async () => {
    const pr = makePr(42);
    const onRefreshPr = vi.fn(async () => ({
      ...pr,
      state: 'merged' as const,
    }));
    const { container, portalRoot } = renderStatus({
      session: makeSession([pr]),
      compact: true,
      onRefreshPr,
    });

    act(() => summary(container).click());
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    const button = refreshButton(sheet as HTMLElement, pr.url);
    expect(button).not.toBeNull();

    await act(async () => {
      button!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onRefreshPr).toHaveBeenCalledTimes(1);
    expect(refreshButton(portalRoot, pr.url)).toBeNull();
  });

  it('keeps the refresh affordance out when the host cannot send one', () => {
    const { container, portalRoot } = renderStatus();
    act(() => summary(container).click());
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();
  });

  it('does not offer refresh for a terminal binding even with a callback', () => {
    const pr = makePr(42, { state: 'merged' });
    const { container, portalRoot } = renderStatus({
      session: makeSession([pr]),
      onRefreshPr: vi.fn(async () => pr),
    });
    act(() => summary(container).click());
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();
  });
});
