// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { UsageTimeline } from './UsageTimeline';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const model = { id: 'm', kind: 'model', startMs: 100, endMs: 160 } as const;
const wait = { id: 'w', kind: 'wait', startMs: 120, endMs: 150 } as const;
const spans = [
  { id: 'later', kind: 'model', startMs: 180, endMs: 200 },
  { ...wait, id: 'subwait', startMs: 130, endMs: 155, agentId: 'child' },
  wait,
  model,
  model,
  { ...model, id: 'wrapper', kind: 'agent' },
  {
    ...model,
    id: 't',
    kind: 'tool',
    label: 'read',
    turnId: 'sess-uuid########1',
    agentId: 'child',
  },
] as const;

function mount() {
  const el = document.createElement('div');
  const root = createRoot(el);
  function render(
    executionSpans: readonly (typeof spans)[number][],
    executionSpansTruncated?: boolean,
  ) {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <UsageTimeline
            status={{ sessionId: 's', executionSpans, executionSpansTruncated }}
            fallback="empty"
          />
        </I18nProvider>,
      ),
    );
  }
  render(spans);
  const totals = () => el.querySelector('[aria-live]')!.textContent;
  function move(label: string, offset: number) {
    const input = el.querySelector(`[aria-label="${label}"]`)!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, String(offset));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  function click(label: string) {
    act(() =>
      Array.from(el.querySelectorAll('button'))
        .find((b) => b.textContent === label)!
        .click(),
    );
  }
  return {
    el,
    totals,
    render,
    move,
    click,
    cleanup: () => act(() => root.unmount()),
  };
}

it('shows the retention notice only while the refreshed timeline is truncated', ({
  onTestFinished,
}) => {
  const { el, render, cleanup } = mount();
  onTestFinished(cleanup);
  const notice = 'The timeline shows only recent execution intervals.';
  expect(el.textContent).not.toContain(notice);
  render(spans, true);
  expect(el.textContent).toContain(notice);
  expect(el.querySelector('summary h3')?.textContent).toBe(
    'Execution timeline',
  );
  expect(
    el.querySelector('details[data-testid="token-usage-timeline"]'),
  ).not.toBeNull();
  render(spans, false);
  expect(el.textContent).not.toContain(notice);
  expect(el.textContent).toContain('Elapsed: 100 ms');
});

it('clips parallel work and unions waits without counting envelopes or duplicate IDs', ({
  onTestFinished,
}) => {
  const { el, totals, move, click, cleanup } = mount();
  onTestFinished(cleanup);
  expect(totals()).toContain(
    'Elapsed: 100 msCumulative work: 140 msWait: 35 ms',
  );
  expect(
    el.querySelector('[aria-label="Start"]')!.getAttribute('aria-valuetext'),
  ).toContain('GMT');
  expect(el.textContent).toContain('Main Agent');
  expect(el.textContent).toContain('Agent · child');
  expect(el.textContent).toContain('Tool · read');
  move('Start', 25);
  move('End', 40);
  expect(totals()).toContain('Elapsed: 15 msCumulative work: 30 msWait: 15 ms');
  click('Zoom to selection');
  expect(el.querySelector<HTMLInputElement>('[aria-label="End"]')!.max).toBe(
    '15',
  );
  const bars = el.querySelectorAll<HTMLElement>(
    'section [aria-hidden] > :last-child',
  );
  expect(bars).toHaveLength(5);
  expect(bars[0].style.width).toBe('100%');
  expect(parseFloat(bars[4].style.left)).toBeCloseTo(100 / 3);
  expect(el.textContent).toContain('Tool · read · 15 ms');
  expect(el.textContent).not.toContain('sess-uuid########1');
});

it('compares a half-open gap and drops stale ranges on retention', ({
  onTestFinished,
}) => {
  const { el, totals, move, click, render, cleanup } = mount();
  onTestFinished(cleanup);
  move('Start', 25);
  move('End', 40);
  click('Pin for comparison');
  move('Start', 60);
  move('End', 80);
  expect(totals()).toContain('Elapsed: 20 msNo recorded activityReference');
  expect(totals()).toContain('Cumulative work: 30 msWait: 15 ms');
  click('Zoom to selection');
  move('Start', 5);
  const details = el.querySelector('details')!;
  for (const open of [false, true]) {
    act(() => {
      details.open = open;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(Boolean(el.querySelector('input'))).toBe(open);
  }
  expect(totals()).toContain('Elapsed: 15 msNo recorded activityReference');
  render([spans[0]]);
  render(spans);
  expect(totals()).not.toContain('Reference');
  expect(totals()).toContain('Elapsed: 100 ms');
  render([spans[0]]);
  expect(totals()).toContain('Cumulative work: 20 ms');
  move('Start', 10);
  move('End', 2);
  expect(totals()).toContain('Elapsed: 1 ms');
  click('Reset');
  expect(totals()).toContain('Elapsed: 20 ms');
  render([]);
  expect(el.textContent).toBe('empty');
});

it('groups background auto-memory tracks into a collapsed subgroup', ({
  onTestFinished,
}) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const bgSpans = [
    ...spans,
    {
      id: 'bg-agent',
      kind: 'agent' as const,
      startMs: 110,
      endMs: 180,
      agentId: 'managed-auto-memory-extractor-86c6bba5',
    },
    {
      id: 'bg-model',
      kind: 'model' as const,
      startMs: 112,
      endMs: 175,
      agentId: 'managed-auto-memory-extractor-86c6bba5',
      label: 'qwen-plus',
    },
  ];
  act(() => {
    root.render(
      <I18nProvider language="en">
        <UsageTimeline
          status={{ sessionId: 's', executionSpans: bgSpans }}
          fallback="empty"
        />
      </I18nProvider>,
    );
  });
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
  });
  expect(host.textContent).toContain('Background memory · 1 runs · 2 spans');
  const bgDetails = host.querySelector<HTMLDetailsElement>(
    '[data-testid="token-usage-timeline"] details',
  )!;
  expect(bgDetails.open).toBe(false);
  act(() => {
    bgDetails.open = true;
    bgDetails.dispatchEvent(new Event('toggle'));
  });
  expect(bgDetails.textContent).toContain(
    'managed-auto-memory-extractor · 86c6bba5',
  );
});
