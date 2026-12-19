// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const externalOpenMock = vi.hoisted(() => ({
  isDesktopShell: vi.fn(() => false),
  isExternalOpenUrl: vi.fn(() => true),
  openExternalUrl: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../utils/externalOpen', () => externalOpenMock);

import { I18nProvider } from '../../i18n';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import { LinkifiedText } from '../messages/LinkifiedText';
import { Markdown } from '../messages/Markdown';
import { PrLinkOpenerContext, type PrLinkOpener } from './pr-link';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  externalOpenMock.isDesktopShell.mockReturnValue(false);
  vi.clearAllMocks();
});

function renderTree(
  node: ReactNode,
  options?: {
    opener?: PrLinkOpener | null;
    renderMode?: TranscriptRenderMode;
  },
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const wrapped = (
    <I18nProvider language="en">
      <TranscriptRenderModeProvider
        value={options?.renderMode ?? 'interactive'}
      >
        {options?.opener !== undefined ? (
          <PrLinkOpenerContext.Provider value={options.opener}>
            {node}
          </PrLinkOpenerContext.Provider>
        ) : (
          node
        )}
      </TranscriptRenderModeProvider>
    </I18nProvider>
  );
  act(() => {
    root.render(wrapped);
  });
  mounted.push({ root, container });
  return container;
}

function dispatchClick(
  anchor: HTMLAnchorElement,
  init: MouseEventInit = {},
): MouseEvent {
  const event = new MouseEvent('click', {
    bubbles: true,
    cancelable: true,
    button: 0,
    ...init,
  });
  act(() => {
    anchor.dispatchEvent(event);
  });
  return event;
}

