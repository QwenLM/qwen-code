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
import { renderSessionPrHeaderStatus } from './SessionPrHeaderStatus';

vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Root[] = [];
const nowIso = new Date().toISOString();

function makePr(number: number): DaemonSessionPrInfo {
  return {
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'open',
  };
}

function makeSession(prs: DaemonSessionPrInfo[]): DaemonSessionSummary {
  return {
    sessionId: 'sess-pr-header-helper',
    workspaceCwd: '/repo/demo',
    displayName: 'Header helper',
    updatedAt: nowIso,
    clientCount: 1,
    prs,
  };
}

function renderViaHelper(
  compact: boolean,
  onRefreshPr: (pr: DaemonSessionPrInfo) => Promise<DaemonSessionPrInfo>,
) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  mountedRoots.push(root);
  const session = makeSession([makePr(42)]);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {renderSessionPrHeaderStatus(
            session,
            'Header helper',
            compact,
            vi.fn(),
            undefined,
            { onRefreshPr },
          )}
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

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

describe('renderSessionPrHeaderStatus helper', () => {
  it('forwards onRefreshPr to the desktop header details', async () => {
    const pr = makePr(42);
    const onRefreshPr = vi.fn(async () => ({
      ...pr,
      state: 'merged' as const,
    }));
    const { container, portalRoot } = renderViaHelper(false, onRefreshPr);

    act(() => summary(container).click());
    const button = portalRoot.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-refresh="${pr.url}"]`,
    );
    expect(button).not.toBeNull();

    await act(async () => {
      button!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onRefreshPr).toHaveBeenCalledTimes(1);
    expect(onRefreshPr).toHaveBeenCalledWith(
      expect.objectContaining({ number: 42, url: pr.url }),
    );
  });

  it('forwards onRefreshPr to the compact header sheet', async () => {
    const pr = makePr(42);
    const onRefreshPr = vi.fn(async () => ({
      ...pr,
      state: 'merged' as const,
    }));
    const { container, portalRoot } = renderViaHelper(true, onRefreshPr);

    act(() => summary(container).click());
    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    const button = sheet!.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-refresh="${pr.url}"]`,
    );
    expect(button).not.toBeNull();

    await act(async () => {
      button!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onRefreshPr).toHaveBeenCalledTimes(1);
  });
});
