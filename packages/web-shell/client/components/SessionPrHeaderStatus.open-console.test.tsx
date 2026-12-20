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
import {
  PrConsoleOpenerContext,
  type OpenPrConsoleHandler,
} from './SessionPrBadge';
import { SessionPrHeaderStatus } from './SessionPrHeaderStatus';

const openerState = vi.hoisted(() => ({
  calls: [] as (string | undefined)[],
}));
vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener:
    () =>
    (
      event: { preventDefault?: () => void } | undefined,
      url: string | undefined,
    ) => {
      openerState.calls.push(url);
      event?.preventDefault?.();
      return true;
    },
}));

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true;

const nowIso = new Date().toISOString();
const pr: DaemonSessionPrInfo = {
  number: 42,
  url: 'https://github.com/example/repo/pull/42',
  state: 'open',
};
const session: DaemonSessionSummary = {
  sessionId: 'sess-pr-header-console',
  workspaceCwd: '/repo/demo',
  displayName: 'Open PR console from header',
  updatedAt: nowIso,
  clientCount: 1,
  prs: [pr],
};

const mountedRoots: Root[] = [];

function renderStatus(
  overrides: Partial<Parameters<typeof SessionPrHeaderStatus>[0]> = {},
  contextOpener?: OpenPrConsoleHandler,
) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const status = (
    <SessionPrHeaderStatus
      session={session}
      label="Open PR console from header"
      compact={false}
      onOpen={vi.fn()}
      {...overrides}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {contextOpener ? (
            <PrConsoleOpenerContext.Provider value={contextOpener}>
              {status}
            </PrConsoleOpenerContext.Provider>
          ) : (
            status
          )}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { container, portalRoot };
}

function summary(container: HTMLElement): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-pr-summary]',
  )!;
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  openerState.calls.length = 0;
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

describe('SessionPrHeaderStatus in-app console entry', () => {
  it('still refreshes on hover-open and reports the open state while the console owns plain clicks', async () => {
    const onOpen = vi.fn();
    const { container } = renderStatus({
      onOpen,
      onOpenPrConsole: vi.fn(() => true),
    });

    const trigger = summary(container);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(
      document.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
  });

  it('opens the decision console on a plain click and keeps the external link icon and modified clicks external', () => {
    const onOpenPrConsole = vi.fn(() => true);
    const onOpen = vi.fn();
    const { container } = renderStatus({ onOpen, onOpenPrConsole });

    const trigger = summary(container);
    expect(trigger.getAttribute('data-web-shell-pr-open-console')).toBe('');
    const external = container.querySelector<HTMLAnchorElement>(
      '[data-web-shell-pr-open-external="42"]',
    );
    expect(external?.href).toBe(pr.url);
    expect(external?.target).toBe('_blank');

    act(() => trigger.click());
    expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
    expect(onOpenPrConsole).toHaveBeenCalledWith(pr);
    expect(openerState.calls).toHaveLength(0);
    expect(onOpen).not.toHaveBeenCalled();

    act(() => {
      trigger.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
        }),
      );
    });
    expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
    expect(openerState.calls).toEqual([pr.url]);

    act(() => {
      external!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
    expect(openerState.calls).toEqual([pr.url, pr.url]);
  });

  it('falls back to the shared console opener context when no prop is supplied', () => {
    const contextOpener = vi.fn(() => true);
    const { container } = renderStatus({}, contextOpener);

    act(() => summary(container).click());
    expect(contextOpener).toHaveBeenCalledWith({
      number: 42,
      url: pr.url,
      workspaceCwd: '/repo/demo',
      gitCwd: undefined,
      gitSessionId: undefined,
    });
  });

  it('keeps the compact ActionSheet entry and opens the console from its PR row without stealing focus back', async () => {
    const dialogFocusTarget = document.createElement('button');
    dialogFocusTarget.textContent = 'Dialog focus target';
    document.body.appendChild(dialogFocusTarget);
    const onOpenPrConsole = vi.fn(() => {
      // Real React dialogs mount and claim focus on the post-commit render
      // after the sheet transitions to closed; FocusScope blocks synchronous
      // focus outside the sheet inside the click handler itself.
      queueMicrotask(() => dialogFocusTarget.focus());
      return true;
    });
    const { container, portalRoot } = renderStatus({
      compact: true,
      onOpenPrConsole,
    });

    const trigger = summary(container);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    act(() => trigger.click());
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    const rowLink = sheet!.querySelector<HTMLAnchorElement>(
      '[data-web-shell-session-pr-open-console="42"]',
    );
    expect(rowLink).not.toBeNull();
    expect(rowLink?.href).toBe(pr.url);
    expect(
      sheet!.querySelector('a[data-web-shell-session-pr-open-external="42"]'),
    ).not.toBeNull();

    act(() => rowLink!.click());
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
    expect(onOpenPrConsole).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42, url: pr.url }),
    );
    expect(openerState.calls).toHaveLength(0);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(dialogFocusTarget);
  });
});
