/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  buildTrackedPromptLinkUrl,
  listenForPromptLinks,
  parsePromptLink,
  promptLinkWorkspaceId,
  takePromptLink,
  type ParsedPromptLink,
} from './prompt-link';

const parse = (text: string, path = '/') =>
  parsePromptLink(
    new URL(`https://example.org${path}#prompt=${encodeURIComponent(text)}`),
  );

describe('parsePromptLink', () => {
  it('strips hidden code points while preserving line breaks and legitimate emoji sequences', () => {
    expect(
      parse('a\u200b\u{e0061}\u202eb\u200d\r\n\u2028👩‍💻 ⚠️ ❤️ 1️⃣ 👩‍❤️‍👨 ☺\uFE0E'),
    ).toEqual({
      sessionId: undefined,
      workspaceId: undefined,
      text: 'ab\n\n👩‍💻 ⚠️ ❤️ 1️⃣ 👩‍❤️‍👨 ☺\uFE0E',
      removed: 4,
    });
  });

  it('strips smuggled or duplicate variation selectors outside valid emoji positions', () => {
    expect(parse('a\uFE0Fb')).toMatchObject({ text: 'ab', removed: 1 });
    expect(parse('a\uFE0Eb')).toMatchObject({ text: 'ab', removed: 1 });
    expect(parse('❤️\uFE0F')).toMatchObject({ text: '❤️', removed: 1 });
    expect(parse('a\u{E0100}b')).toMatchObject({ text: 'ab', removed: 1 });
  });

  it('preserves RGI tag-sequence flags and orthographic script joiners', () => {
    for (const flag of ['🏴󠁧󠁢󠁥󠁮󠁧󠁿', '🏴󠁧󠁢󠁳󠁣󠁴󠁿', '🏴󠁧󠁢󠁷󠁬󠁳󠁿']) {
      expect(parse(flag)).toEqual({
        sessionId: undefined,
        workspaceId: undefined,
        text: flag,
        removed: 0,
      });
    }
    for (const text of ['می\u200Cخواهم', 'क्\u200Cष', 'ක්\u200Dර']) {
      expect(parse(text)).toMatchObject({ text, removed: 0 });
    }
  });

  it('preserves a skin-tone ZWJ sequence and strips a tag smuggled after an RGI flag', () => {
    expect(parse('👩🏽‍💻')).toEqual({
      sessionId: undefined,
      workspaceId: undefined,
      text: '👩🏽‍💻',
      removed: 0,
    });
    expect(parse('🏴󠁧󠁢󠁥󠁮󠁧󠁿\u{E0061}')).toMatchObject({
      text: '🏴󠁧󠁢󠁥󠁮󠁧󠁿',
      removed: 1,
    });
  });

  it('still strips malformed or non-RGI tag sequences and non-script joiners', () => {
    expect(parse('🏴\u{E0061}')).toMatchObject({ text: '🏴', removed: 1 });
    expect(parse('🏴\u{E0061}\u{E0062}\u{E007F}')).toMatchObject({
      text: '🏴',
      removed: 3,
    });
    expect(parse('🏴\u{E0061}\u{E007F}\u{E0062}')).toMatchObject({
      text: '🏴',
      removed: 3,
    });
    expect(parse('x\u{E0061}\u{E007F}')).toMatchObject({
      text: 'x',
      removed: 2,
    });
    expect(parse('🏴\u{E0041}\u{E007F}')).toMatchObject({
      text: '🏴',
      removed: 2,
    });
    expect(parse('a\u200C/b')).toMatchObject({ text: 'a/b', removed: 1 });
  });

  it('rejects commands after cleaning, oversized, hidden-only, and duplicate values', () => {
    for (const text of ['\u200b', '  \u200d/cmd', '!cmd', 'a'.repeat(8001)]) {
      expect(parse(text)?.text).toBe('');
    }
    expect(
      parse('> [Quoted reply](qwen-quote://v1/m1)\n> excerpt\n\n/clear')?.text,
    ).toBe('');
    expect(parse('\u200b\u200b')).toMatchObject({ text: '', removed: 2 });
    expect(parse('x'.repeat(8000))?.text).toHaveLength(8000);
    expect(
      parsePromptLink(new URL('https://example.org/#prompt=a&prompt=b'))?.text,
    ).toBe('');
  });

  it('supports basePath deployments and workspace query params while rejecting non-chat routes', () => {
    expect(parse('hello', '/app/')).toEqual({
      sessionId: undefined,
      workspaceId: undefined,
      text: 'hello',
      removed: 0,
    });
    expect(parse('hello', '/app/session/')).toEqual({
      sessionId: undefined,
      workspaceId: undefined,
      text: 'hello',
      removed: 0,
    });
    expect(parse('hello', '/app/session/abc?workspace=ws-2')).toEqual({
      sessionId: 'abc',
      workspaceId: 'ws-2',
      text: 'hello',
      removed: 0,
    });
    expect(parse('hello', '/app/session/session/abc')).toEqual({
      sessionId: 'abc',
      workspaceId: undefined,
      text: 'hello',
      removed: 0,
    });
    expect(parse('hello', '/?workspace=ws-2')).toEqual({
      sessionId: undefined,
      workspaceId: 'ws-2',
      text: 'hello',
      removed: 0,
    });
    for (const bad of [
      'https://example.org/?prompt=text',
      'https://example.org/settings#prompt=text',
      'https://example.org/app/pr-watches#prompt=text',
      'https://example.org/?context=live#prompt=text',
      'https://example.org/?context=standalone#prompt=text',
      'https://example.org/session/#prompt=text',
      'https://example.org/session/%ZZ#prompt=text',
      'https://example.org/session/abc/extra#prompt=text',
      'https://example.org/session/abc/session#prompt=text',
      'https://example.org/session/abc/extra/session#prompt=text',
      'https://example.org/session/abc/extra/session/#prompt=text',
      'https://example.org/app/session/abc/extra#prompt=text',
      'https://example.org/app/session/abc/extra/#prompt=text',
      'https://example.org/app/session/abc/session#prompt=text',
      'https://example.org/app/session/abc/session/#prompt=text',
      'https://example.org/my/session/app/v2/#prompt=text',
    ]) {
      expect(parsePromptLink(new URL(bad))).toBeUndefined();
    }
  });
});

