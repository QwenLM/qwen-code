// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { SessionDetailsContent } from './sidebar/SessionDetailsTooltip';

const container = document.createElement('div');
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it.each([
  ['en', 'Latest turn started'],
  ['zh-CN', '最近一轮开始时间'],
  ['zh-TW', '最近一輪開始時間'],
  ['ru', 'Начало последнего хода'],
  ['ar', 'بداية الجولة الأخيرة'],
] as const)(
  'renders only current authorized row data without requests (%s)',
  async (language, label) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    root = createRoot(container);
    const render = (
      workspaceCwd: string,
      readOnly = false,
      recencyAt = '2026-01-01T11:00:00Z',
    ) =>
      act(async () => {
        root.render(
          <I18nProvider language={language}>
            <SessionDetailsContent
              variant={workspaceCwd === '/a' ? 'sheet' : 'popover'}
              label="Session"
              time=""
              completedUnread={false}
              readOnly={readOnly}
              session={{
                sessionId: 'same',
                workspaceCwd,
                recencyAt,
                pendingPromptCount: 17,
                goal: {
                  status: 'active',
                  updatedAt: recencyAt,
                  objective: `progress-${workspaceCwd}`,
                },
              }}
            />
          </I18nProvider>,
        );
      });
    const progress = () =>
      container.querySelector('[data-web-shell-session-progress]');
    await render('/a');
    expect(progress()?.textContent).toContain(label);
    expect(progress()?.textContent).toContain('17');
    expect(progress()?.textContent).toContain('progress-/a');
    expect(progress()?.querySelector('time')?.dateTime).toBe(
      '2026-01-01T11:00:00Z',
    );
    await render('/b');
    expect(progress()?.textContent).toContain('progress-/b');
    expect(container.textContent).not.toContain('progress-/a');
    await render('/b', true);
    expect(progress()).toBeNull();
    await render('/b', false, 'invalid');
    expect(progress()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  },
);
