// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider, loadLanguage } from '../i18n';
import { ChannelAlias, ModelChannel } from './ModelChannel';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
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
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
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
