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
import { isChannelAliasInput } from './model-picker-alias';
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

it('returns focus to the edit button after Enter saves an alias', async () => {
  await loadLanguage('en');
  const key = '2'.repeat(64);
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
    const input = host.querySelector<HTMLInputElement>('[data-channel-input]')!;
    act(() => input.focus());
    act(() => typeValue(input, 'Blue'));
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Blue');
    expect(document.activeElement).toBe(
      host.querySelector('[data-channel-alias]'),
    );
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it('saves and returns focus when the input blurs to the save button', async () => {
  await loadLanguage('en');
  const key = '3'.repeat(64);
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
    const input = host.querySelector<HTMLInputElement>('[data-channel-input]')!;
    act(() => input.focus());
    act(() => typeValue(input, 'Saved'));
    const saveButton = host.querySelector<HTMLButtonElement>(
      '[data-channel-alias-save]',
    )!;
    const focusSpy = vi.spyOn(HTMLButtonElement.prototype, 'focus');
    act(() => {
      const event = new FocusEvent('focusout', { bubbles: true });
      Object.defineProperty(event, 'relatedTarget', {
        value: saveButton,
      });
      input.dispatchEvent(event);
    });
    const restoredFocus = focusSpy.mock.calls.length > 0;
    focusSpy.mockRestore();
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Saved');
    expect(restoredFocus).toBe(true);
    expect(host.querySelector('[data-channel-alias]')).not.toBe(saveButton);
    expect(document.activeElement).toBe(
      host.querySelector('[data-channel-alias]'),
    );
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it('defers a pointer blur save until the click completes', async () => {
  await loadLanguage('en');
  const key = '4'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const wrapper = document.createElement('div');
  wrapper.addEventListener('click', (event) => event.stopPropagation());
  const host = document.createElement('div');
  wrapper.append(host);
  document.body.append(other, wrapper);
  const root = createRoot(host);
  vi.useFakeTimers();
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
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', {
          bubbles: true,
          relatedTarget: other,
        }),
      );
    });
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      host.dispatchEvent(new Event('click', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Blue');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    wrapper.remove();
    other.remove();
    localStorage.clear();
  }
});

it('defers a touch blur save when pointerup precedes blur', async () => {
  await loadLanguage('en');
  const key = '5'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(other, host);
  const root = createRoot(host);
  vi.useFakeTimers();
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
    act(() => typeValue(input, 'Touch'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', {
          bubbles: true,
          relatedTarget: other,
        }),
      );
    });
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      host.dispatchEvent(new Event('click', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Touch');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    other.remove();
    localStorage.clear();
  }
});

it('flushes a deferred blur save on the pointerup fallback without a click', async () => {
  await loadLanguage('en');
  const key = '6'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(other, host);
  const root = createRoot(host);
  vi.useFakeTimers();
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
    act(() => typeValue(input, 'Fallback'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: other }),
      );
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Fallback');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    other.remove();
    localStorage.clear();
  }
});

it('flushes a deferred blur save when pointerup is lost', async () => {
  await loadLanguage('en');
  const key = '7'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(other, host);
  const root = createRoot(host);
  vi.useFakeTimers();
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
    act(() => typeValue(input, 'Lost'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: other }),
      );
    });
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Lost');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    other.remove();
    localStorage.clear();
  }
});

it('flushes a deferred blur save on pointercancel', async () => {
  await loadLanguage('en');
  const key = '8'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(other, host);
  const root = createRoot(host);
  vi.useFakeTimers();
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
    act(() => typeValue(input, 'Cancelled'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: other }),
      );
      host.dispatchEvent(new Event('pointercancel', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Cancelled');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    other.remove();
    localStorage.clear();
  }
});

it('keeps editing when the input regains focus before the deferred flush', async () => {
  await loadLanguage('en');
  const key = '9'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(other, host);
  const root = createRoot(host);
  vi.useFakeTimers();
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
    act(() => typeValue(input, 'Again'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: other }),
      );
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      input.focus();
      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      host.dispatchEvent(new Event('click', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    other.remove();
    localStorage.clear();
  }
});

it('keeps the pointerup fallback deadline when blur follows pointerup', async () => {
  await loadLanguage('en');
  const key = 'b'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(other, host);
  const root = createRoot(host);
  vi.useFakeTimers();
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
    act(() => typeValue(input, 'AfterUp'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: other }),
      );
    });
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('AfterUp');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    other.remove();
    localStorage.clear();
  }
});

it('restarts the safety deadline when a pending save sees another pointerdown', async () => {
  await loadLanguage('en');
  const key = 'c'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(other, host);
  const root = createRoot(host);
  vi.useFakeTimers();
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
    act(() => typeValue(input, 'Again'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: other }),
      );
    });
    act(() => {
      vi.advanceTimersByTime(1000);
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      vi.advanceTimersByTime(2999);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Again');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    other.remove();
    localStorage.clear();
  }
});