describe('promptLinkWorkspaceId', () => {
  const workspaces = [
    { id: 'ws-1', cwd: '/one' },
    { id: 'ws-2', cwd: '/two' },
  ];

  it('resolves the composer cwd to its workspace id', () => {
    expect(promptLinkWorkspaceId(workspaces, '/two')).toBe('ws-2');
    expect(promptLinkWorkspaceId(workspaces, '/missing')).toBeUndefined();
    expect(promptLinkWorkspaceId(workspaces, undefined)).toBeUndefined();
  });
});

describe('takePromptLink', () => {
  it('takes a fragment once without touching credentials or other params', () => {
    history.replaceState(
      { n: 1 },
      '',
      '/session/abc?x=1&workspace=ws-1#token=demo&prompt=a%2Bb',
    );
    expect(takePromptLink()).toEqual({
      sessionId: 'abc',
      workspaceId: 'ws-1',
      text: 'a+b',
      removed: 0,
    });
    expect(location.hash).toBe('#token=demo');
    expect(location.search).toBe('?x=1&workspace=ws-1');
    expect(history.state).toEqual({ n: 1 });
    expect(takePromptLink()).toBeUndefined();
  });

  it('consumes same-document prompt fragments on hashchange once', () => {
    history.replaceState(null, '', '/');
    const seen: ParsedPromptLink[] = [];
    const unsubscribe = listenForPromptLinks((link) => seen.push(link));
    history.replaceState(null, '', '/#prompt=Second%20document');
    window.dispatchEvent(new Event('hashchange'));
    expect(seen).toEqual([
      {
        sessionId: undefined,
        workspaceId: undefined,
        text: 'Second document',
        removed: 0,
      },
    ]);
    expect(location.hash).toBe('');
    window.dispatchEvent(new Event('hashchange'));
    expect(seen).toHaveLength(1);
    unsubscribe();
    history.replaceState(null, '', '/#prompt=After%20unsubscribe');
    window.dispatchEvent(new Event('hashchange'));
    expect(seen).toHaveLength(1);
    expect(location.hash).toBe('#prompt=After%20unsubscribe');
  });

  it('scrubs same-document prompt fragments without applying when disabled', () => {
    history.replaceState(null, '', '/');
    const seen: ParsedPromptLink[] = [];
    const unsubscribe = listenForPromptLinks(
      (link) => seen.push(link),
      () => false,
    );
    history.replaceState(null, '', '/#prompt=Hidden');
    window.dispatchEvent(new Event('hashchange'));
    expect(seen).toEqual([]);
    expect(location.hash).toBe('');
    unsubscribe();
  });

  it('parses, scrubs, and builds tracked #promptLink= URLs while rejecting duplicates or mixed params', () => {
    const validId = 'AbCdEfGh12345678_-';
    expect(
      parsePromptLink(
        new URL(
          `https://example.org/app/session/s-1?workspace=ws-1#promptLink=${validId}`,
        ),
      ),
    ).toEqual({
      sessionId: 's-1',
      workspaceId: 'ws-1',
      text: '',
      removed: 0,
      linkId: validId,
    });

    // Rejects malformed IDs, duplicates, and mixed prompt + promptLink.
    expect(
      parsePromptLink(new URL('https://example.org/#promptLink=short')),
    ).toEqual({
      sessionId: undefined,
      workspaceId: undefined,
      text: '',
      removed: 0,
    });
    expect(
      parsePromptLink(
        new URL(`https://example.org/#prompt=hello&promptLink=${validId}`),
      ),
    ).toEqual({
      sessionId: undefined,
      workspaceId: undefined,
      text: '',
      removed: 0,
    });

    // takePromptLink scrubs promptLink while preserving token.
    history.replaceState(
      { s: 1 },
      '',
      `/app?workspace=ws-2#token=t1&promptLink=${validId}`,
    );
    expect(takePromptLink()).toEqual({
      sessionId: undefined,
      workspaceId: 'ws-2',
      text: '',
      removed: 0,
      linkId: validId,
    });
    expect(location.hash).toBe('#token=t1');
    expect(history.state).toEqual({ s: 1 });

    // buildTrackedPromptLinkUrl preserves basePath and strips token/daemon query.
    expect(
      buildTrackedPromptLinkUrl(
        new URL('https://host.test/app/session/old?daemon=x#token=secret'),
        { id: validId, workspaceId: 'ws-2', sessionId: 's-9' },
      ),
    ).toBe(
      `https://host.test/app/session/s-9?workspace=ws-2#promptLink=${validId}`,
    );
    expect(
      buildTrackedPromptLinkUrl(
        new URL('https://host.test/app/settings#token=secret'),
        { id: validId, workspaceId: 'ws-2' },
      ),
    ).toBe(`https://host.test/app?workspace=ws-2#promptLink=${validId}`);
  });
});
