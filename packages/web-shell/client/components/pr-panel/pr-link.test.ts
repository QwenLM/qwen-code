// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as realPrLink from './pr-link';
import * as stubPrLink from './pr-link.transcript-stub';
import {
  OPEN_PR_PANEL_EVENT,
  PrChatInsertContext,
  PrLinkOpenerContext,
  openPrPanel,
  parseGitHubPrUrl,
  shouldInterceptPrLinkClick,
  usePrChatInserter,
  usePrLinkOpener,
  type OpenPrPanelRequest,
  type PrChatInserter,
  type PrLinkOpener,
} from './pr-link';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

describe('parseGitHubPrUrl', () => {
  it('parses a canonical github.com PR URL', () => {
    expect(
      parseGitHubPrUrl('https://github.com/QwenLM/qwen-code/pull/21419'),
    ).toEqual({
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      repoSlug: 'QwenLM/qwen-code',
      number: 21419,
      section: 'summary',
      url: 'https://github.com/QwenLM/qwen-code/pull/21419',
      href: 'https://github.com/QwenLM/qwen-code/pull/21419',
    });
  });

  it('normalizes trailing slash, host case, http scheme, and query params', () => {
    expect(
      parseGitHubPrUrl('  http://GitHub.COM/QwenLM/qwen-code/pull/42/?w=1  '),
    ).toEqual({
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      repoSlug: 'QwenLM/qwen-code',
      number: 42,
      section: 'summary',
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      href: 'http://GitHub.COM/QwenLM/qwen-code/pull/42/?w=1',
    });
  });

  it('maps /files to changes and /commits to summary', () => {
    const files = parseGitHubPrUrl(
      'https://github.com/QwenLM/qwen-code/pull/21419/files/',
    );
    expect(files?.section).toBe('changes');
    expect(files?.url).toBe('https://github.com/QwenLM/qwen-code/pull/21419');

    const commits = parseGitHubPrUrl(
      'https://github.com/QwenLM/qwen-code/pull/21419/commits',
    );
    expect(commits?.section).toBe('summary');
    expect(commits?.url).toBe('https://github.com/QwenLM/qwen-code/pull/21419');
  });

  it('prefixes repoSlug with host (and non-default port) for GHES hosts', () => {
    expect(
      parseGitHubPrUrl('https://GHES.Corp.Example:8443/org/repo.git/pull/7'),
    ).toEqual({
      host: 'ghes.corp.example:8443',
      owner: 'org',
      repo: 'repo.git',
      repoSlug: 'ghes.corp.example:8443/org/repo.git',
      number: 7,
      section: 'summary',
      url: 'https://ghes.corp.example:8443/org/repo.git/pull/7',
      href: 'https://GHES.Corp.Example:8443/org/repo.git/pull/7',
    });

    const defaultPort = parseGitHubPrUrl(
      'https://github.com:443/org/repo/pull/9',
    );
    expect(defaultPort?.host).toBe('github.com');
    expect(defaultPort?.repoSlug).toBe('org/repo');
  });

  it.each([
    'issuecomment-12345',
    'discussion_r999',
    'pullrequestreview-777',
    'r42',
  ])('preserves safe fragment #%s without leading #', (frag) => {
    const parsed = parseGitHubPrUrl(
      `https://github.com/QwenLM/qwen-code/pull/21419#${frag}`,
    );
    expect(parsed?.fragment).toBe(frag);
  });

  it.each([
    'diff-abc123',
    'issuecomment-',
    'issuecomment-123-extra',
    'top',
    '<script>',
  ])(
    'omits non-allowlisted fragment #%s while still parsing the PR',
    (frag) => {
      const parsed = parseGitHubPrUrl(
        `https://github.com/QwenLM/qwen-code/pull/21419#${frag}`,
      );
      expect(parsed).not.toBeNull();
      expect(parsed?.fragment).toBeUndefined();
      expect('fragment' in (parsed ?? {})).toBe(false);
    },
  );

  it.each([
    'https://github.com/QwenLM/qwen-code/pull/21419/checks',
    'https://github.com/QwenLM/qwen-code/pull/21419/checks/999',
    'https://github.com/QwenLM/qwen-code/pull/21419/commits/deadbeef',
    'https://github.com/QwenLM/qwen-code/pull/21419/files/deadbeef',
    'https://github.com/QwenLM/qwen-code/pull/21419/files/a/b',
    'https://github.com/QwenLM/qwen-code/issues/21419',
    'https://github.com/QwenLM/qwen-code/pulls',
    'https://github.com/QwenLM/qwen-code/pull/21419.diff',
    'https://github.com/QwenLM/qwen-code/pull/21419.patch',
    'https://github.com/QwenLM/qwen-code/pull/0',
    'https://github.com/QwenLM/qwen-code/pull/01',
    'https://github.com/QwenLM/qwen-code/pull/10000000000',
    'https://github.com/QwenLM/qwen-code/pull/21419//files',
    'https://github.com/QwenLM/qwen-code/pull/21419//',
    'https://github.com/./repo/pull/1',
    'https://github.com/owner/../pull/1',
    'https://github.com/owner/%2e%2e/pull/1',
    'https://user:pass@github.com/QwenLM/qwen-code/pull/21419',
    'https://user@github.com/QwenLM/qwen-code/pull/21419',
    'javascript:alert(1)',
    'data:text/html,https://github.com/o/r/pull/1',
    'file:///owner/repo/pull/1',
    'https://github.com/QwenLM/qwen-code/pull/21419\nforged',
    '',
    'not a url',
  ])('rejects %s', (href) => {
    expect(parseGitHubPrUrl(href)).toBeNull();
  });
});

