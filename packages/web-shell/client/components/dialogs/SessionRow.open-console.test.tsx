// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/web-shell/daemon-react-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import { SessionRow } from './SessionRow';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const session = {
  sessionId: 'sess-row-console',
  workspaceCwd: '/repo/feature',
  worktree: { path: '/repo/feature-worktree' },
  displayName: 'Row with PR',
  updatedAt: '2026-01-01T00:00:00.000Z',
  clientCount: 1,
  prs: [
    {
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'open',
    },
  ],
} as unknown as DaemonSessionSummary;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('SessionRow PR badge console opener', () => {
  it('opens the decision console from the row badge without selecting the row', () => {
    const onClick = vi.fn();
    const openPrConsole = vi.fn(() => true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <PrConsoleOpenerContext.Provider value={openPrConsole}>
            <SessionRow
              session={session}
              active={false}
              current={false}
              onClick={onClick}
              onActivate={vi.fn()}
            />
          </PrConsoleOpenerContext.Provider>
        </I18nProvider>,
      );
    });

    const badge = container.querySelector<HTMLButtonElement>(
      'button[data-web-shell-pr-open-console]',
    );
    expect(badge).not.toBeNull();
    act(() => badge!.click());
    expect(openPrConsole).toHaveBeenCalledWith({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      workspaceCwd: '/repo/feature',
      gitCwd: '/repo/feature-worktree',
      gitSessionId: 'sess-row-console',
    });
    expect(onClick).not.toHaveBeenCalled();
  });
});
