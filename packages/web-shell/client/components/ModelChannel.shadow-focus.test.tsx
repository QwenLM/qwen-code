// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
const ESCAPE = { key: 'Escape', bubbles: true, cancelable: true };
const escapeEvent = (composed = false) =>
  new KeyboardEvent('keydown', { ...ESCAPE, composed });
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
  const query = (selector: string) => shadow.querySelector(selector)!;
  let matched: boolean | undefined;
  const onKeyDown = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key === 'Escape')
      matched = isChannelAliasInput(event);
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
    act(() => (query('[data-channel-alias]') as HTMLButtonElement).click());
    const input = query('[data-channel-input]') as HTMLInputElement;
    act(() => typeValue(input, 'Draft'));
    act(() => input.focus());
    const save = query('[data-channel-alias-save]') as HTMLButtonElement;
    act(() => save.focus());
    act(() => save.blur());
    matched = undefined;
    act(() => void document.body.dispatchEvent(escapeEvent()));
    expect(matched).toBe(false);
    act(() => save.focus());
    matched = undefined;
    act(() => void save.dispatchEvent(escapeEvent(true)));
    expect(matched).toBe(true);
    expect(query('[data-channel-input]')).toBeNull();
    const edit = query('[data-channel-alias]');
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
