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
  opts?: { opener?: PrLinkOpener | null; renderMode?: TranscriptRenderMode },
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider value={opts?.renderMode ?? 'interactive'}>
          {opts?.opener !== undefined ? (
            <PrLinkOpenerContext.Provider value={opts.opener}>
              {node}
            </PrLinkOpenerContext.Provider>
          ) : (
            node
          )}
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function clickAnchor(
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
    renderUrl: (u: string) => <Markdown content={`Check ${u} now.`} />,
  },
  {
    surface: 'Markdown explicit link',
    renderUrl: (u: string) => <Markdown content={`Check [PR](${u}) now.`} />,
  },
  {
    surface: 'LinkifiedText',
    renderUrl: (u: string) => <LinkifiedText text={`Check ${u} now.`} />,
  },
])('PR link interception in $surface', ({ renderUrl }) => {
  const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/21419';

  it('intercepts plain click, preserves native anchor attrs, and handles /files, fragments, and GHES', () => {
    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const opener = vi.fn<PrLinkOpener>(() => true);
    const parentClicks = vi.fn();
    const el = renderTree(
      <div onClick={parentClicks}>{renderUrl(PR_URL)}</div>,
      {
        opener,
      },
    );
    const anchor = el.querySelector('a')!;
    expect(anchor.getAttribute('href')).toBe(PR_URL);
    expect(anchor.getAttribute('target')).toBe('_blank');
    expect(anchor.getAttribute('rel')).toBe('noopener noreferrer');
    const ev = clickAnchor(anchor);
    expect(ev.defaultPrevented).toBe(true);
    expect(parentClicks).not.toHaveBeenCalled();
    expect(externalOpenMock.openExternalUrl).not.toHaveBeenCalled();
    expect(opener).toHaveBeenCalledWith({
      prNumber: 21419,
      prUrl: PR_URL,
      repo: 'github.com/QwenLM/qwen-code',
      section: 'summary',
    });

    const filesEl = renderTree(renderUrl(`${PR_URL}/files#issuecomment-99`), {
      opener,
    });
    expect(clickAnchor(filesEl.querySelector('a')!).defaultPrevented).toBe(
      true,
    );
    expect(opener).toHaveBeenLastCalledWith({
      prNumber: 21419,
      prUrl: PR_URL,
      repo: 'github.com/QwenLM/qwen-code',
      section: 'changes',
      fragment: 'issuecomment-99',
    });

    const ghesEl = renderTree(
      renderUrl('https://git.corp.example/org/repo/pull/88#discussion_r42'),
      { opener },
    );
    clickAnchor(ghesEl.querySelector('a')!);
    expect(opener).toHaveBeenLastCalledWith({
      prNumber: 88,
      prUrl: 'https://git.corp.example/org/repo/pull/88',
      repo: 'git.corp.example/org/repo',
      section: 'summary',
      fragment: 'discussion_r42',
    });

    const legacyEl = renderTree(renderUrl(`${PR_URL}#r77`), { opener });
    clickAnchor(legacyEl.querySelector('a')!);
    expect(opener).toHaveBeenLastCalledWith({
      prNumber: 21419,
      prUrl: PR_URL,
      repo: 'github.com/QwenLM/qwen-code',
      section: 'summary',
      fragment: 'discussion_r77',
    });
  });

  it('falls through on modifier/middle clicks, false opener, missing context, readonly/document mode, and non-PR URLs', () => {
    const click = (
      url: string,
      opts?: {
        opener?: PrLinkOpener | null;
        renderMode?: TranscriptRenderMode;
      },
      init?: MouseEventInit,
    ) =>
      clickAnchor(renderTree(renderUrl(url), opts).querySelector('a')!, init);

    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const opener = vi.fn<PrLinkOpener>(() => true);
    for (const init of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
    ]) {
      expect(click(PR_URL, { opener }, init).defaultPrevented).toBe(true);
      expect(opener).not.toHaveBeenCalled();
      expect(externalOpenMock.openExternalUrl).toHaveBeenLastCalledWith(PR_URL);
    }

    const rejectOpener = vi.fn<PrLinkOpener>(() => false);
    click(PR_URL, { opener: rejectOpener });
    expect(rejectOpener).toHaveBeenCalledTimes(1);
    expect(externalOpenMock.openExternalUrl).toHaveBeenLastCalledWith(PR_URL);

    externalOpenMock.isDesktopShell.mockReturnValue(false);
    externalOpenMock.openExternalUrl.mockClear();
    expect(click(PR_URL, { opener: rejectOpener }).defaultPrevented).toBe(
      false,
    );
    expect(click(PR_URL).defaultPrevented).toBe(false);
    expect(externalOpenMock.openExternalUrl).not.toHaveBeenCalled();

    externalOpenMock.isDesktopShell.mockReturnValue(true);
    for (const renderMode of ['readonly', 'document'] as const) {
      click(PR_URL, { opener, renderMode });
      expect(opener).not.toHaveBeenCalled();
    }
    for (const nonPr of [
      'https://github.com/QwenLM/qwen-code/issues/123',
      `${PR_URL}/checks`,
      `${PR_URL}/commits/deadbeef`,
    ]) {
      click(nonPr, { opener });
      expect(opener).not.toHaveBeenCalled();
      expect(externalOpenMock.openExternalUrl).toHaveBeenLastCalledWith(nonPr);
    }
  });
});

describe('managed-host and transcript isolation invariant', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  it.each([
    'pr-link.ts',
    'pr-tab-persistence.ts',
    'pr-add-to-chat.ts',
    'pr-file-diff-types.ts',
    'PrPanelFileDiff.tsx',
  ])('%s has zero daemon imports', (filename) => {
    const source = readFileSync(resolve(dir, filename), 'utf8');
    expect(source).not.toMatch(/@qwen-code\/sdk\/daemon/);
    expect(source).not.toMatch(/@qwen-code\/web-shell\/daemon-react-sdk/);
    expect(source).not.toMatch(/from\s+['"][^'"]*daemon/);
  });
});
