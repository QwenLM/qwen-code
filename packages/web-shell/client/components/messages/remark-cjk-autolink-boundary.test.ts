/**
 * @vitest-environment jsdom
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { Markdown } from './Markdown';
import {
  isCjkUrlBreakCode,
  remarkCjkAutolinkBoundary,
} from './remark-cjk-autolink-boundary';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function renderMarkdown(content: string): {
  container: HTMLDivElement;
  cleanup: () => void;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(
        I18nProvider,
        { language: 'zh-CN' },
        createElement(Markdown, { content }),
      ),
    );
  });
  return {
    container,
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe('remarkCjkAutolinkBoundary', () => {
  it('stops bare PR URL before full-width Chinese parenthesis and preserves trailing inline code', () => {
    const content =
      '- **上游 PR**：https://github.com/QwenLM/qwen-code/pull/21083（非 draft、`OPEN`、`MERGEABLE`）';
    const { container, cleanup } = renderMarkdown(content);
    try {
      const links = [...container.querySelectorAll('a')];
      expect(links).toHaveLength(1);
      expect(links[0]?.getAttribute('href')).toBe(
        'https://github.com/QwenLM/qwen-code/pull/21083',
      );
      expect(links[0]?.textContent).toBe(
        'https://github.com/QwenLM/qwen-code/pull/21083',
      );
      expect(
        [...container.querySelectorAll('code')].map((el) => el.textContent),
      ).toEqual(['OPEN', 'MERGEABLE']);
      expect(container.textContent).toContain(
        'https://github.com/QwenLM/qwen-code/pull/21083（非 draft、OPEN、MERGEABLE）',
      );
    } finally {
      cleanup();
    }
  });

  it('preserves inline code and strong emphasis immediately adjacent to CJK punctuation after a bare URL', () => {
    const content = [
      '状态：https://github.com/QwenLM/qwen-code/pull/21083（`OPEN`）',
      '',
      '加粗：**https://github.com/QwenLM/qwen-code/pull/21083**（说明）',
      '',
      '后续：https://example.com/a（**加粗**）与 https://a.example（https://b.example）',
    ].join('\n');
    const { container, cleanup } = renderMarkdown(content);
    try {
      const links = [...container.querySelectorAll('a')].map((link) => ({
        href: link.getAttribute('href'),
        text: link.textContent,
      }));
      expect(links).toEqual([
        {
          href: 'https://github.com/QwenLM/qwen-code/pull/21083',
          text: 'https://github.com/QwenLM/qwen-code/pull/21083',
        },
        {
          href: 'https://github.com/QwenLM/qwen-code/pull/21083',
          text: 'https://github.com/QwenLM/qwen-code/pull/21083',
        },
        {
          href: 'https://example.com/a',
          text: 'https://example.com/a',
        },
        {
          href: 'https://a.example',
          text: 'https://a.example',
        },
        {
          href: 'https://b.example',
          text: 'https://b.example',
        },
      ]);
      expect(container.querySelector('code')?.textContent).toBe('OPEN');
      expect(container.querySelector('strong a')?.getAttribute('href')).toBe(
        'https://github.com/QwenLM/qwen-code/pull/21083',
      );
      expect(
        [...container.querySelectorAll('strong')].map((el) => el.textContent),
      ).toContain('加粗');
    } finally {
      cleanup();
    }
  });

  it.each([
    ['参考（https://example.com/pr/1）', 'https://example.com/pr/1'],
    ['见 https://example.com/pr/1，详情', 'https://example.com/pr/1'],
    ['见 https://example.com/pr/1。', 'https://example.com/pr/1'],
    ['见 https://example.com/pr/1、下一条', 'https://example.com/pr/1'],
    ['见 https://example.com/pr/1；结束', 'https://example.com/pr/1'],
    ['见 https://example.com/pr/1：说明', 'https://example.com/pr/1'],
    ['见 https://example.com/pr/1【说明】', 'https://example.com/pr/1'],
    ['见 https://example.com/pr/1「说明」', 'https://example.com/pr/1'],
    ['见 https://example.com/pr/1《文档》', 'https://example.com/pr/1'],
    ['(https://example.com/pr/1)，见下文', 'https://example.com/pr/1'],
    ['https://example.com/a.）', 'https://example.com/a'],
    ['https://example.com/a).）', 'https://example.com/a'],
    ['https://example.com/a&amp;（中文）', 'https://example.com/a'],
    ['https://example.com/a&（说明）', 'https://example.com/a&'],
    ['https://example.com（说明）', 'https://example.com'],
  ])('truncates bare http(s) URL in %s', (markdown, expectedUrl) => {
    const { container, cleanup } = renderMarkdown(markdown);
    try {
      const link = container.querySelector('a');
      expect(link?.getAttribute('href')).toBe(expectedUrl);
      expect(link?.textContent).toBe(expectedUrl);
    } finally {
      cleanup();
    }
  });

  it('truncates www autolinks wrapped in full-width parentheses via the mdast fallback', () => {
    const content = [
      '（www.example.com）',
      '',
      '参考 www.example.com/docs（说明）',
      '',
      '（www.example.com/foo_(bar)）',
      '',
      '（www.example.com/foo.）',
    ].join('\n');
    const { container, cleanup } = renderMarkdown(content);
    try {
      const links = [...container.querySelectorAll('a')].map((a) => ({
        href: a.getAttribute('href'),
        text: a.textContent,
      }));
      expect(links).toEqual([
        { href: 'http://www.example.com', text: 'www.example.com' },
        { href: 'http://www.example.com/docs', text: 'www.example.com/docs' },
        {
          href: 'http://www.example.com/foo_(bar)',
          text: 'www.example.com/foo_(bar)',
        },
        { href: 'http://www.example.com/foo', text: 'www.example.com/foo' },
      ]);
      expect(container.textContent).toContain('（www.example.com/foo.）');
    } finally {
      cleanup();
    }
  });

  it('keeps balanced ASCII parentheses and CJK IRI path characters intact', () => {
    const content = [
      '维基：https://en.wikipedia.org/wiki/Markdown_(markup_language)（中文括号）',
      '',
      '中文路径：https://zh.wikipedia.org/wiki/中文（测试）',
      '',
      '词字符：https://ja.wikipedia.org/wiki/々〆〇（注）',
    ].join('\n');
    const { container, cleanup } = renderMarkdown(content);
    try {
      const links = [...container.querySelectorAll('a')].map((a) => ({
        href: a.getAttribute('href'),
        text: a.textContent,
      }));
      expect(links).toEqual([
        {
          href: 'https://en.wikipedia.org/wiki/Markdown_(markup_language)',
          text: 'https://en.wikipedia.org/wiki/Markdown_(markup_language)',
        },
        {
          href: 'https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87',
          text: 'https://zh.wikipedia.org/wiki/中文',
        },
        {
          href: 'https://ja.wikipedia.org/wiki/%E3%80%85%E3%80%86%E3%80%87',
          text: 'https://ja.wikipedia.org/wiki/々〆〇',
        },
      ]);
    } finally {
      cleanup();
    }
  });

  it('does not produce broken links when only scheme or bare www precedes CJK punctuation', () => {
    const { container, cleanup } = renderMarkdown(
      'https://（说明） 以及 （www.）',
    );
    try {
      expect(container.querySelectorAll('a')).toHaveLength(0);
      expect(container.textContent).toContain('https://（说明）');
      expect(container.textContent).toContain('（www.）');
    } finally {
      cleanup();
    }
  });

  it('leaves explicit markdown links and angle-bracket autolinks untouched', () => {
    const content = [
      '[#21083](https://github.com/QwenLM/qwen-code/pull/21083)（非 draft）',
      '',
      '<https://example.com/path（keep）>',
      '',
      '[https://example.com/path（keep）](https://example.com/path（keep）)',
    ].join('\n');
    const { container, cleanup } = renderMarkdown(content);
    try {
      const links = [...container.querySelectorAll('a')].map((a) => ({
        href: a.getAttribute('href'),
        text: a.textContent,
      }));
      expect(links).toEqual([
        {
          href: 'https://github.com/QwenLM/qwen-code/pull/21083',
          text: '#21083',
        },
        {
          href: 'https://example.com/path%EF%BC%88keep%EF%BC%89',
          text: 'https://example.com/path（keep）',
        },
        {
          href: 'https://example.com/path%EF%BC%88keep%EF%BC%89',
          text: 'https://example.com/path（keep）',
        },
      ]);
    } finally {
      cleanup();
    }
  });

  it('works inside GFM table cells', () => {
    const content = [
      '| Item | Link |',
      '| --- | --- |',
      '| PR | https://github.com/QwenLM/qwen-code/pull/21083（非 draft） |',
    ].join('\n');
    const { container, cleanup } = renderMarkdown(content);
    try {
      const link = container.querySelector('td a');
      expect(link?.getAttribute('href')).toBe(
        'https://github.com/QwenLM/qwen-code/pull/21083',
      );
      expect(link?.textContent).toBe(
        'https://github.com/QwenLM/qwen-code/pull/21083',
      );
    } finally {
      cleanup();
    }
  });

  it('does not mutate remark-gfm shared singletons for independent processors', () => {
    // First render with our plugin active.
    const first = renderMarkdown('https://example.com/a（中文）');
    first.cleanup();

    // A standalone ReactMarkdown with plain remarkGfm must retain upstream behavior.
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        createElement(
          ReactMarkdown,
          { remarkPlugins: [remarkGfm] },
          'https://example.com/a（中文）',
        ),
      );
    });
    try {
      expect(container.querySelector('a')?.textContent).toBe(
        'https://example.com/a（中文）',
      );
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('falls back cleanly at the mdast layer when micromark extensions are absent', () => {
    const transformer = remarkCjkAutolinkBoundary.call({
      data: () => ({}),
    });
    const tree = {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'link',
              title: null,
              url: 'https://github.com/QwenLM/qwen-code/pull/21083).（非',
              children: [
                {
                  type: 'text',
                  value: 'https://github.com/QwenLM/qwen-code/pull/21083).（非',
                },
              ],
            },
            {
              type: 'link',
              title: null,
              url: 'http://www.（bad）',
              children: [{ type: 'text', value: 'www.（bad）' }],
            },
          ],
        },
      ],
    };
    transformer(tree);
    expect(tree.children[0]?.children).toEqual([
      {
        type: 'link',
        title: null,
        url: 'https://github.com/QwenLM/qwen-code/pull/21083',
        children: [
          {
            type: 'text',
            value: 'https://github.com/QwenLM/qwen-code/pull/21083',
          },
        ],
      },
      { type: 'text', value: ').（非' },
      { type: 'text', value: 'www.（bad）' },
    ]);
  });

  it('classifies CJK punctuation break codes while preserving ideographs and word-forming marks', () => {
    expect(isCjkUrlBreakCode('（'.charCodeAt(0))).toBe(true);
    expect(isCjkUrlBreakCode('）'.charCodeAt(0))).toBe(true);
    expect(isCjkUrlBreakCode('。'.charCodeAt(0))).toBe(true);
    expect(isCjkUrlBreakCode('，'.charCodeAt(0))).toBe(true);
    expect(isCjkUrlBreakCode('【'.charCodeAt(0))).toBe(true);
    expect(isCjkUrlBreakCode('中'.charCodeAt(0))).toBe(false);
    expect(isCjkUrlBreakCode('々'.charCodeAt(0))).toBe(false);
    expect(isCjkUrlBreakCode('〆'.charCodeAt(0))).toBe(false);
    expect(isCjkUrlBreakCode('〇'.charCodeAt(0))).toBe(false);
    expect(isCjkUrlBreakCode(null)).toBe(false);
  });
});
