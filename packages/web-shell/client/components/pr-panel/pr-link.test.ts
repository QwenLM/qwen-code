// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { cleanup, renderHook } from '@testing-library/react';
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
} from './pr-link';

afterEach(cleanup);

describe('pr-link', () => {
  it('parses canonical, normalized, /files, /commits, GHES, and fragment PR URLs', () => {
    expect(
      parseGitHubPrUrl('https://github.com/QwenLM/qwen-code/pull/21419'),
    ).toEqual({
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      repoSlug: 'github.com/QwenLM/qwen-code',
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
      parseGitHubPrUrl('https://github.com/QwenLM/qwen-code/PULL/21419/FILES/'),
    ).toMatchObject({
      section: 'changes',
      url: 'https://github.com/QwenLM/qwen-code/pull/21419',
    });
    expect(
      parseGitHubPrUrl('https://GHES.Corp.Example:8443/org/repo.git/pull/7'),
    ).toMatchObject({
      host: 'ghes.corp.example:8443',
      repoSlug: 'ghes.corp.example:8443/org/repo.git',
      number: 7,
    });
    expect(
      parseGitHubPrUrl('https://github.com:443/org/repo/pull/9'),
    ).toMatchObject({ host: 'github.com', repoSlug: 'github.com/org/repo' });

    for (const [f, expected] of [
      ['issuecomment-12345', 'issuecomment-12345'],
      ['discussion_r999', 'discussion_r999'],
      ['pullrequestreview-777', 'pullrequestreview-777'],
      // Legacy review-comment anchors point at the same comment as
      // #discussion_r<id>, which is the anchor daemon comment URLs carry.
      ['r42', 'discussion_r42'],
    ] as const) {
      expect(
        parseGitHubPrUrl(`https://github.com/QwenLM/qwen-code/pull/21419#${f}`)
          ?.fragment,
      ).toBe(expected);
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
    window.addEventListener(OPEN_PR_PANEL_EVENT, onEvent, { once: true });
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

    const useProbe = () => ({
      opener: usePrLinkOpener(),
      inserter: usePrChatInserter(),
    });
    const bare = renderHook(useProbe);
    expect(bare.result.current.opener).toBeNull();
    expect(bare.result.current.inserter).toBeNull();
    bare.unmount();

    const openerFn = vi.fn(() => true);
    const inserterFn = vi.fn();
    const wired = renderHook(useProbe, {
      wrapper: ({ children }) =>
        createElement(
          PrLinkOpenerContext.Provider,
          { value: openerFn },
          createElement(
            PrChatInsertContext.Provider,
            { value: inserterFn },
            children,
          ),
        ),
    });
    expect(wired.result.current.opener).toBe(openerFn);
    expect(wired.result.current.inserter).toBe(inserterFn);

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
