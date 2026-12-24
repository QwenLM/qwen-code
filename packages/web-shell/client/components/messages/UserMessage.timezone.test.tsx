// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { I18nProvider } from '../../i18n';
import { UserMessage } from './UserMessage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function runMessage(hour: string, zone?: string) {
  return [
    'Scheduled task: Review PRs',
    'Task ID: task-1',
    `Schedule: 0 ${Number(hour)} * * *${zone ? ` (timezone: ${zone})` : ''}`,
    `Triggered at: 2026-08-26T${hour}:00:00.000Z`,
    'Trigger: scheduled',
    'Session: new chat for this run',
    '',
    'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.',
    '',
    'review the next PR',
  ].join('\n');
}

describe('UserMessage scheduled task time zones', () => {
  it('leaves the scheduler zone unknown for legacy runs', () => {
    const { container } = render(
      <I18nProvider language="en">
        <UserMessage content={runMessage('09')} source="cron" />
      </I18nProvider>,
    );
    expect(container.querySelector('code')?.textContent).toBe(
      'Daily at 09:00 (Schedule timezone unknown)',
    );
  });

  it.each(['+00:00', '+08:00', '-03:30', '+05:45', 'Europe/Paris'])(
    'preserves the schedule and its recorded timezone %s',
    (zone) => {
      const { container } = render(
        <I18nProvider language="en">
          <UserMessage content={runMessage('09', zone)} source="cron" />
        </I18nProvider>,
      );
      expect(container.querySelector('code')?.textContent).toBe(
        `Daily at 09:00 (Schedule timezone ${zone})`,
      );
    },
  );

  it.each([
    ['Asia/Shanghai', '09', '2026/8/26 17:00:00'],
    ['UTC', '09', '2026/8/26 09:00:00'],
    ['America/Los_Angeles', '01', '2026/8/25 18:00:00'],
  ])('shows UTC and %s', (timeZone, hour, expected) => {
    const local = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      dateStyle: 'short',
      timeStyle: 'medium',
    });
    vi.spyOn(Intl, 'DateTimeFormat').mockReturnValue(local);
    vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (
      this: Date,
    ) {
      return local.format(this);
    });
    const { container: card } = render(
      <I18nProvider language="zh-CN">
        <UserMessage content={runMessage(hour, 'UTC')} source="cron" />
      </I18nProvider>,
    );
    expect(card.querySelector('code')?.textContent).toBe(
      `每天 ${hour}:00 (调度时区 UTC)`,
    );
    expect(card.querySelector('time')?.textContent).toBe(
      `${expected} (浏览器本地时间 ${timeZone})`,
    );
  });
});
