// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { resetPrAttentionAckForTests } from '../utils/prAttention';
import { PrConsoleOpenerContext, SessionPrBadge } from './SessionPrBadge';

const openerState = vi.hoisted(() => ({
  handle: true,
  calls: [] as (string | undefined)[],
}));
vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener:
    () =>
    (
      _event: unknown,
      url: string | undefined,
      options?: { onOpened?: () => void },
    ) => {
      openerState.calls.push(url);
      if (openerState.handle) options?.onOpened?.();
      return openerState.handle;
    },
}));

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
  true;

const pr: DaemonSessionPrInfo = {
  number: 19867,
  url: 'https://github.com/o/r/pull/19867',
  state: 'open',
};

afterEach(() => {
  openerState.calls.length = 0;
  openerState.handle = true;
  document.body.replaceChildren();
  resetPrAttentionAckForTests();
});

function mountBadge(props: Partial<Parameters<typeof SessionPrBadge>[0]>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <SessionPrBadge
          prs={[pr]}
          sessionId="sess-console"
          compact
          {...props}
        />
      </I18nProvider>,
    );
  });
  return { container, root };
}

describe('SessionPrBadge in-app console opener', () => {
  it('opens the decision console on a plain click and keeps modified/middle clicks external', () => {
    const onOpenPrConsole = vi.fn(() => true);
    const { container, root } = mountBadge({ onOpenPrConsole });
    try {
      const button = container.querySelector<HTMLButtonElement>(
        'button[data-web-shell-pr-badge]',
      );
      expect(button).not.toBeNull();
      expect(button?.hasAttribute('data-web-shell-pr-open-console')).toBe(true);

      act(() => {
        button!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
      expect(onOpenPrConsole).toHaveBeenCalledWith(pr);
      expect(openerState.calls).toHaveLength(0);

      act(() => {
        button!.dispatchEvent(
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
        button!.dispatchEvent(
          new MouseEvent('auxclick', {
            bubbles: true,
            cancelable: true,
            button: 1,
          }),
        );
      });
      expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
      expect(openerState.calls).toEqual([pr.url, pr.url]);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('keeps the mobile onActivate sheet handler ahead of the direct console opener', () => {
    const onActivate = vi.fn();
    const onOpenPrConsole = vi.fn(() => true);
    const { container, root } = mountBadge({ onActivate, onOpenPrConsole });
    try {
      const button = container.querySelector<HTMLButtonElement>(
        'button[data-web-shell-pr-badge]',
      )!;
      act(() => {
        button.click();
      });
      expect(onActivate).toHaveBeenCalledWith(button);
      expect(onOpenPrConsole).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('opens the console through PrConsoleOpenerContext when workspaceCwd is provided', () => {
    const contextOpener = vi.fn(() => true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <PrConsoleOpenerContext.Provider value={contextOpener}>
              <SessionPrBadge
                prs={[pr]}
                sessionId="sess-overview"
                workspaceCwd="/repo/demo"
                gitCwd="/repo/demo/.worktrees/wt-1"
                gitSessionId="sess-overview"
              />
            </PrConsoleOpenerContext.Provider>
          </I18nProvider>,
        );
      });
      const button = container.querySelector<HTMLButtonElement>(
        'button[data-web-shell-pr-badge]',
      )!;
      expect(button.hasAttribute('data-web-shell-pr-open-console')).toBe(true);
      act(() => {
        button.click();
      });
      expect(contextOpener).toHaveBeenCalledWith({
        number: pr.number,
        url: pr.url,
        workspaceCwd: '/repo/demo',
        gitCwd: '/repo/demo/.worktrees/wt-1',
        gitSessionId: 'sess-overview',
      });
      expect(openerState.calls).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('falls back to the external opener when the console opener declines', () => {
    const onOpenPrConsole = vi.fn(() => false);
    const { container, root } = mountBadge({ onOpenPrConsole });
    try {
      const button = container.querySelector<HTMLButtonElement>(
        'button[data-web-shell-pr-badge]',
      )!;
      act(() => {
        button.click();
      });
      expect(onOpenPrConsole).toHaveBeenCalledTimes(1);
      expect(openerState.calls).toEqual([pr.url]);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
