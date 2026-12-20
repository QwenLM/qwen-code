// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TurndownService from 'turndown';
import { WebShellCustomizationProvider } from '../../customization';
import { getTranslator, I18nProvider } from '../../i18n';
import {
  getReplySelectionRange,
  getSelectedReplyContent,
} from '../../utils/selectionClipboard';
import { getSelectedReplyText as getTranscriptSelectedReplyText } from '../../utils/selectionClipboard.transcript-stub';
import { OpenTrajectory } from '../../trajectory/TrajectoryLink';
import type { SessionContentGenerator } from './AssistantMessage';
import { WebShellPortalRootContext } from '../../portalRoot';
import styles from './AssistantMessage.module.css';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
  };
});

const {
  AssistantMessage,
  ThinkingMessage,
  formatThinkingDuration,
  getThinkingSummaryKey,
} = await import('./AssistantMessage');
const { ModRowAsker, ModRowAskerContext } = await import('./mod-rows');
const { ModAssistantMessage, ModRowsProvider } = await import(
  './ModAssistantMessage'
);

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function render(
  node: ReactNode,
  language: 'en' | 'zh-CN' | 'zh-TW' = 'en',
  renderMode: TranscriptRenderMode = 'interactive',
  documentExpanded = true,
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <TranscriptRenderModeProvider value={renderMode}>
          <TranscriptDocumentExpandedProvider value={documentExpanded}>
            {node}
          </TranscriptDocumentExpandedProvider>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function renderCompletedThinking(
  durationMs: number,
  language: 'en' | 'zh-CN' = 'en',
): HTMLElement {
  vi.setSystemTime(0);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const tree = (isStreaming: boolean) => (
    <I18nProvider language={language}>
      <ThinkingMessage
        content="private chain of thought"
        isStreaming={isStreaming}
        timestamp={0}
      />
    </I18nProvider>
  );
  act(() => root.render(tree(true)));
  vi.setSystemTime(durationMs);
  act(() => root.render(tree(false)));
  return container;
}

describe('AssistantMessage thinking logic', () => {
  it('uses the running summary while streaming before answer content', () => {
    expect(getThinkingSummaryKey({ isStreaming: true })).toBe(
      'thinking.running',
    );
  });

  it('uses the finished summary after streaming ends', () => {
    expect(getThinkingSummaryKey({ isStreaming: false })).toBe('thinking.done');
    expect(getThinkingSummaryKey({})).toBe('thinking.done');
    expect(getThinkingSummaryKey({ durationMs: 999 })).toBe(
      'thinking.doneBriefly',
    );
    expect(getThinkingSummaryKey({ durationMs: 1000 })).toBe('thinking.done');
  });

  it('formats thinking durations', () => {
    expect(formatThinkingDuration(-1000)).toBe('1s');
    expect(formatThinkingDuration(0)).toBe('1s');
    expect(formatThinkingDuration(1499)).toBe('1s');
    expect(formatThinkingDuration(59_400)).toBe('59s');
    expect(formatThinkingDuration(65_000)).toBe('1m 5s');
    expect(formatThinkingDuration(120_000)).toBe('2m');
  });

  it('keeps replayed completed thinking durationless', () => {
    const container = render(
      <ThinkingMessage content="private chain of thought" timestamp={0} />,
    );

    expect(container.textContent).toContain('Done thinking');
    expect(container.textContent).not.toContain('Thought for');
  });

  it('keeps thinking content expanded and inert in document mode', () => {
    const container = render(
      <ThinkingMessage content="document thinking detail" timestamp={0} />,
      'en',
      'document',
    );

    expect(container.textContent).toContain('document thinking detail');
    expect(container.querySelector('[aria-expanded]')).toBeNull();
  });

  it('honors the document-wide collapsed state without enabling controls', () => {
    const container = render(
      <ThinkingMessage content="document thinking detail" timestamp={0} />,
      'en',
      'document',
      false,
    );

    expect(container.textContent).not.toContain('document thinking detail');
    expect(container.querySelector('button')?.hasAttribute('disabled')).toBe(
      true,
    );
  });

  it.each([
    [999, 'Thought briefly'],
    [1000, 'Thought for 1s'],
  ] as const)(
    'shows the completed label for a %dms live thought',
    (durationMs, expectedLabel) => {
      const container = renderCompletedThinking(durationMs);

      expect(container.textContent).toContain(expectedLabel);
      const toggle = container.querySelector<HTMLButtonElement>('button');
      act(() => toggle?.click());
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(container.textContent).toContain(expectedLabel);
    },
  );

  it('localizes a brief completed thought in Simplified Chinese', () => {
    const container = renderCompletedThinking(999, 'zh-CN');

    expect(container.textContent).toContain('思考片刻');
  });

  it('offers the zh-TW thought translation and asks for Traditional Chinese', async () => {
    const prompts: string[] = [];
    const generateContent: SessionContentGenerator = async function* (prompt) {
      prompts.push(prompt);
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'r1',
        seq: 0,
        text: '譯文',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'r1',
        model: 'fast-model',
        modelSource: 'fast' as const,
        inputTokens: 1,
        outputTokens: 1,
      };
    };
    const container = render(
      <ThinkingMessage
        content="zh-TW thought to translate"
        timestamp={0}
        generateContent={generateContent}
      />,
      'zh-TW',
    );
    const button =
      container.querySelector<HTMLButtonElement>('button[title="翻譯"]');
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    expect(prompts[0]).toContain('into Traditional Chinese');
  });

  it('keeps the duration while thinking is running', () => {
    vi.setSystemTime(2_000);

    const container = render(
      <ThinkingMessage
        content="private chain of thought"
        isStreaming
        timestamp={0}
      />,
    );

    expect(container.textContent).toContain('Thinking 2s');
    expect(container.textContent).not.toContain('private chain of thought');

    const toggle = container.querySelector<HTMLButtonElement>('button');
    act(() => toggle?.parentElement?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('private chain of thought');

    act(() => toggle?.parentElement?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('private chain of thought');
  });

  it('does not recreate the elapsed timer on every streamed chunk', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const tree = (content: string, isStreaming: boolean) => (
      <I18nProvider language="en">
        <ThinkingMessage
          content={content}
          isStreaming={isStreaming}
          timestamp={0}
        />
      </I18nProvider>
    );
    act(() => root.render(tree('first', true)));
    const intervalCountAfterMount = setIntervalSpy.mock.calls.length;

    act(() => root.render(tree('first second', true)));
    act(() => root.render(tree('first second third', true)));

    expect(setIntervalSpy.mock.calls.length).toBe(intervalCountAfterMount);
  });

  it('does not start the elapsed timer for undefined content', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const intervalCountBeforeRender = setIntervalSpy.mock.calls.length;

    act(() =>
      root.render(
        <I18nProvider language="en">
          <ThinkingMessage
            content={undefined as unknown as string}
            isStreaming
            timestamp={0}
          />
        </I18nProvider>,
      ),
    );

    expect(setIntervalSpy.mock.calls.length).toBe(intervalCountBeforeRender);
  });

  it('only translates completed thinking and reuses the in-memory result', async () => {
    const generateContent = vi.fn(async function* () {
      yield {
        v: 1 as const,
        type: 'started' as const,
        requestId: 'request-1',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
      yield {
        v: 1 as const,
        type: 'thinking' as const,
        requestId: 'request-1',
      };
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'request-1',
        seq: 0,
        text: '翻译结果',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'request-1',
        model: 'fast-model',
        modelSource: 'fast' as const,
        inputTokens: 12,
        outputTokens: 4,
      };
    });
    const container = render(
      <ThinkingMessage
        content="private chain of thought"
        generateContent={generateContent}
      />,
      'zh-CN',
    );
    const translateButton =
      container.querySelector<HTMLButtonElement>('button[title="翻译"]');
    expect(translateButton).not.toBeNull();
    expect(translateButton?.tagName).toBe('BUTTON');

    const thinkingToggle = container.querySelector<HTMLButtonElement>(
      'button[title="展开思考"]',
    );
    act(() => thinkingToggle?.click());

    await act(async () => translateButton?.click());
    expect(document.body.textContent).toContain('翻译结果');
    expect(document.body.textContent).toContain('发送 Token：12');
    expect(document.body.textContent).toContain('生成 Token：4');

    const closeButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === '关闭');
    expect(closeButton?.disabled).toBe(false);
    act(() => closeButton?.click());
    expect(document.body.textContent).not.toContain('思考翻译');

    await act(async () => translateButton?.click());
    expect(generateContent).toHaveBeenCalledTimes(1);

    const retranslateButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === '重新翻译');
    await act(async () => retranslateButton?.click());
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it('only offers translation when the UI language is Chinese', () => {
    const container = render(
      <ThinkingMessage
        content="private chain of thought"
        generateContent={async function* () {}}
      />,
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title="Expand thinking"]')
        ?.click(),
    );
    expect(container.querySelector('button[title="Translate"]')).toBeNull();
  });

  it('shows a failure when generation completes without translated text', async () => {
    const generateContent = async function* () {
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'empty-translation',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
    };
    const container = render(
      <ThinkingMessage
        content="private chain of thought that fails"
        generateContent={generateContent}
      />,
      'zh-CN',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="翻译"]')
        ?.click();
    });

    expect(document.body.textContent).toContain('翻译失败');
    expect(document.body.textContent).not.toContain('正在翻译…');
  });

  it('cancels an in-flight translation from the popover footer', async () => {
    let requestSignal: AbortSignal | undefined;
    const generateContent = vi.fn(async function* (
      _prompt: string,
      opts?: { signal?: AbortSignal },
    ) {
      requestSignal = opts?.signal;
      yield {
        v: 1 as const,
        type: 'started' as const,
        requestId: 'cancel-translation',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
      await new Promise<void>((resolve) => {
        requestSignal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const container = render(
      <ThinkingMessage
        content="private chain of thought to cancel"
        generateContent={generateContent}
      />,
      'zh-CN',
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="翻译"]')
        ?.click();
    });
    const cancelButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === '取消');
    expect(cancelButton?.disabled).toBe(false);
    await act(async () => cancelButton?.click());

    expect(requestSignal?.aborted).toBe(true);
    expect(document.body.textContent).not.toContain('思考翻译');
  });

  it('shows a thinking status when generation emits thinking', async () => {
    let continueGeneration: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      continueGeneration = resolve;
    });
    const generateContent = async function* () {
      yield {
        v: 1 as const,
        type: 'started' as const,
        requestId: 'request-thinking',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
      yield {
        v: 1 as const,
        type: 'thinking' as const,
        requestId: 'request-thinking',
      };
      await gate;
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'request-thinking',
        seq: 0,
        text: '翻译结果',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'request-thinking',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
    };
    const container = render(
      <ThinkingMessage
        content="private chain of thought with thinking status"
        generateContent={generateContent}
      />,
      'zh-CN',
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title="展开思考"]')
        ?.click(),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[title="翻译"]')
        ?.click();
    });
    expect(document.body.textContent).toContain('思考中…');

    await act(async () => continueGeneration?.());
    expect(document.body.textContent).toContain('翻译结果');
  });

  it('does not offer translation while thinking is streaming', () => {
    const container = render(
      <ThinkingMessage
        content="private chain of thought"
        isStreaming
        generateContent={async function* () {}}
      />,
      'zh-CN',
    );

    expect(container.querySelector('button[title="翻译"]')).toBeNull();
  });
});

