// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { cleanupReact, mountReact } from '../../test/reactHarness';
import { replyQuote } from '../../test/replyQuoteHelper';
import { ComposerReplyQuotes } from './ComposerReplyQuotes';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  cleanupReact();
  vi.restoreAllMocks();
});

describe('ComposerReplyQuotes', () => {
  it('disables quote removal while the composer is locked', () => {
    const onRemove = vi.fn();
    const container = mountReact(
      <I18nProvider language="en">
        <ComposerReplyQuotes
          quotes={[replyQuote('assistant-chip-lock', 'Locked quote')]}
          disabled
          onRemove={onRemove}
        />
      </I18nProvider>,
    );
    const remove = container.querySelectorAll<HTMLButtonElement>('button')[1]!;
    expect(remove.disabled).toBe(true);
    act(() => remove.click());
    expect(onRemove).not.toHaveBeenCalled();
  });
});
