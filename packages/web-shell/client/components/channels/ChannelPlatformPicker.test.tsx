/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  ChannelMethodDetails,
  ChannelPlatformPicker,
} from './ChannelPlatformPicker';
import { pickerMessages } from './channel-platform-picker-messages';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const container = document.createElement('div');
document.body.append(container);
const root = createRoot(container);
afterEach(() => {
  act(() => root.render(null));
});

function descriptor(type: string) {
  return { type, displayName: type, manageable: true, fields: [] };
}

const ding = {
  type: 'dingtalk',
  displayName: 'DingTalk',
  methods: [
    descriptor('dingtalk'),
    { ...descriptor('dingtalk-webhook'), displayName: 'Outgoing Hook' },
  ],
};
const others = [
  ...['github', 'gitlab', 'email'].map((type) => ({
    type,
    displayName: type,
    methods: [descriptor(type)],
  })),
  {
    type: 'generic-webhook',
    displayName: 'Generic Webhook',
    methods: [descriptor('generic-hook-method')],
  },
];

function PickerHarness(
  props: Pick<
    ComponentProps<typeof ChannelPlatformPicker>,
    'platforms' | 'disabled' | 'getPlatformName' | 'onSelect'
  >,
) {
  const [query, setQuery] = useState('');
  return (
    <ChannelPlatformPicker {...props} query={query} onQueryChange={setQuery} />
  );
}

function render(disabled = false, methods = ding.methods) {
  const select = vi.fn();
  act(() =>
    root.render(
      <I18nProvider language="zh-CN">
        <PickerHarness
          platforms={[{ ...ding, methods }, ...others]}
          disabled={disabled}
          getPlatformName={(p) =>
            p.type === 'dingtalk'
              ? '钉钉'
              : p.type === 'generic-webhook'
                ? 'Hook Label'
                : p.displayName
          }
          onSelect={select}
        />
      </I18nProvider>,
    ),
  );
  return select;
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, value);
}

function search(value: string) {
  const input = container.querySelector('input')!;
  act(() => {
    setInputValue(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

function categoryPlatforms() {
  return Array.from(container.querySelectorAll('h3'), (heading) => [
    heading.textContent,
    Array.from(
      heading.nextElementSibling?.querySelectorAll('[data-testid]') ?? [],
      (button) => button.getAttribute('data-testid'),
    ),
  ]);
}

it('keeps the full list during IME composition and filters after commit', () => {
  render();
  const full = categoryPlatforms();
  const input = container.querySelector<HTMLInputElement>('input')!;
  act(() => {
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
  });
  act(() => {
    setInputValue(input, 'dingding');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input.value).toBe('dingding');
  expect(categoryPlatforms()).toEqual(full);
  expect(container.querySelector('[role="status"]')).toBeNull();
  act(() => {
    setInputValue(input, '钉钉');
    input.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true, data: '钉钉' }),
    );
  });
  expect(categoryPlatforms()).toEqual([
    ['通信与邮件', ['channel-platform-dingtalk']],
  ]);
  expect(container.querySelector('[role="status"]')).toBeNull();
});

it('keeps IME preedit local until committed to the parent', () => {
  const onQueryChange = vi.fn();
  act(() =>
    root.render(
      <I18nProvider language="zh-CN">
        <ChannelPlatformPicker
          platforms={[ding, ...others]}
          disabled={false}
          getPlatformName={(p) =>
            p.type === 'dingtalk' ? '钉钉' : p.displayName
          }
          onSelect={vi.fn()}
          query=""
          onQueryChange={onQueryChange}
        />
      </I18nProvider>,
    ),
  );
  const full = categoryPlatforms();
  const input = container.querySelector<HTMLInputElement>('input')!;
  act(() => {
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    setInputValue(input, 'dingding');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input.value).toBe('dingding');
  expect(onQueryChange).not.toHaveBeenCalled();
  expect(categoryPlatforms()).toEqual(full);
  act(() => {
    setInputValue(input, '钉钉');
    input.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true, data: '钉钉' }),
    );
  });
  expect(onQueryChange).toHaveBeenLastCalledWith('钉钉');
  expect(onQueryChange).toHaveBeenCalledTimes(1);
  expect(input.value).toBe('钉钉');
  expect(categoryPlatforms()).toEqual([
    ['通信与邮件', ['channel-platform-dingtalk']],
  ]);
  act(() => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(onQueryChange).toHaveBeenCalledTimes(1);
  act(() => {
    setInputValue(input, 'git');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(onQueryChange).toHaveBeenLastCalledWith('git');
  expect(onQueryChange).toHaveBeenCalledTimes(2);
  expect(input.value).toBe('git');
  expect(categoryPlatforms()).toEqual([
    ['代码仓库', ['channel-platform-github', 'channel-platform-gitlab']],
  ]);
});

it('commits the full input value rather than CompositionEvent.data', () => {
  const onQueryChange = vi.fn();
  act(() =>
    root.render(
      <I18nProvider language="zh-CN">
        <ChannelPlatformPicker
          platforms={[ding, ...others]}
          disabled={false}
          getPlatformName={(p) =>
            p.type === 'dingtalk' ? '钉钉' : p.displayName
          }
          onSelect={vi.fn()}
          query=""
          onQueryChange={onQueryChange}
        />
      </I18nProvider>,
    ),
  );
  const input = container.querySelector<HTMLInputElement>('input')!;
  act(() => {
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    setInputValue(input, 'x钉钉');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true, data: '钉钉' }),
    );
  });
  expect(onQueryChange).toHaveBeenLastCalledWith('x钉钉');
  expect(input.value).toBe('x钉钉');
  expect(categoryPlatforms()).toEqual([]);
});