describe('AssistantMessage streaming markdown', () => {
  it('limits intermediate renders and flushes final content immediately', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const tree = (content: string, isStreaming: boolean) => (
      <I18nProvider language="en">
        <AssistantMessage content={content} isStreaming={isStreaming} />
      </I18nProvider>
    );

    act(() => root.render(tree('first', true)));
    act(() => root.render(tree('first second', true)));
    expect(container.textContent).toContain('first');
    expect(container.textContent).not.toContain('second');

    act(() => vi.advanceTimersByTime(80));
    expect(container.textContent).toContain('first second');

    act(() => root.render(tree('first second final', false)));
    expect(container.textContent).toContain('first second final');
  });

  it('shows non-monotonic streaming content immediately', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const tree = (content: string, isStreaming: boolean) => (
      <I18nProvider language="en">
        <AssistantMessage content={content} isStreaming={isStreaming} />
      </I18nProvider>
    );

    act(() => root.render(tree('old response text', true)));
    expect(container.textContent).toContain('old response text');

    act(() => root.render(tree('new unrelated text', true)));
    expect(container.textContent).toContain('new unrelated text');
    expect(container.textContent).not.toContain('old response text');
  });
});

describe('AssistantMessage footer tooltips', () => {
  it.each([
    [
      'en',
      [
        'Copy content',
        'Copy Markdown source',
        'Satisfied',
        'Not satisfied',
        'New chat from here',
      ],
    ],
    [
      'zh-CN',
      ['复制内容', '复制 Markdown 源文', '满意', '不满意', '从此处新建对话'],
    ],
  ] as const)(
    'shows localized tooltips in the Web Shell portal on keyboard focus in %s',
    async (language, labels) => {
      const portal = document.createElement('div');
      document.body.appendChild(portal);
      try {
        const container = render(
          <WebShellPortalRootContext.Provider value={portal}>
            <AssistantMessage
              content="answer"
              showFooterActions
              showAssistantFeedback
              showBranchAction
              onBranchSession={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>,
          language,
        );
        expect(container.querySelector('.lucide-split')).not.toBeNull();
        for (const label of labels) {
          const button = container.querySelector<HTMLButtonElement>(
            `button[aria-label="${label}"]`,
          )!;
          expect(button).not.toBeNull();
          expect(button.hasAttribute('title')).toBe(false);
          await act(async () => button.focus());
          const tooltip = portal.querySelector('[role="tooltip"]')!;
          expect(tooltip?.textContent).toBe(label);
          expect(button.getAttribute('aria-describedby')).toBe(tooltip.id);
          expect(container.querySelector('[role="tooltip"]')).toBeNull();
          await act(async () => button.blur());
        }
      } finally {
        portal.remove();
      }
    },
  );
});

describe('AssistantMessage branch action', () => {
  it('disables the selected action while the branch request is pending', async () => {
    let resolveBranch!: () => void;
    const onBranchSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveBranch = resolve;
        }),
    );
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showBranchAction
        onBranchSession={onBranchSession}
      />,
    );
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New chat from here"]',
    );

    act(() => button?.click());
    expect(button?.disabled).toBe(true);
    expect(onBranchSession).toHaveBeenCalledOnce();

    await act(async () => resolveBranch());
    expect(button?.disabled).toBe(false);
  });

  it('does not leak host branch handler rejections', async () => {
    const onBranchSession = vi
      .fn()
      .mockRejectedValue(new Error('host failure'));
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    try {
      const container = render(
        <AssistantMessage
          content="answer"
          showFooterActions
          showBranchAction
          onBranchSession={onBranchSession}
        />,
      );
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="New chat from here"]',
      );

      await act(async () => {
        button?.click();
      });
      // Flush microtasks so a leaked rejection would surface.
      await act(async () => {});

      expect(onBranchSession).toHaveBeenCalledOnce();
      expect(button?.disabled).toBe(false);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
    }
  });
});

