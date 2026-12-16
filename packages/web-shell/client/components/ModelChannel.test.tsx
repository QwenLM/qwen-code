// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider, loadLanguage } from '../i18n';
import {
  recordChannelSample,
  withChannelAliasSearch,
} from '../utils/model-channel';
import { ChannelAlias, ModelChannel } from './ModelChannel';
import { filterToolbarDropdownItems } from './toolbarDropdown';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
function typeValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
it('changes only the local alias for the edited channel without selecting a model', async () => {
  await loadLanguage('zh-CN');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const select = vi.fn();
  const keys = ['a', 'b'].map((c) => c.repeat(64));
  function render() {
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          {keys.map((key) => (
            <ChannelAlias key={key} channelKey={key}>
              <button type="button" onClick={select}>
                <ModelChannel channelKey={key} label="Demo" />
              </button>
            </ChannelAlias>
          ))}
        </I18nProvider>,
      ),
    );
  }
  function edit(value: string) {
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const input = host.querySelector('input')!;
    act(() => typeValue(input, value));
    act(
      () =>
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        ) && undefined,
    );
  }
  try {
    render();
    expect(host.textContent).toContain('样本不足');
    edit('Blue');
    act(() => root.render(null));
    render();
    expect(host.children[0]?.textContent).toContain('Blue');
    expect(host.children[1]?.textContent).not.toContain('Blue');
    edit('');
    expect(host.textContent).not.toContain('Blue');
    expect(select).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('renders measured health and saves an alias on blur while Escape cancels', async () => {
  await loadLanguage('en');
  const key = 'c'.repeat(64);
  for (let i = 0; i < 3; i++) {
    recordChannelSample({
      channelKey: key,
      executionId: String(i).padStart(36, '0'),
      at: Date.now(),
      success: true,
      ttftMs: 200,
    });
  }
  localStorage.clear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = () =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelAlias channelKey={key}>
            <ModelChannel channelKey={key} label="Demo" />
          </ChannelAlias>
        </I18nProvider>,
      ),
    );
  try {
    render();
    expect(host.textContent).toContain('Success 100% (3)');
    expect(host.textContent).toContain('Avg TTFT 200 ms');
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const input = host.querySelector('input')!;
    act(() => typeValue(input, 'Saved on close'));
    act(() => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe(
      'Saved on close',
    );
    expect(host.textContent).toContain('Saved on close');
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const cancelled = host.querySelector('input')!;
    act(() => typeValue(cancelled, 'Discarded'));
    act(() => {
      cancelled.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe(
      'Saved on close',
    );
    expect(host.textContent).not.toContain('Discarded');
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it('commits a typed alias when the picker unmounts without a blur event', () => {
  const key = 'e'.repeat(64);
  localStorage.clear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelAlias channelKey={key}>
            <ModelChannel channelKey={key} label="Demo" />
          </ChannelAlias>
        </I18nProvider>,
      ),
    );
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    act(() => typeValue(host.querySelector('input')!, 'Close draft'));
    act(() => root.unmount());
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe(
      'Close draft',
    );
  } finally {
    host.remove();
    localStorage.clear();
  }
});

it('ignores WebKit IME keyCode 229 confirmation keys while editing', () => {
  const key = 'b'.repeat(64);
  localStorage.clear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const keydown = (k: string, keyCode: number) => {
    const event = new KeyboardEvent('keydown', { key: k, bubbles: true });
    Object.defineProperty(event, 'keyCode', { value: keyCode });
    return event;
  };
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelAlias channelKey={key}>
            <ModelChannel channelKey={key} label="Demo" />
          </ChannelAlias>
        </I18nProvider>,
      ),
    );
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const input = host.querySelector('input')!;
    act(() => typeValue(input, 'ni'));
    act(() => {
      input.dispatchEvent(keydown('Enter', 229));
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    expect(host.querySelector('input')).toBe(input);
    act(() => {
      input.dispatchEvent(keydown('Escape', 229));
    });
    expect(host.querySelector('input')).toBe(input);
    act(() => {
      input.dispatchEvent(keydown('Enter', 13));
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('ni');
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it('does not steal focus when an alias blur saves into another field', async () => {
  await loadLanguage('en');
  const key = '1'.repeat(64);
  localStorage.clear();
  const search = document.createElement('input');
  const host = document.createElement('div');
  document.body.append(search, host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelAlias channelKey={key}>
            <ModelChannel channelKey={key} label="Demo" />
          </ChannelAlias>
        </I18nProvider>,
      ),
    );
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const input = host.querySelector<HTMLInputElement>('[data-channel-input]')!;
    act(() => input.focus());
    act(() => typeValue(input, 'Blue'));
    act(() => search.focus());
    expect(host.querySelector('[data-channel-input]')).toBeNull();
    expect(document.activeElement).toBe(search);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Blue');
  } finally {
    act(() => root.unmount());
    host.remove();
    search.remove();
    localStorage.clear();
  }
});

it('keeps the draft open when storage rejects an alias write', async () => {
  await loadLanguage('en');
  const key = 'f'.repeat(64);
  localStorage.clear();
  const setItem = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(() => {
      throw new Error('quota');
    });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelAlias channelKey={key}>
            <ModelChannel channelKey={key} label="Demo" />
          </ChannelAlias>
        </I18nProvider>,
      ),
    );
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const input = host.querySelector('input')!;
    act(() => typeValue(input, 'Blue'));
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(host.querySelector('input')).toBe(input);
    expect(input.value).toBe('Blue');
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
  } finally {
    setItem.mockRestore();
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it('matches a local alias in the model search', () => {
  const key = 'd'.repeat(64);
  localStorage.setItem(`qwen.modelAlias.v1.${key}`, 'Blue');
  const items = [
    {
      id: 'same',
      label: 'Demo',
      searchText: withChannelAliasSearch('Demo\nsame', key),
    },
    {
      id: 'other',
      label: 'Demo',
      searchText: withChannelAliasSearch('Demo\nother', 'e'.repeat(64)),
    },
  ];
  try {
    expect(filterToolbarDropdownItems(items, 'blue')).toEqual([items[0]]);
  } finally {
    localStorage.clear();
  }
});
