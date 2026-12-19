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
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

describe('pr-link', () => {
  it('parses canonical, normalized, /files, /commits, GHES, and fragment PR URLs', () => {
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
    expect(
      parseGitHubPrUrl('  http://GitHub.COM/QwenLM/qwen-code/pull/42/?w=1  '),
    ).toMatchObject({ host: 'github.com', number: 42, section: 'summary' });
    expect(
      parseGitHubPrUrl('https://github.com/QwenLM/qwen-code/pull/21419/files/'),
    ).toMatchObject({
      section: 'changes',
      url: 'https://github.com/QwenLM/qwen-code/pull/21419',
    });
    expect(
      parseGitHubPrUrl(
        'https://github.com/QwenLM/qwen-code/pull/21419/commits',
      ),
    ).toMatchObject({ section: 'summary' });
    expect(
      parseGitHubPrUrl('https://GHES.Corp.Example:8443/org/repo.git/pull/7'),
    ).toMatchObject({
      host: 'ghes.corp.example:8443',
      repoSlug: 'ghes.corp.example:8443/org/repo.git',
      number: 7,
    });
    expect(
      parseGitHubPrUrl('https://github.com:443/org/repo/pull/9'),
    ).toMatchObject({ host: 'github.com', repoSlug: 'org/repo' });

    for (const f of [
      'issuecomment-12345',
      'discussion_r999',
      'pullrequestreview-777',
      'r42',
    ]) {
      expect(
        parseGitHubPrUrl(`https://github.com/QwenLM/qwen-code/pull/21419#${f}`)
          ?.fragment,
      ).toBe(f);
    }
    for (const f of [
      'diff-abc123',
      'issuecomment-',
      'issuecomment-123-extra',
      'top',
      '<script>',
    ]) {
      const p = parseGitHubPrUrl(
        `https://github.com/QwenLM/qwen-code/pull/21419#${f}`,
      );
      expect(p).not.toBeNull();
      expect('fragment' in (p ?? {})).toBe(false);
    }
  });

  it('rejects unsupported subpages, invalid numbers, traversal, credentials, and unsafe schemes', () => {
    const base = 'https://github.com/QwenLM/qwen-code';
    for (const bad of [
      ...[
        '/pull/21419/checks',
        '/pull/21419/checks/999',
        '/pull/21419/commits/deadbeef',
        '/pull/21419/files/deadbeef',
        '/pull/21419/files/a/b',
        '/issues/21419',
        '/pulls',
        '/pull/21419.diff',
        '/pull/21419.patch',
        '/pull/0',
        '/pull/01',
        '/pull/10000000000',
        '/pull/21419//files',
        '/pull/21419//',
        '/pull/21419\nforged',
      ].map((p) => `${base}${p}`),
      'https://github.com/./repo/pull/1',
      'https://github.com/owner/../pull/1',
      'https://github.com/owner/%2e%2e/pull/1',
      'https://user:pass@github.com/QwenLM/qwen-code/pull/21419',
      'https://user@github.com/QwenLM/qwen-code/pull/21419',
      'javascript:alert(1)',
      'data:text/html,https://github.com/o/r/pull/1',
      'file:///owner/repo/pull/1',
      '',
      'not a url',
    ]) {
      expect(parseGitHubPrUrl(bad)).toBeNull();
    }
  });

  it('dispatches openPrPanel, filters click modifiers, wires contexts, and keeps transcript stub in parity', () => {
    const received: OpenPrPanelRequest[] = [];
    const onEvent = (e: Event) =>
      received.push((e as CustomEvent<OpenPrPanelRequest>).detail);
    window.addEventListener(OPEN_PR_PANEL_EVENT, onEvent);
    cleanups.push(() =>
      window.removeEventListener(OPEN_PR_PANEL_EVENT, onEvent),
    );
    const req: OpenPrPanelRequest = {
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
      repo: 'QwenLM/qwen-code',
      section: 'changes',
      fragment: 'discussion_r99',
    };
    openPrPanel(req);
    expect(received).toEqual([req]);

    const base = {
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    };
    expect(shouldInterceptPrLinkClick(base)).toBe(true);
    for (const mod of [
      { defaultPrevented: true },
      { button: 1 },
      { button: 2 },
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
    ]) {
      expect(shouldInterceptPrLinkClick({ ...base, ...mod })).toBe(false);
    }

    let opener: PrLinkOpener | null = null;
    let inserter: PrChatInserter | null = null;
    function Probe() {
      opener = usePrLinkOpener();
      inserter = usePrChatInserter();
      return null;
    }
    const mount = (node: ReturnType<typeof createElement>) => {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const r = createRoot(el);
      act(() => r.render(node));
      cleanups.push(() => {
        act(() => r.unmount());
        el.remove();
      });
    };
    mount(createElement(Probe));
    expect(opener).toBeNull();
    expect(inserter).toBeNull();

    const openerFn = vi.fn(() => true);
    const inserterFn = vi.fn();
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

    expect(Object.keys(stubPrLink).sort()).toEqual(
      Object.keys(realPrLink).sort(),
    );
    expect(stubPrLink.parseGitHubPrUrl()).toBeNull();
    expect(stubPrLink.usePrLinkOpener()).toBeNull();
    expect(stubPrLink.shouldInterceptPrLinkClick()).toBe(false);
    const cfg = readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        '../../../vite.lib.config.ts',
      ),
      'utf8',
    );
    expect(cfg).toContain('./client/components/pr-panel/pr-link.ts');
    expect(cfg).toContain(
      './client/components/pr-panel/pr-link.transcript-stub.ts',
    );
  });
});