describe('AssistantMessage markdown tables', () => {
  const tableMarkdown = [
    '| Team | Score |',
    '| --- | ---: |',
    '| Alpha | 10 |',
  ].join('\n');

  it('uses advanced tables when configured', () => {
    const container = render(
      <WebShellCustomizationProvider value={{ markdownTableMode: 'advanced' }}>
        <AssistantMessage content={tableMarkdown} />
      </WebShellCustomizationProvider>,
    );

    expect(
      container.querySelector(
        '[data-selection-copy-table] button[aria-label="Copy"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="View details for row 1"]'),
    ).not.toBeNull();
  });

  it('keeps streaming assistant tables plain', () => {
    const container = render(
      <AssistantMessage content={tableMarkdown} isStreaming />,
    );

    expect(container.querySelector('table')).not.toBeNull();
    expect(
      container.querySelector(
        '[data-selection-copy-table] button[aria-label="Copy"]',
      ),
    ).toBeNull();
  });
});

describe('AssistantMessage Mod rows', () => {
  const answered = (text: string, isFirstOfReply = true) =>
    vi.fn(async () => ({
      status: 'answered' as const,
      props: { text, isFirstOfReply },
    }));

  it("draws the Mods' rewrite of a complete reply and copies the original", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const ask = answered('**你好**', false);
      const content = '**Hello**';
      const container = render(
        <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
          <ModRowsProvider
            messages={[
              { id: 'earlier', role: 'assistant', content: 'Earlier' },
              { id: 'reply', role: 'assistant', content },
            ]}
          >
            <ModAssistantMessage
              messageId="reply"
              content={content}
              showFooterActions
            />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>,
      );
      await act(async () => {});
      expect(ask).toHaveBeenCalledWith({
        component: 'AssistantMessage',
        props: { text: '**Hello**', isFirstOfReply: false },
      });
      const body = container.querySelector(`.${styles.content}`)!;
      expect(body.textContent).toBe('你好');
      expect(container.querySelector('[hidden]')?.textContent).toBe('Hello');
      for (const [label, expected] of [
        ['Copy content', 'Hello'],
        ['Copy Markdown source', '**Hello**'],
      ]) {
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
            .click(),
        );
        expect(writeText).toHaveBeenLastCalledWith(expected);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to the raw source when the original is only a blocked image', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const ask = answered('rewritten', false);
      const content = '![](https://example.com/a.png)';
      const container = render(
        <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
          <ModRowsProvider
            messages={[{ id: 'reply', role: 'assistant', content }]}
          >
            <ModAssistantMessage
              messageId="reply"
              content={content}
              showFooterActions
            />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>,
      );
      await act(async () => {});
      // The hidden document-mode copy source renders the fallback chip; its
      // text must not defeat the empty-extraction raw-markdown fallback.
      expect(container.querySelector('[hidden]')?.textContent).toBe(
        'Failed to load',
      );
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Copy content"]',
          )!
          .click(),
      );
      expect(writeText).toHaveBeenLastCalledWith(content);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('asks for a reply only once it is complete and on screen, and keeps the answer off it', async () => {
    const observers: Array<
      (entries: Array<{ isIntersecting: boolean }>) => void
    > = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(
          callback: (entries: Array<{ isIntersecting: boolean }>) => void,
        ) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const ask = answered('你好');
      const asker = new ModRowAsker(ask);
      const reply = (isStreaming: boolean) => (
        <ModRowAskerContext.Provider value={asker}>
          <ModRowsProvider
            messages={[{ id: 'reply', role: 'assistant', content: 'Hello' }]}
          >
            <ModAssistantMessage
              messageId="reply"
              content="Hello"
              isStreaming={isStreaming}
            />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>
      );
      render(reply(true));
      expect(observers).toHaveLength(0);
      const container = render(reply(false));
      const body = () =>
        container.querySelector(`.${styles.content}`)!.textContent;
      act(() => observers[0]!([{ isIntersecting: false }]));
      expect(ask).not.toHaveBeenCalled();
      await act(async () => observers[0]!([{ isIntersecting: true }]));
      expect(ask).toHaveBeenCalledOnce();
      expect(body()).toBe('你好');
      act(() => observers[0]!([{ isIntersecting: false }]));
      expect(body()).toBe('你好');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('draws a reply as it is without a Mod row asker', () => {
    const container = render(<AssistantMessage content="Hello" />);
    expect(container.querySelector(`.${styles.content}`)!.textContent).toBe(
      'Hello',
    );
  });
});

describe('ThinkingMessage Mod rows', () => {
  // Each IntersectionObserver the rows create, by its callback.
  function watchScreen() {
    const observers: Array<
      (entries: Array<{ isIntersecting: boolean }>) => void
    > = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(
          callback: (entries: Array<{ isIntersecting: boolean }>) => void,
        ) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    return observers;
  }

  it('asks for a thought once it is complete, expanded and on screen, and keeps the answer', async () => {
    const observers = watchScreen();
    try {
      const ask = vi.fn(async () => ({
        status: 'answered' as const,
        props: { text: '先看队列。' },
      }));
      const asker = new ModRowAsker(ask);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const draw = (isStreaming: boolean) =>
        act(() =>
          root.render(
            <I18nProvider language="en">
              <ModRowAskerContext.Provider value={asker}>
                <ModRowsProvider messages={[]}>
                  <ThinkingMessage
                    content={'Check the queue.\n\n'}
                    isStreaming={isStreaming}
                    timestamp={0}
                  />
                </ModRowsProvider>
              </ModRowAskerContext.Provider>
            </I18nProvider>,
          ),
        );
      const toggle = () =>
        act(() =>
          container
            .querySelector<HTMLButtonElement>('button[aria-expanded]')!
            .click(),
        );
      const body = () =>
        container.querySelector(`.${styles.thinkingExpandedWrap}`)?.textContent;

      draw(true);
      toggle();
      expect(body()).toBe('Check the queue.');
      expect(observers).toHaveLength(0);
      draw(false);
      expect(observers).toHaveLength(1);
      act(() => observers[0]!([{ isIntersecting: false }]));
      expect(ask).not.toHaveBeenCalled();
      await act(async () => observers[0]!([{ isIntersecting: true }]));
      expect(ask).toHaveBeenCalledWith({
        component: 'Thinking',
        props: { text: 'Check the queue.' },
      });
      expect(body()).toBe('先看队列。');
      act(() => observers[0]!([{ isIntersecting: false }]));
      expect(body()).toBe('先看队列。');
      toggle();
      expect(body()).toBeUndefined();
      toggle();
      expect(body()).toBe('先看队列。');
      expect(ask).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hides the translate button once a Mod rewrote the thought', async () => {
    const ask = vi.fn(async () => ({
      status: 'answered' as const,
      props: { text: '先看队列。' },
    }));
    // jsdom has no IntersectionObserver, so a mounted body counts as shown.
    const container = render(
      <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
        <ModRowsProvider messages={[]}>
          <ThinkingMessage
            content="Check the queue."
            generateContent={vi.fn()}
            timestamp={0}
          />
        </ModRowsProvider>
      </ModRowAskerContext.Provider>,
      'zh-CN',
    );
    const translate = () => container.querySelector('button[title="翻译"]');
    const toggle = () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-expanded]')!
        .click();
    expect(translate()).not.toBeNull();
    await act(async () => toggle());
    expect(ask).toHaveBeenCalledOnce();
    expect(translate()).toBeNull();
    act(() => toggle());
    expect(translate()).toBeNull();
  });

  it.each([
    { afterReplay: 'Read the file.', collapsed: false, hasAsker: true },
    { afterReplay: 'Read the file.', collapsed: true, hasAsker: true },
    { afterReplay: 'Check the queue.', collapsed: false, hasAsker: true },
    { afterReplay: 'Check the queue.', collapsed: false, hasAsker: false },
    { afterReplay: 'Check the queue.', collapsed: true, hasAsker: true },
    { afterReplay: 'Check the queue.', collapsed: true, hasAsker: false },
  ])(
    'restores Translate for a reused thought row ($afterReplay, collapsed: $collapsed, asker: $hasAsker)',
    async ({ afterReplay, collapsed, hasAsker }) => {
      const original = 'Check the queue.';
      const rewrite = '先看队列。';
      const originalAsker = new ModRowAsker(async () => ({
        status: 'answered',
        props: { text: rewrite },
      }));
      const askAfterReplay = vi.fn(async () => ({
        status: 'answered' as const,
      }));
      const replayAsker = new ModRowAsker(askAfterReplay);
      const generateContent = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const draw = (content: string, asker: typeof originalAsker | undefined) =>
        act(async () =>
          root.render(
            <I18nProvider language="zh-CN">
              <ModRowAskerContext.Provider value={asker}>
                <ModRowsProvider messages={[]}>
                  <ThinkingMessage
                    key="thought-2"
                    content={content}
                    generateContent={generateContent}
                    timestamp={0}
                  />
                </ModRowsProvider>
              </ModRowAskerContext.Provider>
            </I18nProvider>,
          ),
        );
      const summary = () =>
        container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
      const translate = () => container.querySelector('button[title="翻译"]');
      const body = () =>
        container.querySelector(`.${styles.thinkingExpandedWrap}`)?.textContent;

      await draw(original, originalAsker);
      const sameSummary = summary();
      await act(async () => sameSummary.click());
      expect(body()).toBe(rewrite);
      expect(translate()).toBeNull();
      if (collapsed) act(() => sameSummary.click());

      await draw(afterReplay, hasAsker ? replayAsker : undefined);
      expect(summary()).toBe(sameSummary);
      if (collapsed) {
        expect(body()).toBeUndefined();
        expect(askAfterReplay).not.toHaveBeenCalled();
        expect(translate()).not.toBeNull();
        await act(async () => sameSummary.click());
      }
      if (hasAsker) {
        expect(askAfterReplay).toHaveBeenCalledExactlyOnceWith({
          component: 'Thinking',
          props: { text: afterReplay },
        });
      } else {
        expect(askAfterReplay).not.toHaveBeenCalled();
      }
      expect(body()).toBe(afterReplay);
      expect(translate()).not.toBeNull();
    },
  );

  it("asks for neither a collapsed, a blank nor a subagent's thought", () => {
    const observers = watchScreen();
    try {
      const ask = vi.fn();
      const container = render(
        <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
          <ModRowsProvider messages={[]}>
            <ThinkingMessage content="Collapsed thought" timestamp={0} />
            <ThinkingMessage content={' \n'} timestamp={0} />
            <ThinkingMessage
              content="Subagent thought"
              fromSubagent
              timestamp={0}
            />
          </ModRowsProvider>
        </ModRowAskerContext.Provider>,
      );
      const toggles = container.querySelectorAll<HTMLButtonElement>(
        'button[aria-expanded]',
      );
      act(() => {
        toggles[1]!.click();
        toggles[2]!.click();
      });
      expect(
        [...container.querySelectorAll(`.${styles.thinkingExpandedWrap}`)].map(
          (wrap) => wrap.textContent,
        ),
      ).toEqual(['', 'Subagent thought']);
      expect(observers).toHaveLength(0);
      expect(ask).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('AssistantMessage Markdown copy', () => {
  it('declares the action footer as selection-copy row chrome', () => {
    const container = render(
      <AssistantMessage
        content="A reply rendered with footer actions."
        showFooterActions
      />,
    );
    const footer = container.querySelector(`.${styles.messageFooter}`);
    expect(footer).not.toBeNull();
    expect(footer!.hasAttribute('data-selection-copy-chrome')).toBe(true);
  });

  it('clamps a selection reaching the footer button to the reply text', () => {
    // Effect level: the real rendered footer, boundary on its first button
    // (the shape a real footer selection resolves to), inside the row
    // MessageList wraps the message in.
    const container = render(
      <AssistantMessage content="The answer body." showFooterActions />,
    );
    const row = document.createElement('div');
    row.setAttribute('data-web-shell-message-row', '');
    container.parentNode!.insertBefore(row, container);
    row.append(container);
    try {
      const body = container.querySelector<HTMLElement>(
        'div[class*=contentBody]',
      )!;
      const text = body.querySelector('p')!.firstChild! as Text;
      const button = container.querySelector<HTMLButtonElement>(
        `.${styles.messageFooter} button`,
      )!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(button, 0);
      window.getSelection()!.addRange(range);
      const result = getReplySelectionRange(body);
      expect(result).not.toBeNull();
      expect(getSelectedReplyContent(body, result!)).toEqual({
        text: 'The answer body.',
        markdown: 'The answer body.',
      });
    } finally {
      row.remove();
      window.getSelection()?.removeAllRanges();
    }
  });

  it.each([
    ['en', 'Copy content', 'Copy Markdown source'],
    ['zh-CN', '复制内容', '复制 Markdown 源文'],
  ] as const)(
    'copies rendered content and source Markdown with independent feedback in %s',
    async (language, copyLabel, markdownLabel) => {
      vi.useFakeTimers();
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText } });
      try {
        const content =
          '## Heading\n\n**Bold** [link](https://example.com)\n\n- Item\n\n```ts\nconst x = 1;\n```';
        const container = render(
          <AssistantMessage content={content} showFooterActions />,
          language,
        );
        const copy = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${copyLabel}"]`,
        )!;
        const markdown = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${markdownLabel}"]`,
        )!;
        expect(copy.nextElementSibling).toBe(markdown);
        expect(markdown.hasAttribute('title')).toBe(false);
        expect(markdown.getAttribute('aria-label')).not.toBe(
          getTranslator(language)('assistant.copyMarkdown'),
        );
        await act(async () => markdown.click());
        expect(writeText).toHaveBeenCalledWith(content);
        expect(markdown.querySelector('rect')).toBeNull();
        expect(copy.querySelector('rect')).not.toBeNull();
        act(() => vi.advanceTimersByTime(2000));
        expect(markdown.querySelector('rect')).not.toBeNull();
        await act(async () => copy.click());
        expect(writeText).toHaveBeenLastCalledWith(
          'Heading\nBold link\nItem\nconst x = 1;',
        );
        expect(markdown.querySelector('rect')).not.toBeNull();
        expect(copy.querySelector('rect')).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('copies the whole rendered reply without replacing a partial selection', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const selection = window.getSelection()!;
    try {
      const container = render(
        <AssistantMessage content="Before **bold** after." showFooterActions />,
      );
      const range = document.createRange();
      range.selectNodeContents(container.querySelector('strong')!);
      selection.removeAllRanges();
      selection.addRange(range);
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy content"]',
      )!;
      await act(async () => button.click());
      expect(writeText).toHaveBeenCalledWith('Before bold after.');
      expect(selection.toString()).toBe('bold');
      expect(selection.getRangeAt(0)).toBe(range);
    } finally {
      selection.removeAllRanges();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { content: '', showFooterActions: true },
    { content: 'answer', showFooterActions: false },
    { content: 'answer', showFooterActions: true, isStreaming: true },
  ])('honors footer visibility: %j', (props) => {
    const container = render(<AssistantMessage {...props} />);
    expect(
      container.querySelector('button[aria-label="Copy Markdown source"]'),
    ).toBeNull();
  });

  it('omits the Markdown control from exported documents', () => {
    const container = render(
      <AssistantMessage content="answer" showFooterActions />,
      'en',
      'document',
    );
    expect(
      container.querySelector('button[aria-label="Copy Markdown source"]'),
    ).toBeNull();
  });

  it('falls back to the raw source when the reply renders no plain text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const content = '![](https://example.com/a.png)';
      const container = render(
        <AssistantMessage content={content} showFooterActions />,
      );
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy content"]',
      )!;
      await act(async () => button.click());
      expect(writeText).toHaveBeenCalledWith(content);
      expect(writeText).not.toHaveBeenCalledWith('');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('copies the raw source when the read-only transcript extracts an empty string', async () => {
    vi.spyOn(
      await import('../../utils/selectionClipboard'),
      'getSelectedReplyText',
    ).mockImplementation(getTranscriptSelectedReplyText);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const content = '![diagram](https://example.com/diagram.png)';
      const container = render(
        <AssistantMessage content={content} showFooterActions />,
        'en',
        'readonly',
      );
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy content"]',
      )!;
      await act(async () => button.click());
      expect(writeText).toHaveBeenCalledWith(content);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('copies rendered text without running the Markdown converter', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const turndown = vi.spyOn(TurndownService.prototype, 'turndown');
    try {
      const container = render(
        <AssistantMessage content="Before **bold** after." showFooterActions />,
      );
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy content"]',
      )!;
      await act(async () => button.click());
      expect(turndown).not.toHaveBeenCalled();
      expect(writeText).toHaveBeenCalledWith('Before bold after.');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('marks the footer persistently visible only when asked', () => {
    const shown = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        footerAlwaysVisible
      />,
    );
    expect(
      shown
        .querySelector(`.${styles.messageFooter}`)
        ?.classList.contains(styles.messageFooterVisible),
    ).toBe(true);
    const resting = render(
      <AssistantMessage content="answer" showFooterActions />,
    );
    expect(
      resting
        .querySelector(`.${styles.messageFooter}`)
        ?.classList.contains(styles.messageFooterVisible),
    ).toBe(false);
  });

  it('positions a hover-only Hook trigger beside the reply', () => {
    const inlineHook = `.${styles.messageWithInlineHook}`;
    const hookTurn = { sessionId: 's1', promptId: 'p1' };
    const completed = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        hookTurn={hookTurn}
      />,
    );
    expect(completed.querySelector(inlineHook)).toBeNull();

    const alwaysVisible = render(
      <AssistantMessage
        content="answer"
        hookTurn={hookTurn}
        footerAlwaysVisible
      />,
    );
    expect(alwaysVisible.querySelector(inlineHook)).toBeNull();

    const withSources = render(
      <AssistantMessage
        content="answer"
        hookTurn={hookTurn}
        turnSources={[
          {
            type: 'source',
            source: {
              id: 'source',
              title: 'Reference',
              kind: 'link',
              locator: { type: 'url', url: 'https://example.com/source' },
              createdAt: '2026-01-01',
              updatedAt: '2026-01-01',
            },
          },
        ]}
      />,
    );
    expect(withSources.querySelector(inlineHook)).toBeNull();

    const intermediate = render(
      <AssistantMessage content="intermediate" hookTurn={hookTurn} />,
    );
    expect(intermediate.querySelector(inlineHook)).not.toBeNull();
  });

  it('reports clipboard failure without a success flash', async () => {
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    const originalExecCommand = document.execCommand;
    document.execCommand = vi.fn().mockReturnValue(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const container = render(
        <AssistantMessage content="answer" showFooterActions />,
      );
      const markdown = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy Markdown source"]',
      )!;
      await act(async () => markdown.click());
      expect(warn).toHaveBeenCalledWith(
        '[web-shell] clipboard write failed:',
        expect.any(Error),
      );
      expect(markdown.querySelector('rect')).not.toBeNull();
    } finally {
      document.execCommand = originalExecCommand;
      vi.unstubAllGlobals();
    }
  });
});

describe('AssistantMessage copy reset timer', () => {
  it.each(['Copy content', 'Copy Markdown source'])(
    'cleans up the %s timer on unmount',
    async (label) => {
      vi.useFakeTimers();
      const descriptor = Object.getOwnPropertyDescriptor(
        navigator,
        'clipboard',
      );
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
      try {
        const container = render(
          <AssistantMessage content="copy me" showFooterActions />,
        );
        const button = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
        await act(async () => {
          button?.click();
          await Promise.resolve();
        });
        // The 2s reset is pending; unmounting must clear it, or it fires
        // after the file's environment is torn down and the unit suites'
        // unhandled-error gate turns an all-green run red.
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        const { root, container: mountedContainer } = mounted.pop()!;
        act(() => root.unmount());
        mountedContainer.remove();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        if (descriptor) {
          Object.defineProperty(navigator, 'clipboard', descriptor);
        }
      }
    },
  );
});

describe('AssistantMessage copy without the async Clipboard API (issue #9485)', () => {
  it.each(['Copy content', 'Copy Markdown source'])(
    'falls back to execCommand for %s',
    async (label) => {
      const descriptor = Object.getOwnPropertyDescriptor(
        navigator,
        'clipboard',
      );
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      });
      let copiedViaFallback: string | null = null;
      const originalExecCommand = document.execCommand;
      const execCommandMock = vi.fn().mockImplementation((command: string) => {
        if (command === 'copy') {
          copiedViaFallback = document.querySelector('textarea')?.value ?? null;
        }
        return true;
      });
      document.execCommand = execCommandMock;

      try {
        const container = render(
          <AssistantMessage content="**copy me**" showFooterActions />,
        );
        const button = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
        expect(button).not.toBeNull();

        await act(async () => {
          button?.click();
        });

        expect(execCommandMock).toHaveBeenCalledWith('copy');
        expect(copiedViaFallback).toBe(
          label === 'Copy content' ? 'copy me' : '**copy me**',
        );
        // The button should flip to the check icon even without the async API.
        expect(
          button?.querySelector('path[d="m3.5 8.3 3 3L12.8 5"]'),
        ).not.toBeNull();
      } finally {
        document.execCommand = originalExecCommand;
        if (descriptor) {
          Object.defineProperty(navigator, 'clipboard', descriptor);
        }
      }
    },
  );
});

describe('AssistantMessage satisfied / not-satisfied marks', () => {
  const find = (container: HTMLElement, title: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${title}"]`);

  it('offers no marks unless the host opts in', () => {
    const container = render(
      <AssistantMessage content="answer" showFooterActions />,
    );
    expect(find(container, 'Satisfied')).toBeNull();
    expect(find(container, 'Not satisfied')).toBeNull();
  });

  it('offers both marks and marks the pressed one', () => {
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showAssistantFeedback
        assistantFeedbackRating="up"
      />,
    );
    expect(find(container, 'Satisfied')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(find(container, 'Not satisfied')?.getAttribute('aria-pressed')).toBe(
      'false',
    );
  });

  it('releases focus after a pointer click but keeps it for keyboard activation', () => {
    const onRate = vi.fn();
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showAssistantFeedback
        onAssistantFeedbackRate={onRate}
      />,
    );
    const button = find(container, 'Satisfied')!;
    act(() => button.focus());
    expect(document.activeElement).toBe(button);

    // Keyboard activation: focus stays, so the hover-only row is still
    // reachable from the keyboard.
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.activeElement).toBe(button);

    // Pointer click: a focused button would hold the row open through
    // `:focus-within` after the pointer leaves.
    act(() => {
      button.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      );
    });
    expect(document.activeElement).not.toBe(button);
    expect(onRate).toHaveBeenCalledTimes(2);
  });

  it('colours the mark by direction', () => {
    const unmarked = render(
      <AssistantMessage content="a1" showFooterActions showAssistantFeedback />,
    );
    expect(find(unmarked, 'Satisfied')?.className).toContain('feedbackButton');
    expect(find(unmarked, 'Satisfied')?.className).not.toContain(
      'feedbackButtonActiveUp',
    );

    const satisfied = render(
      <AssistantMessage
        content="a2"
        showFooterActions
        showAssistantFeedback
        assistantFeedbackRating="up"
      />,
    );
    expect(find(satisfied, 'Satisfied')?.className).toContain(
      'feedbackButtonActiveUp',
    );
    expect(find(satisfied, 'Not satisfied')?.className).not.toContain(
      'feedbackButtonActiveDown',
    );

    const dissatisfied = render(
      <AssistantMessage
        content="a3"
        showFooterActions
        showAssistantFeedback
        assistantFeedbackRating="down"
      />,
    );
    expect(find(dissatisfied, 'Not satisfied')?.className).toContain(
      'feedbackButtonActiveDown',
    );
  });

  it('reports the click to the host, and a repeat as a clear', () => {
    const onRate = vi.fn();
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showAssistantFeedback
        assistantFeedbackRating="down"
        onAssistantFeedbackRate={onRate}
      />,
    );
    act(() => find(container, 'Not satisfied')?.click());
    expect(onRate).toHaveBeenCalledWith(null);
    act(() => find(container, 'Satisfied')?.click());
    expect(onRate).toHaveBeenLastCalledWith('up');
  });

  it('translates the mark titles', () => {
    const container = render(
      <AssistantMessage
        content="answer"
        showFooterActions
        showAssistantFeedback
      />,
      'zh-CN',
    );
    expect(find(container, '满意')).not.toBeNull();
    expect(find(container, '不满意')).not.toBeNull();
  });
});

