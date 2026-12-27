// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n.js';
import { SettingsMessage } from '../components/messages/SettingsMessage.js';
import { CARE_MODE_STORAGE_KEY, readCareMode } from './care-mode.js';
import {
  cleanupMounted,
  makeState,
  noop,
  render,
  renderPanel,
  themeSetting,
} from '../test/settingsMessageHarness.js';

function setSearchInput(container: HTMLElement, query: string): void {
  const input = container.querySelector<HTMLInputElement>(
    'input[type="search"], input[data-slot="input"]',
  );
  if (!input) {
    throw new Error('Settings search input not found');
  }
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('Care Mode integration in SettingsMessage', () => {
  beforeEach(() => {
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
  });

  afterEach(() => {
    cleanupMounted();
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
  });

  it('mounts CareModeSettingsRow in the UI group and CareModeQuickToggle in the toolbar, synchronized together', () => {
    const container = renderPanel(makeState([themeSetting()], vi.fn()), {
      initialCategory: 'UI',
    });

    const card = container.querySelector('[data-web-shell-care-mode-card]');
    const switchEl = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-care-mode-switch]',
    );
    const quickToggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-care-mode-quick-toggle]',
    );

    expect(card).not.toBeNull();
    expect(switchEl).not.toBeNull();
    expect(quickToggle).not.toBeNull();
    expect(switchEl!.getAttribute('aria-checked')).toBe('false');
    expect(quickToggle!.getAttribute('aria-pressed')).toBe('false');

    // Enabling from the toolbar quick toggle immediately updates the Settings card and localStorage.
    act(() => {
      quickToggle!.click();
    });
    expect(readCareMode()).toBe(true);
    expect(switchEl!.getAttribute('aria-checked')).toBe('true');
    expect(quickToggle!.getAttribute('aria-pressed')).toBe('true');

    // Disabling from the Settings card updates the toolbar quick toggle and clears storage.
    act(() => {
      switchEl!.click();
    });
    expect(readCareMode()).toBe(false);
    expect(switchEl!.getAttribute('aria-checked')).toBe('false');
    expect(quickToggle!.getAttribute('aria-pressed')).toBe('false');
  });

  it('respects builtin:care-mode in presentation includeItems and excludeItems', () => {
    const excluded = renderPanel(makeState([themeSetting()], vi.fn()), {
      initialCategory: 'UI',
      presentation: { excludeItems: ['builtin:care-mode'] },
    });
    expect(
      excluded.querySelector('[data-web-shell-care-mode-card]'),
    ).toBeNull();
    expect(
      excluded.querySelector('[data-web-shell-care-mode-quick-toggle]'),
    ).toBeNull();

    const includedOnly = renderPanel(makeState([themeSetting()], vi.fn()), {
      presentation: { includeItems: ['builtin:care-mode'] },
    });
    expect(
      includedOnly.querySelector('[data-web-shell-care-mode-card]'),
    ).not.toBeNull();
    expect(
      includedOnly.querySelector('[data-web-shell-care-mode-quick-toggle]'),
    ).not.toBeNull();
    expect(includedOnly.textContent).not.toContain('Chat width');
  });

  it.each(['Care mode', 'accessibility', '关怀模式', '老年'])(
    'finds Care Mode when searching Settings for "%s"',
    (query) => {
      const container = render(
        <I18nProvider language="zh-CN">
          <SettingsMessage
            settingsState={makeState([themeSetting()], vi.fn())}
            embedded={true}
            onLanguageChange={noop}
            onOutputLanguageChange={noop}
            onThemeChange={noop}
            onSubDialog={noop}
            chatWidthMode="1000"
            onChatWidthModeChange={noop}
          />
        </I18nProvider>,
      );

      setSearchInput(container, query);
      expect(
        container.querySelector('[data-web-shell-care-mode-card]'),
      ).not.toBeNull();
      expect(container.textContent).toContain('关怀模式');
    },
  );
});
