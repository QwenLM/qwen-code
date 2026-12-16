// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { getTranslator, loadLanguage } from '../../i18n';
import {
  cleanupMounted,
  makeState,
  renderPanel,
  boolSetting,
} from '../../test/settingsMessageHarness';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(cleanupMounted);

it.each([
  ['en', 'only your draft', 'separate send button'],
  ['zh-CN', '只提交草稿', '独立发送按钮'],
  ['zh-TW', '只送出草稿', '獨立傳送按鈕'],
  ['ru', 'только черновик', 'отдельную кнопку'],
  ['ar', 'المسودة فقط', 'زر الإرسال المنفصل'],
] as const)('explains both actions in %s', async (locale, draft, send) => {
  await loadLanguage(locale);
  const t = getTranslator(locale);
  const enabled = t('settings.description.ui.enableFollowupSuggestions');
  expect(enabled).toContain(draft);
  expect(enabled).not.toContain('Enter');
  const count = t('settings.description.ui.followupSuggestionCount');
  expect(count).toContain(send);
  expect(count).toContain('2–3');
});

it.each(['user', 'workspace'] as const)(
  'writes a numeric count without enabling suggestions in %s scope',
  async (scope) => {
    const save = vi.fn().mockResolvedValue({ requiresRestart: false });
    const setting = {
      ...boolSetting(),
      category: 'UI',
      description: 'server description',
      key: 'ui.enableFollowupSuggestions',
      values: { effective: false },
    };
    const key = 'ui.followupSuggestionCount';
    const panel = renderPanel(
      makeState(
        [
          setting,
          {
            ...setting,
            key,
            type: 'number',
            minimum: 1,
            maximum: 3,
            default: 1,
            values: { effective: 1, user: 2 },
          },
        ],
        save,
      ),
      { initialCategory: 'UI', initialScope: scope },
    );
    expect(panel.textContent).toContain('only your draft');
    const trigger = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Follow-up Suggestion Count"]',
    );
    expect(trigger?.textContent).toBe(scope === 'user' ? '2' : '1');
    await act(async () => trigger!.click());
    const options = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    expect(options.map((o) => o.textContent)).toEqual(['1', '2', '3']);
    await act(async () => options[2].click());
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(scope, key, 3);
  },
);

it.each([1.5, 4])(
  'keeps the numeric editor for a nonstandard count %s',
  (count) => {
    const setting = {
      ...boolSetting(),
      category: 'UI',
      description: 'server description',
      key: 'ui.enableFollowupSuggestions',
      values: { effective: false },
    };
    const key = 'ui.followupSuggestionCount';
    const panel = renderPanel(
      makeState(
        [
          setting,
          {
            ...setting,
            key,
            type: 'number',
            default: 1,
            values: { effective: count },
          },
        ],
        vi.fn().mockResolvedValue({ requiresRestart: false }),
      ),
      { initialCategory: 'UI', initialScope: 'user' },
    );
    expect(
      panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Follow-up Suggestion Count"]',
      ),
    ).toBeNull();
    const input = panel.querySelector<HTMLInputElement>(`input[name="${key}"]`);
    expect(input?.type).toBe('number');
    expect(input?.value).toBe(String(count));
  },
);

it('keeps another numeric setting out of the count selector', () => {
  const panel = renderPanel(
    makeState(
      [
        {
          ...boolSetting(),
          category: 'UI',
          key: 'ui.otherNumber',
          label: 'Other Number',
          type: 'number',
          values: { effective: 2 },
        },
      ],
      vi.fn().mockResolvedValue({ requiresRestart: false }),
    ),
    { initialCategory: 'UI', initialScope: 'user' },
  );
  expect(
    panel.querySelector<HTMLButtonElement>('button[aria-label="Other Number"]'),
  ).toBeNull();
  const input = panel.querySelector<HTMLInputElement>(
    'input[name="ui.otherNumber"]',
  );
  expect(input?.type).toBe('number');
  expect(input?.value).toBe('2');
});