describe.each([
  {
    surface: 'Markdown autolink',
    renderUrl: (url: string) => <Markdown content={`Check ${url} now.`} />,
  },
  {
    surface: 'Markdown explicit link',
    renderUrl: (url: string) => (
      <Markdown content={`Check [PR link](${url}) now.`} />
    ),
  },
  {
    surface: 'LinkifiedText',
    renderUrl: (url: string) => <LinkifiedText text={`Check ${url} now.`} />,
  },
])('PR link interception in $surface', ({ renderUrl }) => {
  const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/21419';

  it('intercepts plain left click, prevents default, stops propagation, and preserves native anchor attributes', () => {
    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const opener = vi.fn<PrLinkOpener>(() => true);
    const parentClicks = vi.fn();
    const container = renderTree(
      <div onClick={parentClicks}>{renderUrl(PR_URL)}</div>,
      { opener },
    );

    const anchor = container.querySelector('a')!;
    expect(anchor).not.toBeNull();
    expect(anchor.getAttribute('href')).toBe(PR_URL);
    expect(anchor.getAttribute('target')).toBe('_blank');
    expect(anchor.getAttribute('rel')).toBe('noopener noreferrer');

    const event = dispatchClick(anchor);
    expect(opener).toHaveBeenCalledTimes(1);
    expect(opener).toHaveBeenCalledWith({
      prNumber: 21419,
      prUrl: PR_URL,
      repo: 'QwenLM/qwen-code',
      section: 'summary',
    });
    expect(event.defaultPrevented).toBe(true);
    expect(parentClicks).not.toHaveBeenCalled();
    expect(externalOpenMock.openExternalUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['Cmd+Click', { metaKey: true }],
    ['Ctrl+Click', { ctrlKey: true }],
    ['Shift+Click', { shiftKey: true }],
    ['Alt+Click', { altKey: true }],
    ['Middle click', { button: 1 }],
  ])(
    'falls through to openExternalLink on %s without calling openPrLink',
    (_label, clickInit) => {
      externalOpenMock.isDesktopShell.mockReturnValue(true);
      const opener = vi.fn<PrLinkOpener>(() => true);
      const container = renderTree(renderUrl(PR_URL), { opener });

      const anchor = container.querySelector('a')!;
      const event = dispatchClick(anchor, clickInit);

      expect(opener).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(true);
      expect(externalOpenMock.openExternalUrl).toHaveBeenCalledWith(PR_URL);
    },
  );

  it('falls through to openExternalLink when openPrLink returns false', () => {
    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const opener = vi.fn<PrLinkOpener>(() => false);
    const container = renderTree(renderUrl(PR_URL), { opener });

    const anchor = container.querySelector('a')!;
    const event = dispatchClick(anchor);

    expect(opener).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(externalOpenMock.openExternalUrl).toHaveBeenCalledWith(PR_URL);
  });

  it('leaves native anchor navigation intact outside desktop shell when openPrLink returns false', () => {
    externalOpenMock.isDesktopShell.mockReturnValue(false);
    const opener = vi.fn<PrLinkOpener>(() => false);
    const container = renderTree(renderUrl(PR_URL), { opener });

    const anchor = container.querySelector('a')!;
    const event = dispatchClick(anchor);

    expect(opener).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
    expect(externalOpenMock.openExternalUrl).not.toHaveBeenCalled();
  });

  it('falls through natively when PrLinkOpenerContext is absent (Managed / old daemon)', () => {
    externalOpenMock.isDesktopShell.mockReturnValue(false);
    const container = renderTree(renderUrl(PR_URL));

    const anchor = container.querySelector('a')!;
    const event = dispatchClick(anchor);

    expect(event.defaultPrevented).toBe(false);
    expect(externalOpenMock.openExternalUrl).not.toHaveBeenCalled();
  });

  it.each<TranscriptRenderMode>(['readonly', 'document'])(
    'does not intercept in %s transcript render mode',
    (renderMode) => {
      externalOpenMock.isDesktopShell.mockReturnValue(true);
      const opener = vi.fn<PrLinkOpener>(() => true);
      const container = renderTree(renderUrl(PR_URL), { opener, renderMode });

      const anchor = container.querySelector('a')!;
      dispatchClick(anchor);

      expect(opener).not.toHaveBeenCalled();
      expect(externalOpenMock.openExternalUrl).toHaveBeenCalledWith(PR_URL);
    },
  );

  it.each([
    'https://github.com/QwenLM/qwen-code/issues/123',
    'https://github.com/QwenLM/qwen-code/pull/21419/checks',
    'https://github.com/QwenLM/qwen-code/pull/21419/commits/deadbeef',
  ])('does not intercept non-PR or unsupported subpage link %s', (url) => {
    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const opener = vi.fn<PrLinkOpener>(() => true);
    const container = renderTree(renderUrl(url), { opener });

    const anchor = container.querySelector('a')!;
    dispatchClick(anchor);

    expect(opener).not.toHaveBeenCalled();
    expect(externalOpenMock.openExternalUrl).toHaveBeenCalledWith(url);
  });

  it('passes section=changes for /files and preserves safe fragment', () => {
    const opener = vi.fn<PrLinkOpener>(() => true);
    const filesUrl =
      'https://github.com/QwenLM/qwen-code/pull/21419/files#issuecomment-99';
    const container = renderTree(renderUrl(filesUrl), { opener });

    const anchor = container.querySelector('a')!;
    const event = dispatchClick(anchor);

    expect(event.defaultPrevented).toBe(true);
    expect(opener).toHaveBeenCalledWith({
      prNumber: 21419,
      prUrl: PR_URL,
      repo: 'QwenLM/qwen-code',
      section: 'changes',
      fragment: 'issuecomment-99',
    });
  });

  it('includes host in repo slug for GHES PR URLs', () => {
    const opener = vi.fn<PrLinkOpener>(() => true);
    const ghesUrl = 'https://git.corp.example/org/repo/pull/88#discussion_r42';
    const container = renderTree(renderUrl(ghesUrl), { opener });

    const anchor = container.querySelector('a')!;
    dispatchClick(anchor);

    expect(opener).toHaveBeenCalledWith({
      prNumber: 88,
      prUrl: 'https://git.corp.example/org/repo/pull/88',
      repo: 'git.corp.example/org/repo',
      section: 'summary',
      fragment: 'discussion_r42',
    });
  });
});

describe('managed-host and transcript isolation invariant', () => {
  const dir = dirname(fileURLToPath(import.meta.url));

  it.each(['pr-link.ts', 'pr-tab-persistence.ts', 'pr-add-to-chat.ts'])(
    '%s has zero daemon imports',
    (filename) => {
      const source = readFileSync(resolve(dir, filename), 'utf8');
      expect(source).not.toMatch(/@qwen-code\/sdk\/daemon/);
      expect(source).not.toMatch(/@qwen-code\/web-shell\/daemon-react-sdk/);
      expect(source).not.toMatch(/from\s+['"][^'"]*daemon/);
    },
  );
});
