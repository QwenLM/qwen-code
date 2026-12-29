// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonAutofixPrWatch } from '../../daemon/workspace/types';
import { I18nProvider } from '../../i18n';
import {
  PrConsoleOpenerContext,
  type OpenPrConsoleHandler,
} from '../SessionPrBadge';
import {
  WatchCompactRow,
  type WatchCompactRowLinkGroup,
  type WatchCompactRowWatch,
} from './WatchCompactRow';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function makeWatch(
  overrides: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch {
  return {
    pr: 12,
    repo: 'o/r',
    host: 'github.com',
    url: 'https://github.com/o/r/pull/12',
    headRefName: 'feat',
    headSha: 'a'.repeat(40),
    pushes: 1,
    maxPushes: 10,
    session: 'owner-session',
    preparedAt: null,
    lastCheck: null,
    checkedRecently: true,
    lastRound: null,
    stopped: null,
    watch: {
      every: 2,
      reply: true,
      resolve: true,
      instructions: '',
      task: 'feedc0ffee12',
    },
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    inPlace: false,
    fix: null,
    ...overrides,
  };
}

function makeWatchRow(
  overrides: Partial<WatchCompactRowWatch> = {},
): WatchCompactRowWatch {
  return {
    key: 'github.com/o/r#12',
    title: 'Fix login redirect',
    workspaceCwd: '/w/main',
    watch: makeWatch(),
    owner: 'owner-session',
    ...overrides,
  };
}

function makeLinkGroup(): WatchCompactRowLinkGroup {
  return {
    key: 'github.com/o/r#4',
    url: 'https://github.com/o/r/pull/4',
    links: [
      {
        url: 'https://github.com/o/r/pull/4',
        kind: 'binding',
        role: 'review',
        sessionId: 'link-session',
        cwd: '/w/linked',
      },
    ],
    channels: new Set(['bot · /w/linked']),
  };
}

function render(element: ReactElement, opener?: OpenPrConsoleHandler) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        {opener ? (
          <PrConsoleOpenerContext.Provider value={opener}>
            {element}
          </PrConsoleOpenerContext.Provider>
        ) : (
          element
        )}
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('WatchCompactRow in-app console entry', () => {
  it('opens the watch PR decision console and keeps an explicit external icon', () => {
    const openPrConsole = vi.fn(() => true);
    render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow()}
        onOpenSession={vi.fn()}
      />,
      openPrConsole,
    );

    const link = container!.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-watch-open-console]',
    );
    expect(link?.href).toBe('https://github.com/o/r/pull/12');
    const external = container!.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-watch-open-external]',
    );
    expect(external?.href).toBe('https://github.com/o/r/pull/12');
    expect(external?.target).toBe('_blank');

    act(() => link!.click());
    expect(openPrConsole).toHaveBeenCalledWith({
      number: 12,
      url: 'https://github.com/o/r/pull/12',
      workspaceCwd: '/w/main',
    });
  });

  it('opens a link-only group and its PrLinkGroup row in the console', () => {
    const openPrConsole = vi.fn(() => true);
    render(
      <WatchCompactRow
        kind="link-only"
        group={makeLinkGroup()}
        onOpenSession={vi.fn()}
      />,
      openPrConsole,
    );

    const main = container!.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-watch-open-console]',
    );
    expect(main).not.toBeNull();
    act(() => main!.click());
    expect(openPrConsole).toHaveBeenCalledWith({
      number: 4,
      url: 'https://github.com/o/r/pull/4',
      workspaceCwd: '/w/linked',
    });

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-compact-toggle"]',
        )
        ?.click();
    });
    const detailLink = container!.querySelector<HTMLAnchorElement>(
      '[data-web-shell-pr-link-open-console="4"]',
    );
    expect(detailLink?.href).toBe('https://github.com/o/r/pull/4');
    act(() => detailLink!.click());
    expect(openPrConsole).toHaveBeenCalledTimes(2);
    expect(openPrConsole).toHaveBeenLastCalledWith({
      number: 4,
      url: 'https://github.com/o/r/pull/4',
      workspaceCwd: '/w/linked',
    });
  });
});
