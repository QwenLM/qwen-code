// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  ContextUsageMessage,
  createContextUsageMessageData,
  parseContextUsageMessage,
  serializeContextUsageMessage,
} from './ContextUsageMessage';
import { createContextUsageMessageHarness } from './context-usage-message.test-helpers';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import { SystemMessage } from './SystemMessage';

const { mounted, render, cleanup } = createContextUsageMessageHarness();

afterEach(cleanup);

function makeStatus(
  totalTokens: number,
  isEstimated: boolean,
): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId: 'session-1',
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'test-model',
      totalTokens,
      contextWindowSize: 100,
      breakdown: {
        systemPrompt: 20,
        builtinTools: 10,
        mcpTools: 0,
        memoryFiles: 5,
        skills: 5,
        messages: Math.max(0, totalTokens - 40),
        freeSpace: Math.max(0, 90 - totalTokens),
        autocompactBuffer: 10,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      isEstimated,
    },
  };
}

describe('instruction and memory categories', () => {
  it.each(['en', 'zh-CN'] as const)(
    'renders separate categories and survives serialization (%s)',
    (language) => {
      const status = makeStatus(60, false);
      status.usage.breakdown.instructionFiles = 15;
      status.usage.instructionFiles = [{ path: 'QWEN.md', tokens: 15 }];
      status.usage.memoryFiles = [{ path: 'auto memory', tokens: 5 }];
      status.usage.showDetails = true;
      expect(
        parseContextUsageMessage(serializeContextUsageMessage(status)),
      ).toEqual(status);
      const container = render(status, false, undefined, language);
      expect(container.textContent).toContain(
        language === 'en' ? 'Instruction files' : '指令文件',
      );
      expect(container.textContent).toContain(
        language === 'en' ? 'Auto memory' : '自动记忆',
      );
      expect(container.textContent).toContain('QWEN.md');
      expect(container.textContent).not.toContain('Memory files');
    },
  );

  it('preserves the legacy category without guessing file ownership', () => {
    const status = makeStatus(60, false);
    status.usage.memoryFiles = [{ path: 'QWEN.md', tokens: 5 }];
    status.usage.showDetails = true;
    const container = render(status, false);
    expect(container.textContent).toContain('Memory files');
    expect(container.textContent).toContain('QWEN.md');
    expect(container.textContent).not.toContain('Auto memory');
    expect(container.textContent).not.toContain('Instruction files');
  });
});

