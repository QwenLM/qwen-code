// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { UsageHistory, UsageNavigation } from './UsageHistory';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
it('renders an em dash for unknown per-turn tools counts', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const base = { sessionId: 's', workspaceCwd: '/w' };
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <UsageHistory
            status={{
              ...base,
              usageHistory: {
                truncated: false,
                minutes: [],
                turns: [
                  {
                    turnId: 't-unknown-tools',
                    startMs: 60000,
                    requests: 1,
                    errors: 0,
                    slowestMs: 100,
                  },
                ],
              },
            }}
          />
        </I18nProvider>,
      ),
    );
    const details = container.querySelector('details')!;
    act(() => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    const cells = [...container.querySelectorAll('table tbody tr td')].map(
      (cell) => cell.textContent,
    );
    expect(cells).toContain('—');
  } finally {
    act(() => root.unmount());
  }
});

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
  const resolve = Object.assign(
    vi.fn(() => jump),
    {
      getPromptPreview: (_s: typeof status, id: string) =>
        id === 'p' ? 'Explain the panel layout' : undefined,
    },
  );
  try {
    window.localStorage.clear();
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
    const details = container.querySelector('details')!;
    expect(details.getAttribute('data-testid')).toBe('token-usage-history');
    expect(details.open).toBe(false);
    expect(container.querySelector('summary h3')?.textContent).toBe(
      'Live history · 1 min',
    );
    expect(container.querySelector('summary svg')).not.toBeNull();
    expect(container.textContent).toContain('Older data omitted');
    act(() => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(container.textContent).toContain('Retry ×2');
    expect(container.textContent).toContain('80.0%');
    expect(container.textContent).toContain('700');
    expect(container.textContent).toContain('Explain the panel layout');
    expect(
      container.querySelectorAll('table')[0].querySelectorAll('tbody')[1]
        .textContent,
    ).toContain('——');
    const turnsTable = container.querySelectorAll('table')[1];
    expect(turnsTable.querySelector('caption')?.textContent).toBe('User turns');
    expect(turnsTable.querySelector('thead th')?.textContent).toBe('');
    const buttons = container.querySelectorAll('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute('aria-label')).toContain('Go to turn');
    expect(resolve).toHaveBeenCalledWith(status, 'p');
    buttons[0].click();
    expect(jump).toHaveBeenCalledOnce();
    // Remount to prove open state persisted in localStorage, not DOM residue.
    act(() => root.unmount());
    const remountRoot = createRoot(container);
    try {
      act(() =>
        remountRoot.render(
          <I18nProvider language="zh-TW">
            <UsageNavigation.Provider value={resolve}>
              <UsageHistory status={status} />
            </UsageNavigation.Provider>
          </I18nProvider>,
        ),
      );
      const remountedDetails = container.querySelector('details')!;
      expect(remountedDetails.open).toBe(true);
      expect(container.textContent).toContain('較早資料已截斷');
      expect(container.textContent).toContain('重試 ×2');
      // Turns-only history (before first model finishes) hides empty minutes table.
      act(() =>
        remountRoot.render(
          <I18nProvider language="en">
            <UsageHistory
              status={{
                ...base,
                usageHistory: { truncated: false, minutes: [], turns: [turn] },
              }}
            />
          </I18nProvider>,
        ),
      );
      expect(container.querySelectorAll('table')).toHaveLength(1);
      act(() => {
        remountedDetails.open = false;
        remountedDetails.dispatchEvent(new Event('toggle'));
      });
      expect(remountedDetails.open).toBe(false);
      expect(container.textContent).not.toContain('Avg');
    } finally {
      act(() => remountRoot.unmount());
    }
    return;
  } finally {
    window.localStorage.clear();
  }
});