it('does not treat another row save button as this row save button', async () => {
  await loadLanguage('en');
  const firstKey = 'd'.repeat(64);
  const secondKey = 'e'.repeat(64);
  localStorage.clear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const originalSetItem = Storage.prototype.setItem;
  const setItem = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === `qwen.modelAlias.v1.${firstKey}`) {
        throw new Error('quota');
      }
      originalSetItem.call(this, key, value);
    });
  vi.useFakeTimers();
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelAlias channelKey={firstKey}>
            <ModelChannel channelKey={firstKey} label="First" />
          </ChannelAlias>
          <ChannelAlias channelKey={secondKey}>
            <ModelChannel channelKey={secondKey} label="Second" />
          </ChannelAlias>
        </I18nProvider>,
      ),
    );
    act(() =>
      host
        .querySelectorAll<HTMLButtonElement>('[data-channel-alias]')[0]!
        .click(),
    );
    act(() =>
      typeValue(
        host.querySelector<HTMLInputElement>('[data-channel-input]')!,
        'FirstBlue',
      ),
    );
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const inputs = host.querySelectorAll<HTMLInputElement>(
      '[data-channel-input]',
    );
    expect(inputs).toHaveLength(2);
    const firstSave = host.querySelectorAll<HTMLButtonElement>(
      '[data-channel-alias-save]',
    )[0]!;
    act(() => inputs[1]!.focus());
    act(() => typeValue(inputs[1]!, 'SecondBlue'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      inputs[1]!.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: firstSave }),
      );
    });
    expect(host.querySelectorAll('[data-channel-input]')).toHaveLength(2);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${secondKey}`)).toBeNull();
  } finally {
    vi.useRealTimers();
    setItem.mockRestore();
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it('keeps the draft open when a deferred storage write fails', async () => {
  await loadLanguage('en');
  const key = 'a'.repeat(64);
  localStorage.clear();
  const other = document.createElement('button');
  const host = document.createElement('div');
  document.body.append(other, host);
  const root = createRoot(host);
  const setItem = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(() => {
      throw new Error('quota');
    });
  vi.useFakeTimers();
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
    act(() => typeValue(input, 'Quota'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      input.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: other }),
      );
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      host.dispatchEvent(new Event('click', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(input.value).toBe('Quota');
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
  } finally {
    vi.useRealTimers();
    setItem.mockRestore();
    act(() => root.unmount());
    host.remove();
    other.remove();
    localStorage.clear();
  }
});

it('tracks the focused alias input across closed shadow retargeting', async () => {
  await loadLanguage('en');
  localStorage.clear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelAlias channelKey={'1'.repeat(64)}>
            <ModelChannel channelKey={'1'.repeat(64)} label="Demo" />
          </ChannelAlias>
        </I18nProvider>,
      ),
    );
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const input = host.querySelector<HTMLInputElement>('[data-channel-input]')!;
    act(() => input.focus());
    expect(isChannelAliasInput(new Event('keydown'))).toBe(true);
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(isChannelAliasInput(new Event('keydown'))).toBe(false);
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it('cancels editing with Escape while saving has failed on the save button', async () => {
  await loadLanguage('en');
  const key = '2'.repeat(64);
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
    const input = host.querySelector<HTMLInputElement>('[data-channel-input]')!;
    act(() => input.focus());
    act(() => typeValue(input, 'Keep'));
    const saveButton = host.querySelector<HTMLButtonElement>(
      '[data-channel-alias-save]',
    )!;
    act(() => saveButton.focus());
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    act(() => {
      saveButton.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(host.querySelector('[data-channel-input]')).toBeNull();
    expect(document.activeElement).toBe(
      host.querySelector('[data-channel-alias]'),
    );
  } finally {
    setItem.mockRestore();
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it('lets Tab leave the alias input while handling Enter and Escape locally', async () => {
  await loadLanguage('en');
  const key = '0'.repeat(64);
  localStorage.clear();
  const wrapper = document.createElement('div');
  const host = document.createElement('div');
  wrapper.append(host);
  document.body.append(wrapper);
  const bubbled: string[] = [];
  wrapper.addEventListener('keydown', (event) => {
    if (event instanceof KeyboardEvent) bubbled.push(event.key);
  });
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
    act(() => {
      const legacy = new KeyboardEvent('keydown', {
        key: 'Tab',
        bubbles: true,
      });
      Object.defineProperty(legacy, 'keyCode', { value: 229 });
      const composing = new KeyboardEvent('keydown', {
        key: 'Tab',
        bubbles: true,
      });
      Object.defineProperty(composing, 'isComposing', { value: true });
      input.dispatchEvent(legacy);
      input.dispatchEvent(composing);
    });
    expect(bubbled).toEqual([]);
    expect(host.querySelector('[data-channel-input]')).toBe(input);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(bubbled).toEqual(['Tab']);
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    act(() => root.unmount());
    wrapper.remove();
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
