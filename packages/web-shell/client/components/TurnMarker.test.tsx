// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from './ui/tooltip';
import { TurnMarker } from './TurnMarker';

vi.mock('../i18n', () => ({
  useI18n: () => ({
    language: 'zh-CN',
    isRtl: false,
    t: (key: string) => key,
  }),
}));

let root: Root;
let container: HTMLDivElement;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

async function renderMarker({
  label,
  detail,
  onToggleBookmark,
}: {
  label: string;
  detail?: string;
  onToggleBookmark?: (button: HTMLButtonElement) => void;
}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <TooltipProvider delayDuration={0}>
        <TurnMarker
          ordinal={6}
          label={label}
          detail={detail}
          triggerWidth={20}
          bookmarked={false}
          buttonProps={{ 'aria-label': label }}
          onSelect={vi.fn()}
          onToggleBookmark={onToggleBookmark}
        />
      </TooltipProvider>,
    ),
  );
  return container.querySelector<HTMLButtonElement>('[data-turn-ordinal="6"]')!;
}

async function openPopover(trigger: HTMLButtonElement) {
  await act(async () => {
    trigger.click();
  });
  return document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
}

function splitPartsAtWbr(element: HTMLElement): string[] {
  const parts: string[] = [''];
  for (const node of element.childNodes) {
    if (node.nodeName === 'WBR') {
      parts.push('');
    } else {
      parts[parts.length - 1] += node.textContent ?? '';
    }
  }
  return parts;
}

describe('TurnMarker preview text wrapping', () => {
  it('inserts <wbr> at CJK-adjacent quote and path separators in popover mode', async () => {
    const label =
      '读取"/mnt/workspace/.dataworks/proactive/recommendations/index.md"并更新';
    const detail = '查看 /var/log/qwen-code/daemon.log 获取详情';
    const trigger = await renderMarker({
      label,
      detail,
      onToggleBookmark: vi.fn(),
    });
    const popover = await openPopover(trigger);
    const titleButton = popover.querySelector<HTMLButtonElement>(
      'button:not([aria-label="timeline.bookmarkToggle"])',
    )!;
    const titleSpan = titleButton.querySelector<HTMLSpanElement>('span')!;

    expect(titleButton.className).not.toContain('line-clamp-2');
    expect(titleSpan.className).toContain('line-clamp-2');
    expect(titleSpan.className).toContain('[overflow-wrap:anywhere]');
    expect(titleSpan.textContent).toBe(label);
    expect(splitPartsAtWbr(titleSpan)).toEqual([
      '读取',
      '"/',
      'mnt/',
      'workspace/',
      '.dataworks/',
      'proactive/',
      'recommendations/',
      'index.',
      'md"并更新',
    ]);

    const detailSpan = popover.querySelector<HTMLSpanElement>(
      '[data-slot="popover-content"] > span',
    )!;
    expect(detailSpan.className).toContain('line-clamp-3');
    expect(detailSpan.className).toContain('[overflow-wrap:anywhere]');
    expect(detailSpan.textContent).toBe(detail);
    expect(detailSpan.querySelectorAll('wbr').length).toBeGreaterThan(0);
  });

  it('breaks long snake_case and dotted tokens while preserving textContent', async () => {
    const label =
      '读取"very_long_filename_without_any_slashes_at_all_1234567890.json"';
    const trigger = await renderMarker({
      label,
      onToggleBookmark: vi.fn(),
    });
    const popover = await openPopover(trigger);
    const titleSpan = popover.querySelector<HTMLSpanElement>(
      'button:not([aria-label="timeline.bookmarkToggle"]) > span',
    )!;

    expect(titleSpan.textContent).toBe(label);
    expect(splitPartsAtWbr(titleSpan)).toEqual([
      '读取',
      '"very_',
      'long_',
      'filename_',
      'without_',
      'any_',
      'slashes_',
      'at_',
      'all_',
      '1234567890.',
      'json"',
    ]);
  });

  it('does not insert spurious <wbr> elements in short tokens or normal prose', async () => {
    const cases = [
      'Fix TurnMarker.tsx when turn_id is missing',
      '说"你好"和"世界" don\'t break 3.14',
    ];
    for (const label of cases) {
      const trigger = await renderMarker({
        label,
        onToggleBookmark: vi.fn(),
      });
      const popover = await openPopover(trigger);
      const titleSpan = popover.querySelector<HTMLSpanElement>(
        'button:not([aria-label="timeline.bookmarkToggle"]) > span',
      )!;
      expect(titleSpan.textContent).toBe(label);
      expect(titleSpan.querySelectorAll('wbr')).toHaveLength(0);
      act(() => root.unmount());
      container.remove();
    }
  });

  it('formats breakable text and sets overflow-wrap in tooltip mode', async () => {
    const label =
      '读取"/mnt/workspace/.dataworks/proactive/recommendations/index.md"并更新';
    const detail = '详情见 /tmp/output/report.txt';
    const trigger = await renderMarker({ label, detail });

    await act(async () => trigger.focus());
    const tooltip = document.querySelector<HTMLElement>(
      '[data-slot="tooltip-content"]',
    )!;
    const spans = tooltip.querySelectorAll<HTMLSpanElement>(':scope > span');
    const titleSpan = spans[0]!;
    const detailSpan = spans[1]!;

    expect(titleSpan.className).toContain('[overflow-wrap:anywhere]');
    expect(titleSpan.textContent).toBe(label);
    expect(titleSpan.querySelectorAll('wbr').length).toBeGreaterThan(0);
    expect(detailSpan.className).toContain('[overflow-wrap:anywhere]');
    expect(detailSpan.textContent).toBe(detail);
    expect(detailSpan.querySelectorAll('wbr').length).toBeGreaterThan(0);
  });
});
