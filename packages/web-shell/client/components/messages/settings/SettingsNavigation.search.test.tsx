// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { SettingsSearch } from './SettingsNavigation';

let root: Root;
const container = document.createElement('div');

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderSearch(
  searchQuery: string,
  onSearchQueryChange: (value: string) => void,
) {
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <SettingsSearch
          searchQuery={searchQuery}
          onSearchQueryChange={onSearchQueryChange}
        />
      </I18nProvider>,
    ),
  );
  return container.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
}

describe('SettingsSearch', () => {
  it('ignores Escape while an IME composition is in progress', () => {
    const onChange = vi.fn();
    const input = renderSearch('abc', onChange);
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    act(() => {
      input.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('returns focus to the search input when the clear button is used', () => {
    const onChange = vi.fn();
    const input = renderSearch('abc', onChange);
    const button =
      container.querySelector<HTMLButtonElement>('button[aria-label]')!;
    button.focus();
    act(() => {
      button.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true }),
      );
      button.click();
    });
    expect(onChange).toHaveBeenCalledWith('');
    expect(document.activeElement).toBe(input);
  });
});
