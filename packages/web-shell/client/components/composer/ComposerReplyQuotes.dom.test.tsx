// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createReplyQuote } from '../../utils/reply-quote';
import { ComposerReplyQuotes } from './ComposerReplyQuotes';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

function render(disabled: boolean) {
  const quote = createReplyQuote({
    messageId: 'assistant-chip-lock',
    text: 'Locked quote',
  })!;
  const onRemove = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      createElement(
        I18nProvider,
        { language: 'en' },
        createElement(ComposerReplyQuotes, {
          quotes: [quote],
          disabled,
          onRemove,
        }),
      ),
    );
  });
  return { onRemove };
}

describe('ComposerReplyQuotes', () => {
  it('disables quote removal while the composer is locked', () => {
    const { onRemove } = render(true);
    const remove = container!.querySelectorAll('button')[1]!;
    expect((remove as HTMLButtonElement).disabled).toBe(true);
    act(() => (remove as HTMLButtonElement).click());
    expect(onRemove).not.toHaveBeenCalled();
  });
});
