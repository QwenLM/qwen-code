// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonUsageDashboard } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { UsageDashboardTab } from './UsageDashboardTab';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const state = vi.hoisted(() => ({ dashboard: {} }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useUsageDashboard: () => state,
}));

const hourly: NonNullable<DaemonUsageDashboard['hourly']> = {
  date: '2026-03-08',
  partial: true,
  hours: Array.from({ length: 24 }, (_, hour) => ({
    hour,
    status:
      hour === 2
        ? 'skipped'
        : hour === 3
          ? 'current'
          : hour > 3
            ? 'future'
            : 'past',
    totalTokens: hour === 1 ? 90 : hour === 3 ? 40 : 0,
    inputTokens: hour === 1 ? 80 : hour === 3 ? 30 : 0,
    outputTokens: hour === 1 || hour === 3 ? 10 : 0,
    cachedTokens: hour === 1 ? 20 : 0,
    requests: hour === 1 ? 1 : hour === 3 ? 4 : 0,
    sessions: hour === 1 ? 1 : hour === 3 ? 2 : 0,
    models:
      hour === 1
        ? [{ model: 'first', totalTokens: 90 }]
        : hour === 3
          ? [{ model: 'second', totalTokens: 40 }]
          : [],
  })),
};

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

function render(data?: typeof hourly, range = 'today') {
  state.dashboard = {
    range,
    hourly: data,
    daily: [],
    models: [],
    skills: [],
    heatmap: {},
    summary: {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      requests: 0,
      sessions: 0,
      toolCalls: 0,
    },
  };
  act(() =>
    root.render(
      <I18nProvider language="en">
        <UsageDashboardTab />
      </I18nProvider>,
    ),
  );
  return host.querySelector('section[aria-label="Hourly usage"]');
}

it('hides hourly usage for older daemons and multi-day ranges', () => {
  expect(render()).toBeNull();
  expect(render(hourly, 'week')).toBeNull();
  expect(render(hourly, 'month')).toBeNull();
});

it('renders all 24 idle hours without a peak or bar fills for either metric', () => {
  const panel = render({
    ...hourly,
    partial: false,
    hours: hourly.hours.map(({ hour }) => ({ ...hourly.hours[0]!, hour })),
  })!;
  const metrics = panel.querySelectorAll<HTMLButtonElement>(
    '[role="group"] button',
  );
  expect(metrics).toHaveLength(2);
  for (const metric of metrics) {
    act(() => metric.click());
    expect(panel.querySelectorAll('button[data-status="past"]')).toHaveLength(
      24,
    );
    expect(panel.textContent).not.toContain('peak');
    expect(panel.querySelector('button[data-status] span')).toBeNull();
  }
});

it('caps cache reads at 100% and keeps missing input distinct from zero', () => {
  const panel = render({
    ...hourly,
    hours: hourly.hours.map((h) =>
      h.hour === 1
        ? { ...h, cachedTokens: 120 }
        : h.hour === 3
          ? { ...h, cachedTokens: -10 }
          : h,
    ),
  })!;
  act(() =>
    panel.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(),
  );
  const rates = Array.from(
    panel.querySelectorAll('time'),
    (time) => time.closest('button')!.lastElementChild!.textContent,
  );
  expect([rates[0], rates[1], rates[3]]).toEqual(['—', '100%', '0%']);
});

it('renders an exact zero cache rate as 0% rather than missing', () => {
  const panel = render({
    ...hourly,
    hours: hourly.hours.map((h) =>
      h.hour === 1 ? { ...h, cachedTokens: 0 } : h,
    ),
  })!;
  act(() =>
    panel.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click(),
  );
  const row = panel.querySelectorAll('time')[1]!.closest('button')!;
  expect(Array.from(row.children, (cell) => cell.textContent)).toEqual([
    '01:00',
    '90',
    '1',
    '1',
    '0%',
  ]);
});

it('distinguishes zero, skipped and future hours, and switches the peak and scale', () => {
  const panel = render(hourly)!;
  expect(panel.textContent).toContain('Partial history');
  const bars = panel.querySelectorAll<HTMLButtonElement>('button[data-status]');
  expect(bars).toHaveLength(24);
  expect(bars[0]!.disabled).toBe(false);
  expect(bars[0]!.title).toContain('tokens 0');
  expect(bars[2]!.disabled).toBe(true);
  expect(bars[2]!.title).toContain('Skipped hour');
  expect(bars[3]!.title).toContain('Current hour');
  expect(bars[4]!.disabled).toBe(true);
  expect(bars[4]!.title).toContain('Future');
  expect(panel.textContent).toContain('peak 01:00 · 90');
  expect(bars[1]!.querySelector('span')!.style.height).toBe('100%');
  act(() =>
    panel
      .querySelector<HTMLButtonElement>('[role="group"] button:last-child')!
      .click(),
  );
  expect(panel.textContent).toContain('peak 03:00 · 4');
  expect(bars[1]!.querySelector('span')!.style.height).toBe('25%');
});

it('shows details next to the selected bar or row and resets on date change', () => {
  const panel = render(hourly)!;
  expect(panel.querySelector('time')).toBeNull();
  act(() =>
    panel.querySelector<HTMLButtonElement>('[data-status="current"]')!.click(),
  );
  expect(panel.textContent).toContain('second');
  act(() =>
    panel.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click(),
  );
  const row = panel.querySelectorAll('time')[1]!.closest('button')!;
  expect(Array.from(row.children, (cell) => cell.textContent)).toEqual([
    '01:00',
    '90',
    '1',
    '1',
    '25%',
  ]);
  act(() => row.click());
  expect(panel.textContent).not.toContain('second');
  expect(row.nextElementSibling!.textContent).toContain(
    'Input tokens 80 · Output tokens 10',
  );
  expect(row.nextElementSibling!.textContent).toContain('first90');
  act(() => row.click());
  expect(panel.textContent).not.toContain('first');
  act(() => row.click());
  const next = render({ ...hourly, date: '2026-03-09', partial: false })!;
  expect(next.querySelector('time')).toBeNull();
  expect(next.querySelector('[data-status][aria-pressed="true"]')).toBeNull();
  expect(next.textContent).not.toContain('Partial history');
});
