// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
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
function hostWith(ui: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (next: ReactNode = ui) => act(() => root.render(next));
  render();
  return { host, render, root };
}
async function mountChannel(
  key: string,
  options: {
    language?: string;
    secondKey?: string;
    fakeTimers?: boolean;
    wrapper?: HTMLDivElement;
  } = {},
) {
  const { language = 'en', secondKey, fakeTimers = false, wrapper } = options;
  await loadLanguage(language);
  localStorage.clear();
  if (fakeTimers) vi.useFakeTimers();
  const host = document.createElement('div');
  if (wrapper) document.body.append(wrapper);
  (wrapper ?? document.body).append(host);
  const root = createRoot(host);
  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    act(() => root.unmount());
  };
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <ChannelAlias channelKey={key}>
          <ModelChannel channelKey={key} label="Demo" />
        </ChannelAlias>
        {secondKey && (
          <ChannelAlias channelKey={secondKey}>
            <ModelChannel channelKey={secondKey} label="Demo" />
          </ChannelAlias>
        )}
      </I18nProvider>,
    ),
  );
  const open = () => {
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const inputs = host.querySelectorAll<HTMLInputElement>(
      '[data-channel-input]',
    );
    return inputs[inputs.length - 1]!;
  };
  const cleanup = () => {
    if (fakeTimers) vi.useRealTimers();
    unmount();
    host.remove();
    wrapper?.remove();
    localStorage.clear();
  };
  return { host, open, unmount, cleanup };
}
function blurTo(
  target: HTMLElement,
  field: HTMLElement,
  relatedTarget: EventTarget | null = document.body,
) {
  target.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  field.dispatchEvent(
    new FocusEvent('focusout', { bubbles: true, relatedTarget }),
  );
}
it('changes only the local alias for the edited channel without selecting a model', async () => {
  await loadLanguage('zh-CN');
  const select = vi.fn();
  const keys = ['a', 'b'].map((c) => c.repeat(64));
  const ui = (
    <I18nProvider language="zh-CN">
      {keys.map((key) => (
        <ChannelAlias key={key} channelKey={key}>
          <button type="button" onClick={select}>
            <ModelChannel channelKey={key} label="Demo" />
          </button>
        </ChannelAlias>
      ))}
    </I18nProvider>
  );
  const { host, render, root } = hostWith(ui);
  function edit(value: string) {
    act(() =>
      host.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const input = host.querySelector('input')!;
    act(() => typeValue(input, value));
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
  }
  try {
    expect(host.textContent).toContain('样本不足');
    edit('Blue');
    render(null);
    render(ui);
    expect(host.children[0]?.textContent).toContain('Blue');
    expect(host.children[1]?.textContent).not.toContain('Blue');
    edit('');
    expect(host.textContent).not.toContain('Blue');
    expect(select).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  }
});
it('renders measured health and saves an alias on blur while Escape cancels', async () => {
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
  const { host, open, cleanup } = await mountChannel(key);
  try {
    expect(host.textContent).toContain('Success 100% (3)');
    expect(host.textContent).toContain('Avg TTFT 200 ms');
    const field = open();
    act(() => typeValue(field, 'Saved on close'));
    act(() => {
      field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe(
      'Saved on close',
    );
    expect(host.textContent).toContain('Saved on close');
    const cancelled = open();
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
    cleanup();
  }
});
it('commits a typed alias when the picker unmounts without a blur event', async () => {
  const key = 'e'.repeat(64);
  const { open, unmount, cleanup } = await mountChannel(key);
  try {
    const field = open();
    act(() => typeValue(field, 'Close draft'));
    unmount();
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe(
      'Close draft',
    );
  } finally {
    cleanup();
  }
});
it('ignores WebKit IME keyCode 229 confirmation keys while editing', async () => {
  const key = 'b'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key);
  const keydown = (k: string, keyCode: number) => {
    const event = new KeyboardEvent('keydown', { key: k, bubbles: true });
    Object.defineProperty(event, 'keyCode', { value: keyCode });
    return event;
  };
  try {
    const field = open();
    act(() => typeValue(field, 'ni'));
    act(() => {
      field.dispatchEvent(keydown('Enter', 229));
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    expect(host.querySelector('input')).toBe(field);
    act(() => {
      field.dispatchEvent(keydown('Escape', 229));
    });
    expect(host.querySelector('input')).toBe(field);
    act(() => {
      field.dispatchEvent(keydown('Enter', 13));
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('ni');
  } finally {
    cleanup();
  }
});
it('does not steal focus when an alias blur saves into another field', async () => {
  const key = '1'.repeat(64);
  const search = document.createElement('input');
  document.body.append(search);
  const { host, open, cleanup } = await mountChannel(key);
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Blue'));
    act(() => search.focus());
    expect(host.querySelector('[data-channel-input]')).toBeNull();
    expect(document.activeElement).toBe(search);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Blue');
  } finally {
    search.remove();
    cleanup();
  }
});
it('returns focus to the edit button after Enter saves an alias', async () => {
  const key = '2'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key);
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Blue'));
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Blue');
    expect(document.activeElement).toBe(
      host.querySelector('[data-channel-alias]'),
    );
  } finally {
    cleanup();
  }
});
it('saves and returns focus when the input blurs to the save button', async () => {
  const key = '3'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key);
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Saved'));
    const saveButton = host.querySelector<HTMLButtonElement>(
      '[data-channel-alias-save]',
    )!;
    const focusSpy = vi.spyOn(HTMLButtonElement.prototype, 'focus');
    act(() => {
      const event = new FocusEvent('focusout', { bubbles: true });
      Object.defineProperty(event, 'relatedTarget', {
        value: saveButton,
      });
      field.dispatchEvent(event);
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
    cleanup();
  }
});
it('defers a pointer blur save until the click completes', async () => {
  const key = '4'.repeat(64);
  const wrapper = document.createElement('div');
  wrapper.addEventListener('click', (event) => event.stopPropagation());
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
    wrapper,
  });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Blue'));
    act(() => blurTo(host, field));
    expect(host.querySelector('[data-channel-input]')).toBe(field);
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
    cleanup();
  }
});
it('defers a touch blur save when pointerup precedes blur', async () => {
  const key = '5'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
  });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Touch'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      field.dispatchEvent(
        new FocusEvent('focusout', {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
    });
    expect(host.querySelector('[data-channel-input]')).toBe(field);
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
    cleanup();
  }
});
it('flushes a deferred blur save on the pointerup fallback without a click', async () => {
  const key = '6'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
  });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Fallback'));
    act(() => {
      blurTo(host, field);
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(field);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Fallback');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    cleanup();
  }
});
it('flushes a deferred blur save when pointerup is lost', async () => {
  const key = '7'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
  });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Lost'));
    act(() => blurTo(host, field));
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(field);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Lost');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    cleanup();
  }
});
it('flushes a deferred blur save on pointercancel', async () => {
  const key = '8'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
  });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Cancelled'));
    act(() => {
      blurTo(host, field);
      host.dispatchEvent(new Event('pointercancel', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Cancelled');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    cleanup();
  }
});
it('keeps editing when the input regains focus before the deferred flush', async () => {
  const key = '9'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
  });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Again'));
    act(() => {
      blurTo(host, field);
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      field.focus();
      field.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      host.dispatchEvent(new Event('click', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(field);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
  } finally {
    cleanup();
  }
});
it('keeps the pointerup fallback deadline when blur follows pointerup', async () => {
  const key = 'b'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
  });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'AfterUp'));
    act(() => {
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      field.dispatchEvent(
        new FocusEvent('focusout', {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
    });
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(field);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('AfterUp');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    cleanup();
  }
});
it('restarts the safety deadline when a pending save sees another pointerdown', async () => {
  const key = 'c'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
  });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Again'));
    act(() => blurTo(host, field));
    act(() => {
      vi.advanceTimersByTime(1000);
      host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      vi.advanceTimersByTime(2999);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(field);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBe('Again');
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    cleanup();
  }
});
it('does not treat another row save button as this row save button', async () => {
  const firstKey = 'd'.repeat(64);
  const secondKey = 'e'.repeat(64);
  const { host, open, cleanup } = await mountChannel(firstKey, {
    secondKey,
    fakeTimers: true,
  });
  const originalSetItem = Storage.prototype.setItem;
  const setItem = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === `qwen.modelAlias.v1.${firstKey}`) {
        throw new Error('quota');
      }
      originalSetItem.call(this, key, value);
    });
  try {
    const first = open();
    act(() => typeValue(first, 'FirstBlue'));
    const second = open();
    const inputs = host.querySelectorAll<HTMLInputElement>(
      '[data-channel-input]',
    );
    expect(inputs).toHaveLength(2);
    const firstSave = host.querySelectorAll<HTMLButtonElement>(
      '[data-channel-alias-save]',
    )[0]!;
    act(() => second.focus());
    act(() => typeValue(second, 'SecondBlue'));
    act(() => blurTo(host, second, firstSave));
    expect(host.querySelectorAll('[data-channel-input]')).toHaveLength(2);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${secondKey}`)).toBeNull();
  } finally {
    setItem.mockRestore();
    cleanup();
  }
});
it('keeps the draft open when a deferred storage write fails', async () => {
  const key = 'a'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key, {
    fakeTimers: true,
  });
  const setItem = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(() => {
      throw new Error('quota');
    });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Quota'));
    act(() => {
      blurTo(host, field);
      host.dispatchEvent(new Event('pointerup', { bubbles: true }));
      host.dispatchEvent(new Event('click', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(host.querySelector('[data-channel-input]')).toBe(field);
    expect(field.value).toBe('Quota');
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
  } finally {
    setItem.mockRestore();
    cleanup();
  }
});
it('tracks the focused alias input across closed shadow retargeting', async () => {
  const { open, cleanup } = await mountChannel('1'.repeat(64));
  try {
    const field = open();
    act(() => field.focus());
    expect(isChannelAliasInput(new Event('keydown'))).toBe(true);
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(isChannelAliasInput(new Event('keydown'))).toBe(false);
  } finally {
    cleanup();
  }
});
it('cancels editing with Escape while saving has failed on the save button', async () => {
  const key = '2'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key);
  const setItem = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(() => {
      throw new Error('quota');
    });
  try {
    const field = open();
    act(() => field.focus());
    act(() => typeValue(field, 'Keep'));
    const saveButton = host.querySelector<HTMLButtonElement>(
      '[data-channel-alias-save]',
    )!;
    act(() => saveButton.focus());
    expect(host.querySelector('[data-channel-input]')).toBe(field);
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
    cleanup();
  }
});
it('lets Tab leave the alias input while handling Enter and Escape locally', async () => {
  const key = '0'.repeat(64);
  const wrapper = document.createElement('div');
  const bubbled: string[] = [];
  wrapper.addEventListener('keydown', (event) => {
    if (event instanceof KeyboardEvent) bubbled.push(event.key);
  });
  const { host, open, cleanup } = await mountChannel(key, { wrapper });
  try {
    const field = open();
    act(() => field.focus());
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
      field.dispatchEvent(legacy);
      field.dispatchEvent(composing);
    });
    expect(bubbled).toEqual([]);
    expect(host.querySelector('[data-channel-input]')).toBe(field);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }),
      );
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(bubbled).toEqual(['Tab']);
    expect(host.querySelector('[data-channel-input]')).toBeNull();
  } finally {
    cleanup();
  }
});
it('keeps the draft open when storage rejects an alias write', async () => {
  const key = 'f'.repeat(64);
  const { host, open, cleanup } = await mountChannel(key);
  const setItem = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(() => {
      throw new Error('quota');
    });
  try {
    const field = open();
    act(() => typeValue(field, 'Blue'));
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(host.querySelector('input')).toBe(field);
    expect(field.value).toBe('Blue');
    expect(localStorage.getItem(`qwen.modelAlias.v1.${key}`)).toBeNull();
  } finally {
    setItem.mockRestore();
    cleanup();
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
