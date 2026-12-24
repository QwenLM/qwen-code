// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import {
  cleanupMounted,
  makeState,
  renderPanel,
} from '../test/settingsMessageHarness';
import {
  CHAT_NOISE_MODE_STORAGE_KEY,
  readChatNoiseMode,
  resetChatNoiseModeFallbackForTests,
} from './chat-noise-mode';
import { useChatNoiseMode } from './use-chat-noise-mode';
import { ChatNoiseModeSettingsRow } from './ChatNoiseModeSettingsRow';
import {
  CHAT_NOISE_MODE_MESSAGES_AR,
  CHAT_NOISE_MODE_MESSAGES_EN,
  CHAT_NOISE_MODE_MESSAGES_JA,
  CHAT_NOISE_MODE_MESSAGES_RU,
  CHAT_NOISE_MODE_MESSAGES_ZH,
  CHAT_NOISE_MODE_MESSAGES_ZH_TW,
} from './chat-noise-mode-messages';
import * as messagesTranscriptStub from './chat-noise-mode-messages.transcript-stub';
import * as filterTranscriptStub from './use-chat-noise-mode-filter.transcript-stub';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function setSearchValue(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    'input[role="searchbox"]',
  );
  if (!input) throw new Error('searchbox not found');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

function ModeReader() {
  const { mode } = useChatNoiseMode();
  return <span data-testid="live-mode">{mode}</span>;
}

describe('ChatNoiseModeSettingsRow', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    resetChatNoiseModeFallbackForTests();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    cleanupMounted();
    localStorage.clear();
    resetChatNoiseModeFallbackForTests();
  });

  function renderRow(language: WebShellLanguage = 'en') {
    const ref = createRef<HTMLDivElement>();
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <ChatNoiseModeSettingsRow ref={ref} />
          <ModeReader />
        </I18nProvider>,
      );
    });
    return ref;
  }

  it('forwards ref, switches modes via Select, persists to localStorage, and notifies live subscribers', async () => {
    const ref = renderRow('en');
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
    expect(host.querySelector('[data-testid="live-mode"]')?.textContent).toBe(
      'show-all',
    );

    const trigger = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Tool calls in chat"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('Show all');

    await act(async () => {
      trigger!.click();
    });
    const options = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    expect(options.map((o) => o.textContent)).toEqual([
      'Show all',
      'Hide successful',
      'Hide all',
      'Zen',
    ]);

    await act(async () => {
      options[3]!.click();
    });
    expect(localStorage.getItem(CHAT_NOISE_MODE_STORAGE_KEY)).toBe('zen');
    expect(readChatNoiseMode()).toBe('zen');
    expect(host.querySelector('[data-testid="live-mode"]')?.textContent).toBe(
      'zen',
    );
    expect(trigger?.textContent).toContain('Zen');
  });

  it('keeps the settings select and other live subscribers in sync when localStorage.setItem throws', async () => {
    renderRow('en');
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      });
    try {
      const trigger = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Tool calls in chat"]',
      );
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.click();
      });
      const zenOption = Array.from(
        document.querySelectorAll<HTMLElement>('[role="option"]'),
      ).find((option) => option.textContent === 'Zen');
      expect(zenOption).toBeDefined();
      await act(async () => {
        zenOption!.click();
      });
      expect(host.querySelector('[data-testid="live-mode"]')?.textContent).toBe(
        'zen',
      );
      expect(localStorage.getItem(CHAT_NOISE_MODE_STORAGE_KEY)).toBeNull();
      expect(readChatNoiseMode()).toBe('zen');
      expect(
        host.querySelector<HTMLButtonElement>(
          'button[aria-label="Tool calls in chat"]',
        )?.textContent,
      ).toContain('Zen');
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('renders inside SettingsMessage UI category and is discoverable via settings search', () => {
    const panel = renderPanel(makeState([], vi.fn()), {
      initialCategory: 'UI',
    });
    expect(
      panel.querySelector('[data-chat-noise-mode-settings]'),
    ).not.toBeNull();
    expect(panel.textContent).toContain('Tool calls in chat');

    setSearchValue(panel, 'zen');
    expect(
      panel.querySelector('[data-chat-noise-mode-settings]'),
    ).not.toBeNull();

    setSearchValue(panel, '禅模式');
    expect(
      panel.querySelector('[data-chat-noise-mode-settings]'),
    ).not.toBeNull();
  });
});

describe('chat-noise-mode i18n parity & transcript stubs', () => {
  const catalogs: Array<[WebShellLanguage, Record<string, unknown>]> = [
    ['en', CHAT_NOISE_MODE_MESSAGES_EN],
    ['zh-CN', CHAT_NOISE_MODE_MESSAGES_ZH],
    ['zh-TW', CHAT_NOISE_MODE_MESSAGES_ZH_TW],
    ['ru', CHAT_NOISE_MODE_MESSAGES_RU],
    ['ar', CHAT_NOISE_MODE_MESSAGES_AR],
    ['ja', CHAT_NOISE_MODE_MESSAGES_JA],
  ];

  it('defines matching non-empty keys across all 6 languages', () => {
    const expectedKeys = Object.keys(CHAT_NOISE_MODE_MESSAGES_EN).sort();
    expect(expectedKeys.length).toBeGreaterThan(0);
    for (const [, catalog] of catalogs) {
      expect(Object.keys(catalog).sort()).toEqual(expectedKeys);
      for (const value of Object.values(catalog)) {
        expect(typeof value === 'string' && value.trim().length > 0).toBe(true);
      }
    }
  });

  it('keeps Traditional Chinese strings free of Simplified-only glyphs', () => {
    for (const value of Object.values(CHAT_NOISE_MODE_MESSAGES_ZH_TW)) {
      if (typeof value !== 'string') continue;
      expect(value).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('wires the Japanese chat noise labels into the translator', () => {
    const t = getTranslator('ja');
    expect(t('settings.label.ui.chatNoiseMode')).toBe(
      'チャット内のツール呼び出し',
    );
    expect(t('settings.option.ui.chatNoiseMode.zen')).toBe('Zen');
  });

  it('exports empty message catalogs and passthrough filter in transcript stubs', () => {
    expect(messagesTranscriptStub.CHAT_NOISE_MODE_MESSAGES_EN).toEqual({});
    expect(messagesTranscriptStub.CHAT_NOISE_MODE_MESSAGES_ZH).toEqual({});
    expect(messagesTranscriptStub.CHAT_NOISE_MODE_MESSAGES_ZH_TW).toEqual({});
    expect(messagesTranscriptStub.CHAT_NOISE_MODE_MESSAGES_RU).toEqual({});
    expect(messagesTranscriptStub.CHAT_NOISE_MODE_MESSAGES_AR).toEqual({});
    expect(messagesTranscriptStub.CHAT_NOISE_MODE_MESSAGES_JA).toEqual({});

    const stubFilter = filterTranscriptStub.useChatNoiseModeFilter();
    expect(stubFilter.mode).toBe('show-all');
    const items: never[] = [];
    expect(stubFilter.apply(items, items)).toBe(items);
    expect(
      stubFilter.isHiddenStreamingTail({
        type: 'turn_outputs',
        key: 'k',
        turnId: 'u1',
        changes: [],
        artifacts: [],
        scheduledTasks: [],
      }),
    ).toBe(false);
    expect(stubFilter.isTargetVisible(items, { messageId: 'm1' })).toBe(true);
    expect(stubFilter.revealTarget({ messageId: 'm1' }, items)).toBe(false);
  });
});