it('does not emit a query change for an unchanged cancelled composition', () => {
  const onQueryChange = vi.fn();
  act(() =>
    root.render(
      <I18nProvider language="zh-CN">
        <ChannelPlatformPicker
          platforms={[ding, ...others]}
          disabled={false}
          getPlatformName={(p) =>
            p.type === 'dingtalk' ? '钉钉' : p.displayName
          }
          onSelect={vi.fn()}
          query=""
          onQueryChange={onQueryChange}
        />
      </I18nProvider>,
    ),
  );
  const input = container.querySelector<HTMLInputElement>('input')!;
  act(() => {
    setInputValue(input, 'git');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(onQueryChange).toHaveBeenCalledTimes(1);
  expect(categoryPlatforms()).toEqual([
    ['代码仓库', ['channel-platform-github', 'channel-platform-gitlab']],
  ]);
  act(() => {
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    setInputValue(input, 'gitpin');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input.value).toBe('gitpin');
  expect(onQueryChange).toHaveBeenCalledTimes(1);
  act(() => {
    setInputValue(input, 'git');
    input.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true, data: 'git' }),
    );
  });
  expect(input.value).toBe('git');
  expect(onQueryChange).toHaveBeenCalledTimes(1);
  act(() => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(onQueryChange).toHaveBeenCalledTimes(1);
  expect(categoryPlatforms()).toEqual([
    ['代码仓库', ['channel-platform-github', 'channel-platform-gitlab']],
  ]);
  act(() => {
    setInputValue(input, 'email');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(onQueryChange).toHaveBeenLastCalledWith('email');
  expect(onQueryChange).toHaveBeenCalledTimes(2);
  expect(input.value).toBe('email');
  expect(categoryPlatforms()).toEqual([
    ['通信与邮件', ['channel-platform-email']],
  ]);
});

it('syncs an externally changed query and its display value', () => {
  const onQueryChange = vi.fn();
  const renderWith = (query: string) =>
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <ChannelPlatformPicker
            platforms={[ding, ...others]}
            disabled={false}
            getPlatformName={(p) =>
              p.type === 'dingtalk' ? '钉钉' : p.displayName
            }
            onSelect={vi.fn()}
            query={query}
            onQueryChange={onQueryChange}
          />
        </I18nProvider>,
      ),
    );
  renderWith('');
  const full = categoryPlatforms();
  renderWith('Generic Webhook');
  expect(container.querySelector<HTMLInputElement>('input')!.value).toBe(
    'Generic Webhook',
  );
  expect(categoryPlatforms()).toEqual([
    ['Webhook 集成', ['channel-platform-generic-webhook']],
  ]);
  renderWith('');
  expect(container.querySelector<HTMLInputElement>('input')!.value).toBe('');
  expect(categoryPlatforms()).toEqual(full);
});

it('clears active IME preedit and restores the full list', () => {
  const onQueryChange = vi.fn();
  act(() =>
    root.render(
      <I18nProvider language="zh-CN">
        <ChannelPlatformPicker
          platforms={[ding, ...others]}
          disabled={false}
          getPlatformName={(p) =>
            p.type === 'dingtalk' ? '钉钉' : p.displayName
          }
          onSelect={vi.fn()}
          query=""
          onQueryChange={onQueryChange}
        />
      </I18nProvider>,
    ),
  );
  const full = categoryPlatforms();
  const input = container.querySelector<HTMLInputElement>('input')!;
  act(() => {
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    setInputValue(input, 'dingding');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const clear = container.querySelector<HTMLButtonElement>(
    '[aria-label="清除搜索"]',
  )!;
  expect(clear).not.toBeNull();
  act(() => clear.click());
  expect(input.value).toBe('');
  expect(onQueryChange).toHaveBeenLastCalledWith('');
  expect(onQueryChange).not.toHaveBeenCalledWith('dingding');
  expect(categoryPlatforms()).toEqual(full);
  act(() => {
    setInputValue(input, 'git');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(onQueryChange).toHaveBeenLastCalledWith('git');
  expect(input.value).toBe('git');
  expect(categoryPlatforms()).toEqual([
    ['代码仓库', ['channel-platform-github', 'channel-platform-gitlab']],
  ]);
});

it('clears committed state so the same query can be submitted again', () => {
  const onQueryChange = vi.fn();
  act(() =>
    root.render(
      <I18nProvider language="zh-CN">
        <ChannelPlatformPicker
          platforms={[ding, ...others]}
          disabled={false}
          getPlatformName={(p) =>
            p.type === 'dingtalk' ? '钉钉' : p.displayName
          }
          onSelect={vi.fn()}
          query=""
          onQueryChange={onQueryChange}
        />
      </I18nProvider>,
    ),
  );
  const full = categoryPlatforms();
  const input = container.querySelector<HTMLInputElement>('input')!;
  act(() => {
    setInputValue(input, 'git');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(onQueryChange).toHaveBeenCalledTimes(1);
  const clear = container.querySelector<HTMLButtonElement>(
    '[aria-label="清除搜索"]',
  )!;
  act(() => clear.click());
  expect(onQueryChange).toHaveBeenLastCalledWith('');
  expect(onQueryChange).toHaveBeenCalledTimes(2);
  expect(categoryPlatforms()).toEqual(full);
  act(() => {
    setInputValue(input, 'git');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(onQueryChange).toHaveBeenLastCalledWith('git');
  expect(onQueryChange).toHaveBeenCalledTimes(3);
  expect(categoryPlatforms()).toEqual([
    ['代码仓库', ['channel-platform-github', 'channel-platform-gitlab']],
  ]);
});

it('shows only matching categories and restores all groups and focus on clear', () => {
  render();
  search(' GiT ');
  expect(
    Array.from(container.querySelectorAll('h3'), (h) => h.textContent),
  ).toEqual(['代码仓库']);
  const input = search('no match');
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    '没有匹配的平台',
  );
  expect(container.querySelector('h3')).toBeNull();
  act(() =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="清除搜索"]')!
      .click(),
  );
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('');
  expect(categoryPlatforms()).toEqual([
    ['通信与邮件', ['channel-platform-dingtalk', 'channel-platform-email']],
    ['代码仓库', ['channel-platform-github', 'channel-platform-gitlab']],
    ['Webhook 集成', ['channel-platform-generic-webhook']],
  ]);
  search('webhook');
  expect(categoryPlatforms()).toEqual([
    ['通信与邮件', ['channel-platform-dingtalk']],
    ['Webhook 集成', ['channel-platform-generic-webhook']],
  ]);
});

it.each(['Generic Webhook', 'generic-webhook', 'Hook Label'])(
  'matches platform identity %s',
  (term) => {
    render();
    search(term);
    const buttons =
      container.querySelectorAll<HTMLButtonElement>('[data-testid]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute('data-testid')).toBe(
      'channel-platform-generic-webhook',
    );
  },
);

it.each(['钉钉', 'DINGTALK-webhook', '应用机器人', 'Outgoing Hook'])(
  'keeps the full method list for %s',
  (term) => {
    const select = render();
    search(term);
    const buttons =
      container.querySelectorAll<HTMLButtonElement>('[data-testid]');
    expect(buttons).toHaveLength(1);
    buttons[0].click();
    expect(select).toHaveBeenCalledWith(ding, buttons[0]);
  },
);

it('never adds filtered methods or enables read-only platforms', () => {
  const select = render(true, [ding.methods[0]]);
  search('dingtalk-webhook');
  expect(container.querySelector('[data-testid]')).toBeNull();
  search('钉钉');
  const button = container.querySelector<HTMLButtonElement>('[data-testid]')!;
  expect(button.disabled).toBe(true);
  button.click();
  expect(select).not.toHaveBeenCalled();
});

it('defines localized picker copy for every Web Shell language', () => {
  const keys = Object.keys(pickerMessages.en).sort() as Array<
    keyof typeof pickerMessages.en
  >;
  for (const language of WEB_SHELL_LANGUAGES) {
    const copy = pickerMessages[language];
    expect(Object.keys(copy).sort()).toEqual(keys);
    for (const key of keys) {
      const value = copy[key];
      expect(value?.trim().length).toBeGreaterThan(0);
      if (language !== 'en') {
        expect(value).not.toBe(pickerMessages.en[key]);
      }
      if (language === 'zh-TW') {
        expect(value).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
      }
    }
  }
});

it.each([
  ['dingtalk', 'Stream mode'],
  ['feishu', 'Long Connection message event subscription'],
  ['wecom', 'API-mode'],
  ['feishu-webhook', 'if signing is enabled'],
  ['dingtalk-webhook', 'signing secret'],
  ['wecom-webhook', 'internal group'],
])('explains %s even on older catalogs', (type, expected) => {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelMethodDetails descriptor={descriptor(type)} />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain(expected);
  if (type === 'wecom-webhook')
    expect(container.textContent).not.toContain('signing');
});

it('prefers explicit outboundOnly over type fallback', () => {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelMethodDetails
          descriptor={{ ...descriptor('dingtalk'), outboundOnly: true }}
        />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain('Webhook (send only)');
  expect(container.textContent).not.toContain('Stream mode');
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelMethodDetails
          descriptor={{
            ...descriptor('dingtalk-webhook'),
            displayName: 'Explicit inbound',
            outboundOnly: false,
          }}
        />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toBe('Explicit inbound');
});

it('renders only the display name for unmapped callback platforms', () => {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelMethodDetails
          descriptor={{
            ...descriptor('wecom-callback'),
            displayName: 'WeCom Callback',
          }}
        />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toBe('WeCom Callback');
  expect(container.textContent).not.toContain('API-mode');
});
