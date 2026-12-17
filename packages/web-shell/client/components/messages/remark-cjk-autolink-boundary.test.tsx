/**
 * @vitest-environment jsdom
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { Markdown } from './Markdown';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | undefined;

function renderMd(content: string): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(
        I18nProvider,
        { language: 'en' },
        createElement(Markdown, { content }),
      ),
    );
  });
  return container;
}

afterEach(() => {
  container?.remove();
  container = undefined;
});

describe('CJK boundary for GFM autolinks', () => {
  it('does not absorb CJK prose glued after a bare URL', () => {
    const c = renderMd('详情见https://example.com/foo即可');
    const anchors = c.querySelectorAll('a');
    expect(anchors).toHaveLength(1);
    expect(anchors[0].getAttribute('href')).toBe('https://example.com/foo');
    expect(anchors[0].textContent).toBe('https://example.com/foo');
    expect(c.textContent).toBe('详情见https://example.com/foo即可');
  });

  it('trims a fullwidth parenthesis glued after an anchor-style URL', () => {
    const c = renderMd(
      '链接：https://github.com/QwenLM/qwen-code/issues/6112#issuecomment-7306735510（以你的账号 发布）',
    );
    const anchor = c.querySelector('a')!;
    expect(anchor.getAttribute('href')).toBe(
      'https://github.com/QwenLM/qwen-code/issues/6112#issuecomment-7306735510',
    );
    expect(anchor.textContent).toBe(
      'https://github.com/QwenLM/qwen-code/issues/6112#issuecomment-7306735510',
    );
    expect(c.textContent).toContain('（以你的账号');
  });

  it('demotes a match whose host is entirely non-ASCII', () => {
    const c = renderMd('详情见https://中文后续');
    expect(c.querySelectorAll('a')).toHaveLength(0);
    expect(c.textContent).toBe('详情见https://中文后续');
  });

  it('leaves URLs separated from CJK prose by an ASCII space untouched', () => {
    const c = renderMd('详情见 https://example.com/foo 即可');
    const anchors = c.querySelectorAll('a');
    expect(anchors).toHaveLength(1);
    expect(anchors[0].getAttribute('href')).toBe('https://example.com/foo');
  });

  it('keeps explicit markdown links with CJK destinations intact', () => {
    const c = renderMd('[中文标题](https://zh.wikipedia.org/wiki/猫咪)');
    const anchor = c.querySelector('a')!;
    expect(anchor.textContent).toBe('中文标题');
    expect(decodeURIComponent(anchor.getAttribute('href')!)).toBe(
      'https://zh.wikipedia.org/wiki/猫咪',
    );
  });

  it('keeps angle-bracket autolinks with CJK destinations intact', () => {
    const c = renderMd('<https://zh.wikipedia.org/wiki/猫咪>');
    const anchor = c.querySelector('a')!;
    expect(anchor.textContent).toBe('https://zh.wikipedia.org/wiki/猫咪');
    expect(decodeURIComponent(anchor.getAttribute('href')!)).toBe(
      'https://zh.wikipedia.org/wiki/猫咪',
    );
  });

  it('keeps ASCII trailing punctuation handling per GFM rules', () => {
    const c = renderMd('see https://example.com/foo, next');
    const anchor = c.querySelector('a')!;
    expect(anchor.getAttribute('href')).toBe('https://example.com/foo');
    expect(c.textContent).toContain('foo, next');
  });

  it('leaves email autolinks untouched', () => {
    const c = renderMd('联系 someone@example.com。后续文本');
    const anchor = c.querySelector('a')!;
    expect(anchor.getAttribute('href')).toBe('mailto:someone@example.com');
    expect(anchor.textContent).toBe('someone@example.com');
    expect(c.textContent).toContain('。后续文本');
  });
});
