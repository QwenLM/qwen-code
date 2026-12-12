// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { UsageHistory, UsageNavigation } from './UsageHistory';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
it('hides legacy data and links only matched turns; missing cache is not a miss', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const base = { sessionId: 's', workspaceCwd: '/w' };
  const turn = {
    turnId: 't',
    startMs: 60000,
    requests: 2,
    errors: 1,
    tools: 1,
    slowestMs: 400,
  };
  const minute = {
    startMs: 60000,
    requests: 2,
    errors: 1,
    durationMs: 650,
    cacheInput: 0,
    cached: 0,
    compression: 1,
    retry: 2,
    modelChange: 1,
  };
  const status = {
    ...base,
    usageHistory: {
      truncated: true,
      minutes: [
        minute,
        {
          ...minute,
          startMs: 180000,
          cacheInput: 100,
          cached: 80,
          contextTokens: 700,
        },
      ],
      turns: [turn, { ...turn, turnId: 't2', daemonPromptId: 'p' }],
    },
  };
  const jump = vi.fn();
  const resolve = vi.fn(() => jump);
  try {
    act(() => root.render(<UsageHistory status={base} />));
    expect(container.childElementCount).toBe(0);
    act(() =>
      root.render(
        <I18nProvider language="en">
          <UsageNavigation.Provider value={resolve}>
            <UsageHistory status={status} />
          </UsageNavigation.Provider>
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('Older data omitted');
    expect(container.textContent).toContain('Retry ×2');
    expect(container.textContent).toContain('80.0%');
    expect(container.textContent).toContain('700');
    expect(
      container.querySelectorAll('table')[0].querySelectorAll('tbody')[1]
        .textContent,
    ).toContain('——');
    expect(container.querySelectorAll('button')).toHaveLength(1);
    expect(resolve).toHaveBeenCalledWith(status, 'p');
    container.querySelector('button')!.click();
    expect(jump).toHaveBeenCalledOnce();
    const details = container.querySelector('details')!;
    act(() => {
      details.open = false;
      details.dispatchEvent(new Event('toggle'));
    });
    act(() =>
      root.render(
        <I18nProvider language="zh-TW">
          <UsageNavigation.Provider value={resolve}>
            <UsageHistory status={status} />
          </UsageNavigation.Provider>
        </I18nProvider>,
      ),
    );
    expect(details.open).toBe(false);
    expect(container.textContent).toContain('較早資料已截斷');
    expect(container.textContent).toContain('重試 ×2');
  } finally {
    act(() => root.unmount());
  }
});