describe('openPrPanel', () => {
  it('dispatches OPEN_PR_PANEL_EVENT with request detail', () => {
    const received: OpenPrPanelRequest[] = [];
    const handler = (event: Event) => {
      received.push((event as CustomEvent<OpenPrPanelRequest>).detail);
    };
    window.addEventListener(OPEN_PR_PANEL_EVENT, handler);
    cleanups.push(() =>
      window.removeEventListener(OPEN_PR_PANEL_EVENT, handler),
    );

    const request: OpenPrPanelRequest = {
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
      repo: 'QwenLM/qwen-code',
      section: 'changes',
      fragment: 'discussion_r99',
    };
    openPrPanel(request);
    expect(received).toEqual([request]);
  });
});

describe('shouldInterceptPrLinkClick', () => {
  const baseEvent = {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };

  it('returns true only for unmodified primary click', () => {
    expect(shouldInterceptPrLinkClick(baseEvent)).toBe(true);
  });

  it.each([
    { ...baseEvent, defaultPrevented: true },
    { ...baseEvent, button: 1 },
    { ...baseEvent, button: 2 },
    { ...baseEvent, metaKey: true },
    { ...baseEvent, ctrlKey: true },
    { ...baseEvent, shiftKey: true },
    { ...baseEvent, altKey: true },
  ])('returns false for modified or prevented event %o', (event) => {
    expect(shouldInterceptPrLinkClick(event)).toBe(false);
  });
});

describe('PR panel contexts', () => {
  function mount(node: ReturnType<typeof createElement>) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => root.render(node));
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });
  }

  it('defaults both contexts to null outside providers', () => {
    let opener: PrLinkOpener | null = () => false;
    let inserter: PrChatInserter | null = () => undefined;
    function Probe() {
      opener = usePrLinkOpener();
      inserter = usePrChatInserter();
      return null;
    }
    mount(createElement(Probe));
    expect(opener).toBeNull();
    expect(inserter).toBeNull();
  });

  it('exposes provided opener and chat inserter callbacks', () => {
    const openerFn = vi.fn(() => true);
    const inserterFn = vi.fn();
    let opener: PrLinkOpener | null = null;
    let inserter: PrChatInserter | null = null;
    function Probe() {
      opener = usePrLinkOpener();
      inserter = usePrChatInserter();
      return null;
    }
    mount(
      createElement(
        PrLinkOpenerContext.Provider,
        { value: openerFn },
        createElement(
          PrChatInsertContext.Provider,
          { value: inserterFn },
          createElement(Probe),
        ),
      ),
    );
    expect(opener).toBe(openerFn);
    expect(inserter).toBe(inserterFn);
  });

  it('keeps pr-link.transcript-stub exports in parity and wired in vite.lib.config.ts', () => {
    expect(Object.keys(stubPrLink).sort()).toEqual(
      Object.keys(realPrLink).sort(),
    );
    expect(stubPrLink.parseGitHubPrUrl()).toBeNull();
    expect(stubPrLink.usePrLinkOpener()).toBeNull();
    expect(stubPrLink.shouldInterceptPrLinkClick()).toBe(false);

    const configPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../vite.lib.config.ts',
    );
    const configText = readFileSync(configPath, 'utf8');
    expect(configText).toContain('./client/components/pr-panel/pr-link.ts');
    expect(configText).toContain(
      './client/components/pr-panel/pr-link.transcript-stub.ts',
    );
  });
});