describe('AssistantMessage agent replies', () => {
  it('names the agent and reports a failed run with its error, steps and tokens', () => {
    const container = render(
      <AssistantMessage
        content=""
        author={{ name: 'reviewer', color: '#f80' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-1',
          status: 'failed',
          error: 'tool crashed',
          steps: [{ id: 's1', title: 'Bash: npm test', status: 'failed' }],
          totalTokens: 2048,
        }}
      />,
    );

    expect(container.textContent).toContain('reviewer');
    expect(container.textContent).toContain('Failed');
    expect(container.textContent).toContain('tool crashed');
    expect(container.textContent).toContain('Bash: npm test');
    expect(container.textContent).toContain(
      `${(2048).toLocaleString()} tokens`,
    );
  });

  it('shows no status word on a completed run, only its text and usage', () => {
    const container = render(
      <AssistantMessage
        content="All good."
        author={{ name: 'reviewer' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-2',
          status: 'completed',
          totalTokens: 12,
        }}
      />,
      'zh-CN',
    );

    expect(container.textContent).toContain('All good.');
    expect(container.textContent).toContain('12 tokens');
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("offers copy alone on an agent's reply", () => {
    // MessageList passes an agent's reply footer actions without feedback or
    // branch; the copy button and the status still render.
    const container = render(
      <AssistantMessage
        content="Agent reply"
        author={{ name: 'reviewer' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-3',
          status: 'failed',
        }}
        showFooterActions
        showAssistantFeedback={false}
        showBranchAction={false}
        onBranchSession={vi.fn()}
      />,
    );

    expect(
      container.querySelector('button[aria-label="Copy content"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="New chat from here"]'),
    ).toBeNull();
    expect(container.querySelector('button[aria-pressed]')).toBeNull();
    expect(container.textContent).toContain('Failed');
  });
});

describe('AssistantMessage squad replies', () => {
  it('tags a leader reply with the squad it leads', () => {
    const container = render(
      <AssistantMessage
        content="@alice please take it"
        author={{ name: 'lead' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-4',
          status: 'completed',
          author: { agentId: 'ag_lead', name: 'lead', squadName: 'crew' },
        }}
      />,
    );
    const tag = container.querySelector('[data-squad-tag]');
    expect(tag?.getAttribute('data-squad-tag')).toBe('crew');
    expect(tag?.textContent).toBe('crew');
    // The tag sits on the author line, after the name; no middle dot.
    expect(tag?.previousElementSibling?.textContent).toBe('lead');
    expect(container.textContent).not.toContain('·');
    expect(container.textContent).toContain('@alice please take it');
  });

  it('labels a member reply with the squad it answered for', () => {
    const container = render(
      <AssistantMessage
        content="Fixed in auth.ts."
        author={{ name: 'alice' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-9',
          status: 'completed',
          author: {
            agentId: 'ag_alice',
            name: 'alice',
            memberSquadName: 'crew',
          },
        }}
      />,
    );
    const tag = container.querySelector('[data-squad-tag="crew"]');
    expect(tag?.previousElementSibling?.textContent).toBe('alice');
    expect(container.textContent).toContain('Fixed in auth.ts.');
  });

  it('never renders an empty member reply as no_action', () => {
    // Only a leader's empty reply means "nothing to do".
    const container = render(
      <AssistantMessage
        content={'\u200B'}
        author={{ name: 'alice' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-10',
          status: 'completed',
          author: {
            agentId: 'ag_alice',
            name: 'alice',
            memberSquadName: 'crew',
          },
        }}
      />,
    );
    expect(container.querySelector('[data-squad-outcome]')).toBeNull();
    expect(container.querySelector('[data-squad-tag="crew"]')).not.toBeNull();
  });

  it('renders a no_action reply as one muted line', () => {
    const container = render(
      <AssistantMessage
        content=""
        author={{ name: 'lead' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-5',
          status: 'completed',
          squadOutcome: 'no_action',
          author: { agentId: 'ag_lead', name: 'lead', squadName: 'crew' },
        }}
        showFooterActions
      />,
    );
    const line = container.querySelector('[data-squad-outcome="no_action"]');
    expect(line?.getAttribute('role')).toBe('note');
    // Not a message: no avatar row, no footer.
    expect(container.querySelector('button')).toBeNull();
    expect(container.childElementCount).toBe(1);
    // The squad's tag, then a plain sentence: no avatar, no middle dots.
    expect(line?.childElementCount).toBe(2);
    const [tag, sentence] = [...(line?.children ?? [])];
    expect(tag?.getAttribute('data-squad-tag')).toBe('crew');
    expect(tag?.querySelector('svg')).not.toBeNull();
    expect(sentence?.textContent).toBe('lead had nothing to do');
  });

  it('renders a leader reply of only invisible characters as no_action', () => {
    // Recorded before the daemon classified U+200B as no reply.
    const container = render(
      <AssistantMessage
        content={'\u200B'}
        author={{ name: 'lead' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-7',
          status: 'completed',
          totalTokens: 42,
          author: { agentId: 'ag_lead', name: 'lead', squadName: 'crew' },
        }}
        showFooterActions
      />,
    );
    const line = container.querySelector('[data-squad-outcome="no_action"]');
    expect(line?.querySelector('[data-squad-tag="crew"]')).not.toBeNull();
    expect(line?.textContent).toBe('crewlead had nothing to do');
  });

  it('shows no blank bubble for an agent reply of only invisible characters', () => {
    const container = render(
      <AssistantMessage
        content={' \u200B\u2060 '}
        author={{ name: 'bob' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-8',
          status: 'completed',
          author: { agentId: 'ag_bob', name: 'bob' },
        }}
        showFooterActions
      />,
    );
    expect(container.textContent).toContain('bob');
    expect(container.textContent).not.toContain('\u200B');
    expect(container.querySelector('[data-squad-outcome]')).toBeNull();
    // No copy footer for a reply with nothing to copy.
    expect(container.querySelector('button')).toBeNull();
  });

  it('shows no blank bubble for an agent reply of only bidi marks', () => {
    const container = render(
      <AssistantMessage
        content={'‎⁦⁩'}
        author={{ name: 'bob' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-9',
          status: 'completed',
          author: { agentId: 'ag_bob', name: 'bob' },
        }}
        showFooterActions
      />,
    );
    expect(container.textContent).toContain('bob');
    expect(container.textContent).not.toContain('‎');
    expect(container.querySelector('button')).toBeNull();
  });

  it('never shows the dictionary key where the collaboration strings are absent', () => {
    // The transcript build stubs the collaboration dictionary; zh-CN here
    // still has it, so check the localized label instead.
    const container = render(
      <AssistantMessage
        content=""
        author={{ name: 'lead' }}
        agentMessage={{
          kind: 'agent_message',
          runId: 'run-6',
          status: 'completed',
          squadOutcome: 'no_action',
        }}
      />,
      'zh-CN',
    );
    // No squad name on the record: the sentence alone, without a tag.
    expect(container.textContent).toBe('lead 这次无需动作');
    expect(container.querySelector('[data-squad-tag]')).toBeNull();
    expect(container.textContent).not.toContain('collab.');
  });
});

describe('AssistantMessage selection copy gate', () => {
  it.each([
    ['interactive', false, true],
    ['interactive', true, false],
    ['readonly', false, false],
    ['document', false, false],
  ] as const)(
    'mode=%s streaming=%s opens=%s',
    async (mode, streaming, opens) => {
      const container = render(
        <AssistantMessage
          content="Select **words** here."
          isStreaming={streaming}
        />,
        'en',
        mode,
      );
      const text = container.querySelector('strong')!.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const type of ['pointerdown', 'pointerup']) {
        if (type === 'pointerup') {
          window.getSelection()!.removeAllRanges();
          window.getSelection()!.addRange(range);
        }
        const event = new MouseEvent(type, { bubbles: true, button: 0 });
        Object.defineProperty(event, 'pointerType', { value: 'mouse' });
        await act(async () => text.parentElement!.dispatchEvent(event));
      }
      expect(!!document.querySelector('[data-slot="popover-content"]')).toBe(
        opens,
      );
      window.getSelection()!.removeAllRanges();
    },
  );
});

describe('rendered code selection semantics', () => {
  it('preserves real loose task states without transferring them to notes', () => {
    const container = render(
      <AssistantMessage
        content={
          '- [x] Done\n\n  Completed note.\n\n- [ ] Pending\n\n  Pending note.'
        }
      />,
    );
    const range = document.createRange();
    range.selectNodeContents(container);
    const value = getSelectedReplyContent(container, range)!;
    expect(value.markdown).toMatch(/-\s+\[x\][^\S\n]+Done/);
    expect(value.markdown).toMatch(/-\s+\[ \][^\S\n]+Pending/);
    const items = container.querySelectorAll('li.task-list-item');
    expect(items).toHaveLength(2);
    for (const item of items) {
      const note = item.querySelectorAll('p')[1];
      expect(note).toBeDefined();
      range.selectNodeContents(note);
      expect(getSelectedReplyContent(container, range)!.markdown).not.toMatch(
        /\[[x ]\]/,
      );
    }
  });
  it('preserves the actual code language and omits its rendered header', async () => {
    const container = render(
      <AssistantMessage content={'```typescript\nconst answer = 42;\n```'} />,
    );
    await act(async () => {
      await vi.waitFor(() =>
        expect(container.querySelector('pre')).not.toBeNull(),
      );
    });
    const range = document.createRange();
    range.selectNodeContents(container);
    const value = getSelectedReplyContent(container, range)!;
    expect(value.text).toBe('const answer = 42;');
    expect(value.markdown).toBe('```typescript\nconst answer = 42;\n```');
    expect(
      container.querySelector(
        '[data-selection-code-language="typescript"] pre',
      ),
    ).not.toBeNull();
  });
  it('only offers a trajectory jump when the reply has persisted records', () => {
    // Live-only text has no stable occurrence to select, so its jump would
    // inevitably report no unique match.
    for (const sourceRecordIds of [undefined, []] as const) {
      const live = render(
        <OpenTrajectory.Provider value={() => {}}>
          <AssistantMessage
            content="Live"
            showFooterActions
            sourceRecordIds={sourceRecordIds}
          />
        </OpenTrajectory.Provider>,
      );
      expect(
        live.querySelector('[aria-label="Show in trajectory"]'),
      ).toBeNull();
    }
    const replay = render(
      <OpenTrajectory.Provider value={() => {}}>
        <AssistantMessage
          content="Replay"
          showFooterActions
          sourceRecordIds={['record-1']}
        />
      </OpenTrajectory.Provider>,
    );
    expect(
      replay.querySelector('[aria-label="Show in trajectory"]'),
    ).not.toBeNull();
  });
  it('omits the actual Mermaid loading placeholder from copied prose', () => {
    vi.useFakeTimers();
    const container = render(
      <AssistantMessage
        content={'Before\n\n```mermaid\ngraph TD; A-->B\n```\n\nAfter'}
      />,
    );
    expect(container.textContent).toContain('Rendering diagram');
    const range = document.createRange();
    range.selectNodeContents(container);
    expect(getSelectedReplyContent(container, range)).toEqual({
      text: 'Before\nAfter',
      markdown: 'Before\n\nAfter',
    });
  });
});
