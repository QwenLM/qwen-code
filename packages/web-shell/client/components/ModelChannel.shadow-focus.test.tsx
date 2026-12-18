// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider, loadLanguage } from '../i18n';
import { ChannelAlias, ModelChannel } from './ModelChannel';
import { isChannelAliasInput } from './model-picker-alias';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function typeValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

it('tracks a focused save button through a closed shadow root until Escape cancels', async () => {
  await loadLanguage('en');
  localStorage.clear();
  const channelKey = 'a'.repeat(64);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota');
  });
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  document.body.append(host);
  const root = createRoot(shadow);
  let matched: boolean | undefined;
  const onKeyDown = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key === 'Escape') {
      matched = isChannelAliasInput(event);
    }
  };
  document.addEventListener('keydown', onKeyDown, true);
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelAlias channelKey={channelKey}>
            <ModelChannel channelKey={channelKey} label="Demo" />
          </ChannelAlias>
        </I18nProvider>,
      ),
    );
    act(() =>
      shadow.querySelector<HTMLButtonElement>('[data-channel-alias]')!.click(),
    );
    const input = shadow.querySelector<HTMLInputElement>(
      '[data-channel-input]',
    )!;
    act(() => typeValue(input, 'Draft'));
    act(() => input.focus());
    const save = shadow.querySelector<HTMLButtonElement>(
      '[data-channel-alias-save]',
    )!;
    act(() => save.focus());
    expect(shadow.querySelector('[data-channel-input]')).not.toBeNull();

    act(() => save.blur());
    matched = undefined;
    act(() =>
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(matched).toBe(false);

    act(() => save.focus());
    matched = undefined;
    act(() => {
      save.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
    });
    expect(matched).toBe(true);
    expect(shadow.querySelector('[data-channel-input]')).toBeNull();
    const edit = shadow.querySelector<HTMLButtonElement>(
      '[data-channel-alias]',
    );
    expect(edit).not.toBeNull();
    expect(shadow.activeElement).toBe(edit);
    expect(localStorage.getItem(`qwen.modelAlias.v1.${channelKey}`)).toBeNull();
  } finally {
    document.removeEventListener('keydown', onKeyDown, true);
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    localStorage.clear();
  }
});
