// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { parsePromptLink, takePromptLink } from './prompt-link';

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

  it('rejects commands after cleaning, oversized, hidden-only, and duplicate values', () => {
    for (const text of ['\u200b', '  \u200d/cmd', '!cmd', 'a'.repeat(8001)]) {
      expect(parse(text)?.text).toBe('');
    }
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
    expect(parse('hello', '/app/session/abc?workspace=ws-2')).toEqual({
      sessionId: 'abc',
      workspaceId: 'ws-2',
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
    ]) {
      expect(parsePromptLink(new URL(bad))).toBeUndefined();
    }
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
});