describe('ContextUsageMessage', () => {
  it.each(['en', 'zh-CN'] as const)(
    'renders a large detail snapshot through the real transcript pipeline (%s)',
    (language) => {
      const status = makeStatus(1000, false);
      status.usage.contextWindowSize = 2000;
      status.usage.breakdown.mcpTools = 800;
      status.usage.breakdown.messages = 160;
      status.usage.breakdown.freeSpace = 990;
      status.usage.showDetails = true;
      status.usage.mcpTools = Array.from({ length: 800 }, (_, i) => ({
        name: `server_${i}__查询资源_${'lookup_resource_description_'.repeat(2)}`,
        tokens: 1,
      }));
      status.formattedText = status.usage.mcpTools
        .map(({ name }) => name)
        .join('\n');
      expect(serializeContextUsageMessage(status).length).toBeGreaterThan(
        100000,
      );
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        [
          {
            type: 'status',
            text: 'Context Usage',
            data: createContextUsageMessageData(status),
            clearActiveText: false,
          },
        ],
      );
      const message = transcriptBlocksToDaemonMessages(state.blocks)[0];
      expect(message.role).toBe('system');
      if (message.role !== 'system') throw new Error('Expected system message');
      const parsed = parseContextUsageMessage(message.content, message.data);
      expect(parsed).toEqual(status);
      expect(parsed?.usage.mcpTools).toHaveLength(800);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <I18nProvider language={language}>
            <SystemMessage
              content={message.content}
              data={message.data}
              variant={message.variant}
            />
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });
      expect(container.textContent).toContain(status.usage.mcpTools[0].name);
      expect(container.textContent).toContain(status.usage.mcpTools[799].name);
      expect(container.textContent).not.toContain(
        'web-shell:context-usage:v1:',
      );
      expect(container.textContent).not.toContain('[truncated]');
      expect(container.textContent).not.toContain('�');
    },
  );

  it('still parses legacy context snapshots and ignores unrelated data', () => {
    const status = makeStatus(60, false);
    const legacy = serializeContextUsageMessage(status);
    expect(parseContextUsageMessage(legacy)).toEqual(status);
    expect(parseContextUsageMessage(legacy, { type: 'other' })).toEqual(status);
    expect(
      parseContextUsageMessage('plain status', { type: 'other', status }),
    ).toBeNull();
    expect(
      parseContextUsageMessage('plain status', {
        type: 'web-shell:context-usage:v1:',
      }),
    ).toBeNull();
    expect(
      parseContextUsageMessage('plain status', {
        type: 'web-shell:context-usage:v1:',
        status: { usage: { totalTokens: 'invalid' } },
      }),
    ).toBeNull();
  });

  it.each(['en', 'zh-CN'] as const)(
    'keeps the skill listing row separate from its loaded body cost (%s)',
    (language) => {
      const status = makeStatus(60, false);
      status.usage.showDetails = true;
      const name = 'agent-reproduce-feature';
      status.usage.skills = [{ name, tokens: 2, loaded: true, bodyTokens: 3 }];
      const container = render(status, false, undefined, language);
      const label = language === 'en' ? 'body loaded' : '已加载正文';
      const nameElement = container.querySelector(`[title="${name}"]`)!;
      expect(nameElement.textContent).toBe(name);
      expect(nameElement.parentElement?.textContent).toContain('2');
      const skillBlock = nameElement.parentElement!.parentElement!;
      expect(skillBlock.textContent?.split(label)).toHaveLength(2);
      expect(skillBlock.textContent).toContain('+3');
    },
  );

  it.each(['en', 'zh-CN'] as const)(
    'toggles only the snapshot body without requesting context (%s)',
    (language) => {
      const read = vi.fn();
      const container = render(makeStatus(60, false), false, read, language);
      const card = container.querySelector('section')!;
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded]',
      )!;
      const meter = container.querySelector('[data-web-shell-context-meter]');
      expect(toggle).not.toBeNull();
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(toggle.getAttribute('aria-label')).toBe(
        language === 'en' ? 'Collapse' : '收起',
      );
      act(() => toggle.click());
      expect(card.getAttribute('data-collapsed')).toBe('true');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.getAttribute('aria-label')).toBe(
        language === 'en' ? 'Expand' : '展开',
      );
      act(() => toggle.click());
      expect(card.getAttribute('data-collapsed')).toBe('false');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('[data-web-shell-context-meter]')).toBe(
        meter,
      );
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('shows cached prefix and startup context while ignoring legacy residuals', () => {
    const status = makeStatus(60, false);
    Object.assign(status.usage.breakdown, {
      messages: 0,
      startupContext: 12,
      unattributed: 8,
      cachedTokens: 30,
    });
    const text = render(status).textContent;
    expect(text).toContain('Cached prefix 30 (30.0%)');
    expect(text).toContain('Startup context 12 (12.0%)');
    expect(text).not.toContain('Unattributed');

    const plain = render(makeStatus(60, false)).textContent;
    expect(plain).not.toContain('Cached prefix');
    expect(plain).not.toContain('Startup context');
    expect(plain).not.toContain('Unattributed');
  });

  it.each(['en', 'zh-CN'] as const)(
    'preserves category estimates above the total and hides legacy residuals (%s)',
    (language) => {
      const status = makeStatus(7, false);
      Object.assign(status.usage.breakdown, { messages: 193, unattributed: 8 });
      const container = render(status, false, undefined, language);
      const text = container.textContent;
      expect(text).toContain(language === 'en' ? 'Messages 193' : '消息 193');
      expect(text).not.toContain('Unattributed');
      expect(text).not.toContain('未归因');
      expect(text).not.toContain('NaN');
      expect(
        parseContextUsageMessage(serializeContextUsageMessage(status)),
      ).toEqual(status);
    },
  );

  it('shows an estimated history as messages when the provider total is gone (#12235)', () => {
    const status = makeStatus(0, true);
    status.usage.breakdown.messages = 25;
    const text = render(status).textContent;
    expect(text).toContain('Messages 25 (25.0%)');
    // The captions follow the row. This case renders the EN catalog only:
    // `render(status)` leaves `language` at its `'en'` default, so the zh-CN
    // copies of these two captions are not asserted here.
    expect(text).toContain('The estimates below include the conversation.');
    expect(text).toContain('Estimated usage, including the conversation');
    expect(text).not.toContain('excluding conversation messages');
    expect(render(makeStatus(0, true)).textContent).not.toContain('Messages');
  });

  it('orders skill rows by size whether `loaded` is false or absent (#12235)', () => {
    // `loaded?: boolean` is optional on the daemon payload, so an older client
    // omits it. Absent and `false` are the same state — not loaded — so the
    // pair must order by token cost, not by payload order.
    const small = { name: 'small-skill', tokens: 2, loaded: false };
    const big = { name: 'big-skill', tokens: 5 };
    for (const skills of [
      [small, big],
      [big, small],
    ]) {
      const status = makeStatus(60, false);
      status.usage.showDetails = true;
      status.usage.skills = skills;
      const text = render(status).textContent ?? '';
      expect(text).toContain('big-skill');
      expect(text.indexOf('big-skill')).toBeLessThan(
        text.indexOf('small-skill'),
      );
    }
  });

  it('separates remaining capacity from free space and clamps exhausted capacity', () => {
    const container = render(makeStatus(60, false));
    expect(container.querySelector('[class*="total"]')?.textContent).toBe(
      '60 / 100 tokens',
    );
    expect(container.querySelector('[class*="remaining"]')?.textContent).toBe(
      'Remaining 40',
    );
    expect(container.textContent).toContain('Free 30 (30.0%)');
    expect(
      render(makeStatus(150, false)).querySelector('[class*="remaining"]')
        ?.textContent,
    ).toBe('Remaining 0');
  });

  it('keeps category totals and details together without repeated labels', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    status.usage.builtinTools = [{ name: 'read_file', tokens: 10 }];
    const container = render(status, true);
    const advanced = container.querySelector('details')!;
    expect(advanced.open).toBe(true);
    const category = advanced.querySelector('details')!;
    expect(category.open).toBe(false);
    expect(category.querySelector('summary')?.textContent).toContain(
      '10 (16.7%)',
    );
    expect(category.textContent).toContain('read_file');
    expect(container.textContent?.match(/Built-in tools/g)).toHaveLength(1);
  });

  it('sorts estimates without normalizing them or counting cached tokens twice', () => {
    const status = makeStatus(95, false);
    status.usage.breakdown.cachedTokens = 70;
    status.usage.breakdown.messages = 100;
    const panel = render(status, true);
    expect(panel.textContent).toContain('Until auto-compression 0');
    expect(panel.textContent).toContain('Cached prefix 70');
    expect(
      panel.querySelector('details [class*="row"]')?.textContent?.trim(),
    ).toBe('Messages 100');
    expect(panel.querySelector('details')?.textContent).not.toContain('%');
    expect(
      panel.querySelectorAll<HTMLElement>('[class*="bar"]')[1].style.width,
    ).toBe('20%');
    expect(
      panel.querySelector<HTMLElement>('[class*="bar"]')?.style.width,
    ).toBe('100%');
    expect(
      panel.querySelector<HTMLElement>('[class*="threshold"]')?.style
        .insetInlineEnd,
    ).toBe('10%');
  });

  it('only groups unambiguous server__name MCP names in the panel', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    status.usage.breakdown.mcpTools = 8;
    status.usage.mcpTools = [
      'git__list',
      'git__read',
      'mcp__x__list',
      'mcp_search',
    ].map((name) => ({ name, tokens: 2 }));
    const neutral = { usage: status.usage };
    const panel = render(neutral, true);
    expect(
      panel.querySelector('details details details summary')?.textContent,
    ).toContain('git · 4');
    expect(panel.textContent).toContain('mcp__x__list');
    expect(panel.textContent).toContain('mcp_search');
    expect(render(neutral).textContent).toContain('git__list');
  });

  it('labels historical readings and lets a detailed snapshot request current context', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    const read = vi.fn();
    const container = render(status, false, read);
    expect(container.textContent).toContain('Snapshot');
    const button = container.querySelector('button:not([aria-expanded])')!;
    expect(button.textContent).toBe('View current context');
    act(() => button.click());
    expect(read).toHaveBeenCalledOnce();
    expect(status.usage.totalTokens).toBe(60);
    expect(container.querySelector('[class*="remaining"]')?.textContent).toBe(
      'Remaining 40',
    );
  });

  it('keeps numeric usage visible when the provider count is estimated', () => {
    const container = render(makeStatus(120, true));

    expect(container.textContent).toContain(
      'Token usage is estimated until provider usage is received.',
    );
    expect(container.textContent).toContain('Context exceeds limit!');
    expect(container.textContent).toContain('Used');
    expect(container.textContent).toContain('Messages');
    expect(
      container.querySelector('[data-web-shell-context-meter]'),
    ).not.toBeNull();
  });

  it.each([false, true])(
    'renders a proportional meter in legend order (compact=%s)',
    (compact) => {
      const container = render(makeStatus(60, false), compact);
      const spans = Array.from(
        container.querySelectorAll('[data-web-shell-context-meter] > span'),
      ) as HTMLSpanElement[];

      const [used, free, buffer] = spans;
      expect(used.style.width).toBe('60%');
      expect(used.style.background).toBe('var(--agent-blue-500)');
      expect(free.style.width).toBe('30%');
      expect(buffer.style.width).toBe('10%');
      expect(buffer.style.background).toBe('var(--warning-color)');

      if (compact) {
        expect(container.textContent).toContain('Until auto-compression 30');
        expect(container.textContent).not.toContain('Remaining');
        expect(container.textContent).not.toContain('Autocompact buffer');
        expect(container.textContent?.match(/60\.0%/g)).toHaveLength(1);
        return;
      }
      // The meter order and the legend order must agree.
      const labels = Array.from(
        container.querySelectorAll('[class*="row"] [class*="label"]'),
      ).map((node) => node.textContent);
      expect(labels.slice(0, 3)).toEqual([
        'Used',
        'Free',
        'Autocompact buffer',
      ]);
      const symbols = Array.from(
        container.querySelectorAll('[class*="row"] > [class*="symbol"]'),
        (node) => node.className,
      );
      expect(symbols[0]).toMatch(/accent/);
      expect(symbols[1]).toMatch(/secondary/);
      expect(symbols[2]).toMatch(/warning/);

      expect(
        Array.from(
          container.querySelectorAll('[class*="row"] [class*="value"]'),
          (node) => node.textContent,
        ).slice(0, 3),
      ).toEqual(['60 (60.0%)', '30 (30.0%)', '10 (10.0%)']);
      const first = (root: HTMLElement) =>
        (
          root.querySelector(
            '[data-web-shell-context-meter] > span',
          ) as HTMLSpanElement
        ).style.background;
      expect(first(render(makeStatus(61, false), compact))).toBe(
        'var(--warning-color)',
      );
      expect(first(render(makeStatus(81, false), compact))).toBe(
        'var(--error-color)',
      );
    },
  );

  it('caps the meter while showing real overflow in the transcript heading', () => {
    const container = render(makeStatus(150, false));
    expect(
      container.querySelector('[class*="row"] > [class*="symbol"]')?.className,
    ).toMatch(/error/);
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '150.0%',
    );
    expect(
      container
        .querySelector('[class*="percentage"]')
        ?.getAttribute('data-level'),
    ).toBe('error');
    expect(
      render(makeStatus(61, false))
        .querySelector('[class*="percentage"]')
        ?.getAttribute('data-level'),
    ).toBe('warning');
    const segments = container.querySelectorAll<HTMLSpanElement>(
      '[data-web-shell-context-meter] > span',
    );
    expect(Array.from(segments, (segment) => segment.style.width)).toEqual([
      '100%',
      '0%',
      '0%',
    ]);
  });

  it('suppresses its own title in compact mode so the panel toolbar is the only heading', () => {
    const compactContainer = render(makeStatus(60, false), true);
    expect(compactContainer.querySelector('[class*="title"]')).toBeNull();
    expect(compactContainer.querySelector('button[aria-expanded]')).toBeNull();
    expect(compactContainer.querySelector('section[aria-label]')).toBeNull();
    expect(compactContainer.querySelector('section[role]')).toBeNull();
    expect(compactContainer.querySelector('[class*="compact"]')).not.toBeNull();

    const normalContainer = render(makeStatus(60, false));
    expect(normalContainer.querySelector('[class*="title"]')).not.toBeNull();
    expect(
      normalContainer
        .querySelector('section[aria-label]')
        ?.getAttribute('aria-label'),
    ).toBe('Context Usage');
  });

  it('uses named groups for repeated transcript readings without adding landmarks', () => {
    for (const container of [
      render(makeStatus(60, false)),
      render(makeStatus(60, false)),
    ]) {
      const card = container.querySelector('section')!;
      expect(card.getAttribute('role')).toBe('group');
      expect(card.getAttribute('aria-label')).toBe('Context Usage');
    }
  });

  it('renders full names in sidebar and transcript details', () => {
    const status = makeStatus(60, false);
    const longName = 'mcp__github__create_repository_issue';
    status.usage.showDetails = true;
    status.usage.builtinTools = [{ name: longName, tokens: 10 }];
    for (const compact of [true, false]) {
      const container = render(status, compact);
      expect(container.textContent).toContain(longName);
      const group = container.querySelector('details details')!;
      expect(group.open).toBe(!compact);
      expect(group.querySelector('summary')?.textContent).toBe(
        compact ? 'Built-in tools 10 (16.7%)' : 'Built-in tools 10 (10.0%)',
      );
      expect(container.querySelector('[title]')?.getAttribute('title')).toBe(
        longName,
      );
    }
  });

  it('offers a detail action only when its caller supports it', () => {
    const onShowDetail = vi.fn();
    const status = makeStatus(60, false);
    const container = render(status, false, onShowDetail);
    const button = container.querySelector('button:not([aria-expanded])')!;
    expect(button.textContent).toBe('View details');
    act(() => button.click());
    expect(onShowDetail).toHaveBeenCalledTimes(1);
    const readOnly = render(status);
    expect(readOnly.querySelector('button:not([aria-expanded])')).toBeNull();
    expect(readOnly.textContent).toContain(
      'Run /context detail for per-item breakdown.',
    );
  });

  it.each(['en', 'zh-CN'] as const)(
    'explains unknown usage without assuming an empty conversation (%s)',
    (language) => {
      for (const compact of [false, true]) {
        const container = render(
          makeStatus(0, true),
          compact,
          undefined,
          language,
        );
        expect(container.textContent).toContain(
          language === 'en'
            ? 'Current context usage is unavailable. The estimates below cover base overhead only, excluding conversation messages.'
            : '当前上下文用量暂不可用。下方仅为基础开销估算，不含对话消息。',
        );
        expect(
          container.querySelector('[class*="sectionTitle"]')?.textContent,
        ).toBe(language === 'en' ? 'Estimated base overhead' : '基础开销估算');
        expect(container.querySelector('[class*="total"]')).toBeNull();
        expect(container.querySelector('[class*="remaining"]')).toBeNull();
        expect(
          container.querySelector('[data-web-shell-context-meter]'),
        ).toBeNull();
      }
    },
  );

  it('opens context file rows that carry an absolute path, and only those', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    status.usage.breakdown.instructionFiles = 3;
    status.usage.instructionFiles = [
      { path: 'AGENTS.md', tokens: 3, absolutePath: '/workspace/AGENTS.md' },
    ];
    // Older producers combine real files into memoryFiles; the synthetic
    // auto-memory aggregate has no absolute path.
    status.usage.memoryFiles = [
      { path: 'QWEN.md', tokens: 3, absolutePath: '/workspace/QWEN.md' },
      { path: 'auto memory', tokens: 2 },
    ];
    const onOpenMemoryFile = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ContextUsageMessage
            status={status}
            compact
            onOpenMemoryFile={onOpenMemoryFile}
          />
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const openable = container.querySelector<HTMLButtonElement>(
      'button[title="AGENTS.md"]',
    );
    expect(openable).not.toBeNull();
    // Legacy memoryFiles real files are openable too.
    expect(container.querySelector('button[title="QWEN.md"]')).not.toBeNull();
    // The synthetic aggregate has no absolute path and stays plain text.
    expect(container.querySelector('button[title="auto memory"]')).toBeNull();
    expect(container.querySelector('[title="auto memory"]')?.tagName).toBe(
      'SPAN',
    );

    act(() => openable!.click());
    expect(onOpenMemoryFile).toHaveBeenCalledTimes(1);
    expect(onOpenMemoryFile).toHaveBeenCalledWith(
      status.usage.instructionFiles![0],
    );
  });

  it('splits directories and filenames for POSIX and Windows paths', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    status.usage.breakdown.memoryFiles = 6;
    status.usage.memoryFiles = [
      {
        path: '/workspace/docs/QWEN.md',
        tokens: 3,
        absolutePath: '/workspace/docs/QWEN.md',
      },
      {
        path: 'C:\\Users\\x\\QWEN.md',
        tokens: 3,
        absolutePath: 'C:\\Users\\x\\QWEN.md',
      },
    ];
    const container = render(status, true, undefined, 'en', vi.fn());
    for (const [path, directory] of [
      ['/workspace/docs/QWEN.md', '/workspace/docs/'],
      ['C:\\Users\\x\\QWEN.md', 'C:\\Users\\x\\'],
    ] as const) {
      const button = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((candidate) => candidate.title === path);
      expect(button).toBeDefined();
      expect(button!.getAttribute('title')).toBe(path);
      expect(button!.getAttribute('aria-label')).toBe(path);
      expect(button!.querySelector('[class*="directory"]')?.textContent).toBe(
        directory,
      );
      expect(button!.querySelector('[class*="filename"]')?.textContent).toBe(
        'QWEN.md',
      );
    }
  });

  it('keeps context file rows non-interactive when no opener is provided', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    status.usage.breakdown.instructionFiles = 3;
    status.usage.instructionFiles = [
      { path: 'AGENTS.md', tokens: 3, absolutePath: '/workspace/AGENTS.md' },
    ];
    const container = render(status, true);
    expect(container.querySelector('button[title="AGENTS.md"]')).toBeNull();
    expect(container.querySelector('[title="AGENTS.md"]')?.tagName).toBe(
      'SPAN',
    );
  });

  it('renders only the unavailable notice for both overview and detail views when status.unavailable is true', () => {
    for (const showDetails of [false, true]) {
      const status = {
        ...makeStatus(0, false),
        unavailable: true,
        usage: {
          ...makeStatus(0, false).usage,
          modelName: '',
          totalTokens: 0,
          contextWindowSize: 0,
          showDetails,
          breakdown: {
            systemPrompt: 0,
            builtinTools: 0,
            mcpTools: 0,
            memoryFiles: 0,
            skills: 0,
            messages: 0,
            freeSpace: 0,
            autocompactBuffer: 0,
          },
        },
      };
      const container = render(status, false, undefined, 'en');
      expect(container.textContent).toContain(
        'Context usage is unavailable for this session.',
      );
      expect(container.textContent).not.toContain('0.0%');
      expect(container.textContent).not.toContain('System prompt');
      expect(container.textContent).not.toContain('/context detail');
      expect(container.textContent).not.toContain('Context window');
    }
  });
});
