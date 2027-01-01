// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, StrictMode, useLayoutEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { Markdown } from './messages/Markdown';
import { createConversationSearchSnippet } from '../utils/conversation-search-snippet';
import { buildReplyQuoteSearchMatch } from '../utils/reply-quote';
import { extractSelectionQuoteContext } from '../utils/selectionClipboard';
import { I18nProvider } from '../i18n';
import { useMessageLocate, type LocateFlashTarget } from './useMessageLocate';

class FakeHighlight {
  readonly ranges = new Set<Range>();
  add = (range: Range) => this.ranges.add(range);
  delete = (range: Range) => this.ranges.delete(range);
  get size() {
    return this.ranges.size;
  }
}

const TARGET: LocateFlashTarget = {
  messageId: 'a1',
  searchMatch: {
    snippet: 'Second copy of retry backoff with jitter.',
    matchStart: 15,
    matchEnd: 28,
  },
};
const row = (size: number): VirtualItem => ({
  key: 'row-a1',
  index: 0,
  start: 0,
  end: size,
  size,
  lane: 0,
});
const tick = (ms = 20) => act(() => vi.advanceTimersByTime(ms));

describe('useMessageLocate', () => {
  let root: Root | null = null;
  let host: HTMLDivElement;
  let highlights: Map<string, FakeHighlight>;

  beforeEach(() => {
    vi.useFakeTimers();
    highlights = new Map();
    vi.stubGlobal('Highlight', FakeHighlight);
    vi.stubGlobal('CSS', { highlights, supports: () => false });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountHarness(markdown?: string) {
    const scrollToOffset = vi.fn();
    const virtualizer = {
      scrollToOffset,
      shouldAdjustScrollPositionOnItemSizeChange: undefined,
    } as unknown as Virtualizer<HTMLElement, Element>;
    const scrollGeneration = { current: 1 };
    let api!: ReturnType<typeof useMessageLocate>;

    interface RenderOpts {
      showRow?: boolean;
      rowEpoch?: number;
      virtualItems?: VirtualItem[];
      strict?: boolean;
      flashOnMount?: boolean;
      flashClearOnMount?: boolean;
    }

    function Harness({
      showRow = false,
      rowEpoch = 1,
      virtualItems = [],
      flashOnMount = false,
      flashClearOnMount = false,
    }: RenderOpts) {
      const containerRef = useRef<HTMLDivElement | null>(null);
      api = useMessageLocate({
        containerRef,
        frozenViewportRef: { current: false },
        scrollGeneration,
        userScrollGeneration: { current: 0 },
        useVirtualScroll: true,
        virtualItems,
        virtualizer,
      });
      const fired = useRef(false);
      useLayoutEffect(() => {
        if (!(flashOnMount || flashClearOnMount) || fired.current) return;
        fired.current = true;
        api.flashMessage(TARGET, 'row-a1', 1, 0);
        if (flashClearOnMount) api.clearFlash();
      }, [flashClearOnMount, flashOnMount]);
      return (
        <div ref={containerRef} data-testid="scroll-container">
          {showRow && (
            <div key={rowEpoch} data-message-row-key="row-a1">
              {markdown ? (
                <I18nProvider language="en">
                  <Markdown source="assistant" content={markdown} />
                </I18nProvider>
              ) : (
                <div data-markdown-source="assistant">
                  <p>First copy of retry backoff.</p>
                  <p>Second copy of retry backoff with jitter.</p>
                </div>
              )}
            </div>
          )}
        </div>
      );
    }

    const render = (opts: RenderOpts) =>
      act(() => {
        const tree = <Harness {...opts} />;
        root!.render(opts.strict ? <StrictMode>{tree}</StrictMode> : tree);
      });
    return {
      render,
      renderRow: (opts: RenderOpts & { size?: number } = {}) =>
        render({
          ...opts,
          showRow: true,
          virtualItems: [row(opts.size ?? 80)],
        }),
      flash: (
        opts: { clear?: boolean; generation?: number; advance?: number } = {},
      ) =>
        act(() => {
          api.flashMessage(TARGET, 'row-a1', 1, 0);
          if (opts.clear) api.clearFlash();
          if (opts.generation !== undefined) {
            scrollGeneration.current = opts.generation;
          }
          vi.advanceTimersByTime(opts.advance ?? 20);
        }),
      getApi: () => api,
      unmount: () => {
        if (root) act(() => root!.unmount());
        root = null;
      },
    };
  }

  function goToPage(n: number) {
    const input = host.querySelector<HTMLInputElement>('[data-table-page]')!;
    input.focus();
    act(() => {
      input.value = String(n);
      input.blur();
    });
  }

  it.each([
    { page: 1, selector: 'td strong', text: '完成' },
    { page: 5, selector: 'td strong', text: '完成' },
    { page: 6, selector: 'td', text: 'https://example.org（名字）' },
  ])(
    'returns to a visible quote from page $page',
    ({ page, selector, text }) => {
      const rows = Array.from({ length: 501 }, (_, i) => `|row${i + 1}|`);
      rows[3] = '|**完成**|';
      rows[403] = '|**完成**|';
      rows[500] = '|https://example.org（[名字](https://docs.example)）|';
      const h = mountHarness('|Status|\n|---|\n' + rows.join('\n'));
      h.renderRow();
      const input = host.querySelector('input')!;
      goToPage(page);
      const range = document.createRange();
      range.selectNodeContents(host.querySelector(selector)!);
      const { renderedText, prefix, suffix } = extractSelectionQuoteContext(
        host,
        range,
      )!;
      expect(renderedText).toBe(text);
      const searchMatch = buildReplyQuoteSearchMatch({
        messageId: 'a1',
        text: renderedText,
        prefix,
        suffix,
      });
      goToPage(2);
      act(() => {
        h.getApi().flashMessage(
          { messageId: 'a1', searchMatch },
          'row-a1',
          1,
          0,
        );
        vi.advanceTimersByTime(20);
      });
      tick();
      expect(input.value).toBe(String(page));
      const [hit] = [...highlights.get('qwen-conversation-search')!.ranges];
      expect(hit.toString()).toBe(text);
    },
  );

  it.each([
    ['[link](https://example.org/alpha)', '6'],
    ['![alpha](/images/x.png)', '6'],
    ['$\\alpha$', '6'],
    ['alpha', '1'],
  ])('highlights the first visible raw hit after %s', (first, page) => {
    const content =
      `|A|\n|-|\n|${first}|\n` + '|other|\n'.repeat(499) + '|alpha|';
    const h = mountHarness(content);
    h.renderRow();
    act(() => {
      h.getApi().flashMessage(
        {
          messageId: 'a1',
          searchMatch: createConversationSearchSnippet(content, 'alpha')!,
        },
        'row-a1',
        1,
        0,
      );
      vi.advanceTimersByTime(20);
    });
    tick();
    expect(host.querySelector('input')?.value).toBe(page);
    const [hit] = [...highlights.get('qwen-conversation-search')!.ranges];
    expect(hit.toString()).toBe('alpha');
  });

  it('keeps the formula page when a hidden URL shares a row with an entity', () => {
    const content =
      '|A|\n|-|\n|$x^2$|\n' +
      '|other|\n'.repeat(499) +
      '|[link](https://example.org/x^2) x&#94;2|';
    const h = mountHarness(content);
    h.renderRow();
    goToPage(2);
    act(() => {
      h.getApi().flashMessage(
        {
          messageId: 'a1',
          searchMatch: createConversationSearchSnippet(content, 'x^2')!,
        },
        'row-a1',
        1,
        0,
      );
      vi.advanceTimersByTime(20);
    });
    tick();
    expect(host.querySelector('input')?.value).toBe('1');
    expect(host.querySelector('.katex-html')?.textContent).toBe('x2');
  });

  it('reveals a raw formula search hit even when the visible text differs', () => {
    const content =
      '|A|\n|-|\n|x&#94;2|\n' +
      '|other|\n'.repeat(499) +
      '|' +
      'a'.repeat(70) +
      '$x^2$' +
      'b'.repeat(150) +
      '|';
    const h = mountHarness(content);
    h.renderRow();
    act(() => {
      h.getApi().flashMessage(
        {
          messageId: 'a1',
          searchMatch: createConversationSearchSnippet(content, 'x^2')!,
        },
        'row-a1',
        1,
        0,
      );
      vi.advanceTimersByTime(20);
    });
    tick();
    expect(host.querySelector('input')?.value).toBe('6');
    expect(host.querySelector('.katex-html')?.textContent).toBe('x2');
  });

  it('locates visible KaTeX rather than matching hidden image alt text', () => {
    const h = mountHarness(
      '|A|\n|-|\n|![x2](/images/x.png)|\n' +
        '|other|\n'.repeat(499) +
        '|$x^2$|',
    );
    h.renderRow();
    expect(host.querySelector('img[alt="x2"]')).not.toBeNull();
    act(() => {
      h.getApi().flashMessage(
        {
          messageId: 'a1',
          searchMatch: { snippet: 'x2', matchStart: 0, matchEnd: 2 },
        },
        'row-a1',
        1,
        0,
      );
      vi.advanceTimersByTime(20);
    });
    tick();
    expect(host.querySelector('input')?.value).toBe('6');
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
  });

  it('scores visible relative-image fallback text against earlier math', () => {
    const h = mountHarness(
      '|A|\n|-|\n|$x^2$|\n' +
        '|other|\n'.repeat(499) +
        '|target ![x2](./x.png)|',
    );
    h.renderRow();
    act(() => {
      h.getApi().flashMessage(
        {
          messageId: 'a1',
          searchMatch: { snippet: 'target x2', matchStart: 7, matchEnd: 9 },
        },
        'row-a1',
        1,
        0,
      );
      vi.advanceTimersByTime(20);
    });
    tick();
    expect(host.querySelector('input')?.value).toBe('6');
    expect(host.querySelector('[data-markdown-image-alt]')?.textContent).toBe(
      'x2',
    );
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
  });

  it('restores a previously failed image label when jumping from a duplicate on another page', () => {
    const h = mountHarness(
      '|A|\n|-|\n|First copy of retry backoff.|\n' +
        '|other|\n'.repeat(499) +
        '|Second copy of ![retry backoff](</images/缺失 file.png>) with jitter.|',
    );
    h.renderRow();
    const input = host.querySelector('input')!;
    h.flash();
    tick();
    expect(input.value).toBe('1');
    tick(1600);
    goToPage(6);
    act(() => {
      host.querySelector('img')!.dispatchEvent(new Event('error'));
    });
    expect(host.querySelector('[data-markdown-image-alt]')?.textContent).toBe(
      'retry backoff',
    );
    goToPage(1);
    h.flash();
    tick();
    expect(input.value).toBe('6');
    const [range] = [...highlights.get('qwen-conversation-search')!.ranges];
    expect(range.toString()).toBe('retry backoff');
    expect(
      range.startContainer.parentElement?.closest('td')?.textContent,
    ).toContain('Second copy');
  });

  it('locates the displayed encoded relative path with empty alt', () => {
    const h = mountHarness(
      '|A|\n|-|\n' + '|other|\n'.repeat(500) + '|![](<./缺失 file.png>)|',
    );
    h.renderRow();
    const input = host.querySelector('input')!;
    goToPage(6);
    const snippet = host.querySelector(
      '[data-markdown-image-alt]',
    )!.textContent!;
    expect(snippet).toContain('%20');
    goToPage(1);
    act(() => {
      h.getApi().flashMessage(
        {
          messageId: 'a1',
          searchMatch: { snippet, matchStart: 0, matchEnd: snippet.length },
        },
        'row-a1',
        1,
        0,
      );
      vi.advanceTimersByTime(20);
    });
    tick();
    expect(input.value).toBe('6');
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
  });

  it('can still reveal a local image fallback path', () => {
    const h = mountHarness(
      '|A|\n|-|\n' +
        '|other|\n'.repeat(500) +
        '|![label](</tmp/retry backoff.png>)|',
    );
    h.renderRow();
    h.flash();
    tick();
    expect(host.querySelector('input')?.value).toBe('6');
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
  });

  it('keeps row boundaries when a cell contains a decoded newline', () => {
    const h = mountHarness(
      '|A|\n|-|\n|a&#10;b|\n' +
        '|other|\n'.repeat(98) +
        '|Second copy of retry backoff with jitter.|\n' +
        '|other|\n'.repeat(401),
    );
    h.renderRow();
    h.flash();
    tick();
    expect(host.querySelector('input')?.value).toBe('1');
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
  });

  it('ignores link destinations when locating a visible quote', () => {
    const h = mountHarness(
      '|A|\n|-|\n|[link](<https://example.org/Second copy of retry backoff with jitter.>)|\n' +
        '|other|\n'.repeat(499) +
        '|Second copy of retry backoff with jitter.|',
    );
    h.renderRow();
    expect(host.textContent).not.toContain('retry backoff');
    h.flash();
    tick();
    expect(host.querySelector('input')?.value).toBe('6');
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
  });

  it.each(['retry backoff', 'retry **backoff**'])(
    'reveals and highlights %s on the last table page',
    (phrase) => {
      const h = mountHarness(
        '|A|\n|-|\n|First copy of retry backoff.|\n' +
          '|Second copy of retrybackoff with jitter.|\n' +
          '|other|\n'.repeat(498) +
          `|Second copy of ${phrase} with jitter.|`,
      );
      h.renderRow();
      expect(host.textContent).toContain('First copy of retry backoff');
      h.flash();
      tick();
      expect(host.querySelector('input')?.value).toBe('6');
      const highlight = highlights.get('qwen-conversation-search');
      expect([...highlight!.ranges][0].toString()).toBe('retry backoff');
    },
  );

  it('highlights a quote on row mount without remount resurrection', () => {
    const h = mountHarness();
    h.render({ showRow: false });
    h.flash();
    expect(h.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlights.size).toBe(0);
    h.renderRow();
    tick();
    const active = highlights.get('qwen-conversation-search');
    expect(active?.size).toBe(1);
    const [range] = [...active!.ranges];
    expect(range?.toString()).toBe('retry backoff');
    expect(range?.startContainer.textContent).toContain('Second copy');
    tick(1600);
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
    h.renderRow({ rowEpoch: 2, size: 84 });
    tick(50);
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
  });
  it('dismisses on Escape/clearFlash and prevents pending rAF resurrection', () => {
    const h = mountHarness();
    h.renderRow();
    h.flash({ clear: true, advance: 50 });
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
    h.flash();
    tick();
    expect(highlights.get('qwen-conversation-search')?.size).toBe(1);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
    h.renderRow({ rowEpoch: 2, size: 90 });
    tick(50);
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
  });

  it.each([
    ['layout flash', { flashOnMount: true }, false, true],
    ['cleared flash', { flashClearOnMount: true }, false, false],
    ['mount clearFlash', { flashOnMount: true }, true, false],
  ] as const)('StrictMode keeps %s safe', (_name, opts, clearAfter, active) => {
    const h = mountHarness();
    h.renderRow({ strict: true, ...opts });
    if (clearAfter) {
      act(() => {
        h.getApi().clearFlash();
        vi.advanceTimersByTime(50);
      });
    } else {
      tick();
      tick();
    }
    expect(h.getApi().flashTarget?.messageId ?? null).toBe(
      active ? 'a1' : null,
    );
    expect(highlights.size).toBe(active ? 1 : 0);
  });
  it('drops a pending flash when scroll generation changes first', () => {
    const h = mountHarness();
    h.renderRow();
    h.flash({ generation: 2, advance: 50 });
    expect(h.getApi().flashTarget).toBeNull();
    expect(highlights.size).toBe(0);
  });
  it('cancels a pending flash frame on unmount', () => {
    const h = mountHarness();
    h.renderRow({ flashOnMount: true });
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');
    h.unmount();
    expect(cancelSpy).toHaveBeenCalled();
    tick(50);
    expect(highlights.size).toBe(0);
  });
  it('degrades gracefully when quoted text is gone', () => {
    const h = mountHarness();
    h.renderRow();
    expect(() => {
      act(() => {
        h.getApi().flashMessage(
          {
            messageId: 'a1',
            searchMatch: {
              snippet: 'deleted phrase that no longer exists',
              matchStart: 0,
              matchEnd: 14,
            },
          },
          'row-a1',
          1,
          0,
        );
        vi.advanceTimersByTime(50);
      });
    }).not.toThrow();
    expect(h.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlights.size).toBe(0);
  });
});
