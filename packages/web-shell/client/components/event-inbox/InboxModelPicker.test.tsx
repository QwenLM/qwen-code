// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRef } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, WEB_SHELL_LANGUAGES } from '../../i18n';
import { InboxModelPicker } from './InboxModelPicker';
import { inboxModelPickerMessages } from './inbox-model-picker-messages';

afterEach(cleanup);
const models = [
  { id: 'alpha', label: 'Shared', provider: 'North' },
  { id: 'inbox-http:b', label: 'Shared' },
  { id: 'vendor/model', label: 'Beta (Other)' },
  { id: 'hidden', label: 'Secret', provider: 'Excluded' },
];
const props = {
  label: 'Decision',
  value: 'alpha',
  ids: ['alpha', 'inbox-http:b', 'vendor/model', 'bare'],
  models,
  emptyLabel: 'Choose',
  onChange: vi.fn(),
};
const trigger = () => screen.getByRole('button', { name: props.label });
function open() {
  fireEvent.click(trigger());
  return screen.getByRole('combobox');
}
function pressKey(
  target: HTMLElement | Document,
  key: string,
  init: {
    isComposing?: boolean;
    keyCode?: number;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
  } = {},
) {
  let defaultPrevented = false;
  act(() => {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      isComposing: init.isComposing ?? false,
      shiftKey: init.shiftKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      altKey: init.altKey ?? false,
    });
    if (init.keyCode !== undefined) {
      Object.defineProperty(event, 'keyCode', { get: () => init.keyCode });
    }
    target.dispatchEvent(event);
    defaultPrevented = event.defaultPrevented;
  });
  return defaultPrevented;
}

describe('InboxModelPicker', () => {
  it('describes the current selection and distinguishes IDs only when needed', () => {
    const picker = (value: string) => (
      <I18nProvider language="en">
        <InboxModelPicker
          {...props}
          value={value}
          models={[...models, { id: 'bare', label: 'bare' }]}
        />
      </I18nProvider>
    );
    const { rerender } = render(picker('alpha'));
    expect(
      screen.getByRole('button', {
        name: 'Decision',
        description: 'Shared alpha',
      }),
    ).toBe(trigger());
    open();
    const selected = screen.getByRole('option', {
      name: 'Shared alpha',
      selected: true,
    });
    for (const item of [trigger(), selected]) {
      expect(
        Array.from(item.querySelectorAll('bdi'), (node) => node.textContent),
      ).toEqual(['Shared', 'alpha']);
    }
    expect(screen.getByRole('option', { name: 'bare' }).textContent).toBe(
      'bare',
    );
    fireEvent.click(trigger());
    rerender(picker('bare'));
    expect(screen.getByRole('button', { description: 'bare' })).toBe(trigger());
    rerender(picker(''));
    expect(screen.getByRole('button', { description: 'Choose' })).toBe(
      trigger(),
    );
  });

  it('limits groups and searches to allowed IDs, with no provider inference', () => {
    const onChange = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxModelPicker {...props} onChange={onChange} />
      </I18nProvider>,
    );
    const input = open();
    expect(
      within(
        screen.getByRole('group', { name: 'Runtime models' }),
      ).getAllByRole('option'),
    ).toHaveLength(2);
    expect(
      screen.getByRole('group', { name: 'Inbox HTTP models' }).textContent,
    ).toContain('inbox-http:b');
    expect(screen.queryByText('Excluded')).toBeNull();
    const search = (value: string) =>
      fireEvent.change(input, { target: { value } });
    search(' SHARED ');
    expect(screen.getAllByRole('option')).toHaveLength(3);
    search('north');
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(
      screen.getByRole('option', { selected: true }).textContent,
    ).toContain('alpha');
    search('secret');
    expect(screen.getByRole('status').textContent).toBe('No matching models');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    search('HTTP:B');
    fireEvent.click(screen.getByRole('option', { name: /inbox-http:b/ }));
    expect(onChange).toHaveBeenCalledWith('inbox-http:b');
    expect(trigger().textContent).toContain('alpha');
  });

  it('exposes invalid focus, shows missing values without offering them, and allows clearing', () => {
    const ref = createRef<HTMLButtonElement>();
    const onChange = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxModelPicker
          {...props}
          ref={ref}
          aria-invalid
          aria-describedby="error"
          value="hidden"
          ids={[]}
          onChange={onChange}
        />
        <span id="error">Invalid value</span>
      </I18nProvider>,
    );
    ref.current?.focus();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute('aria-invalid')).toBe('true');
    expect(
      screen.getByRole('button', {
        description: 'hidden — Unavailable Invalid value',
      }),
    ).toBe(trigger());
    expect(trigger().textContent).not.toContain('Secret');
    expect(trigger().textContent).toContain('hidden — Unavailable');
    open();
    const only = screen.getByRole('option');
    expect(only.textContent).toBe('Choose');
    fireEvent.click(only);
    expect(onChange).toHaveBeenCalledWith('');
  });

  it('navigates from selection, skips IME confirmation and contains Escape', async () => {
    const onChange = vi.fn();
    const outer = vi.fn();
    render(
      <I18nProvider language="en">
        <div onKeyDown={outer}>
          <InboxModelPicker {...props} onChange={onChange} />
        </div>
      </I18nProvider>,
    );
    const input = open();
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(outer).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
    const next = open();
    fireEvent.keyDown(next, { key: 'ArrowDown' });
    expect(
      document.getElementById(next.getAttribute('aria-activedescendant')!)
        ?.textContent,
    ).toContain('inbox-http:b');
    fireEvent.keyDown(next, { key: 'Enter', isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(next, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('inbox-http:b');
  });

  it('drops revoked matches and does not reopen after a disabled interval', () => {
    const onChange = vi.fn();
    const picker = (ids: string[], disabled = false) => (
      <I18nProvider language="en">
        <InboxModelPicker
          {...props}
          ids={ids}
          disabled={disabled}
          onChange={onChange}
        />
      </I18nProvider>
    );
    const { rerender } = render(picker(props.ids));
    const input = open();
    fireEvent.change(input, { target: { value: 'HTTP:B' } });
    rerender(picker(['alpha']));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    rerender(picker(props.ids, true));
    rerender(picker(props.ids));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('does not open a disabled trigger', () => {
    const picker = (disabled = true) => (
      <I18nProvider language="en">
        <InboxModelPicker {...props} disabled={disabled} />
      </I18nProvider>
    );
    const { rerender } = render(picker());
    expect((trigger() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(trigger());
    expect(screen.queryByRole('listbox')).toBeNull();
    rerender(picker(false));
    expect((trigger() as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('wires combobox semantics and keeps the same-value guard', () => {
    const onChange = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxModelPicker {...props} onChange={onChange} />
      </I18nProvider>,
    );
    const input = open();
    const listbox = screen.getByRole('listbox');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);
    expect(input.getAttribute('aria-activedescendant')).toBe(
      screen.getByRole('option', { name: 'Shared alpha' }).id,
    );
    expect(
      screen
        .getByRole('option', { name: 'Shared alpha' })
        .getAttribute('data-active'),
    ).toBe('');
    fireEvent.click(screen.getByRole('option', { name: 'Shared alpha' }));
    expect(onChange).not.toHaveBeenCalled();
    const reopened = open();
    fireEvent.keyDown(reopened, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('selects a typed first match with Enter, then closes and resets query and highlight', () => {
    const onChange = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxModelPicker {...props} onChange={onChange} />
      </I18nProvider>,
    );
    const input = open();
    fireEvent.change(input, { target: { value: 'vendor' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('vendor/model');
    expect(screen.queryByRole('listbox')).toBeNull();
    const reopened = open() as HTMLInputElement;
    expect(reopened.value).toBe('');
    expect(reopened.getAttribute('aria-activedescendant')).toBe(
      screen.getByRole('option', { name: 'Shared alpha' }).id,
    );
  });

  it('wraps ArrowUp and ArrowDown and resets a keyboard highlight on typing', () => {
    render(
      <I18nProvider language="en">
        <InboxModelPicker {...props} />
      </I18nProvider>,
    );
    const input = open();
    const activeId = () => input.getAttribute('aria-activedescendant');
    pressKey(input, 'ArrowDown');
    expect(
      screen
        .getByRole('option', { name: /inbox-http:b/ })
        .getAttribute('data-active'),
    ).toBe('');
    expect(activeId()).toBe(
      screen.getByRole('option', { name: /inbox-http:b/ }).id,
    );
    pressKey(input, 'ArrowUp');
    expect(activeId()).toBe(
      screen.getByRole('option', { name: 'Shared alpha' }).id,
    );
    pressKey(input, 'ArrowUp');
    expect(activeId()).toBe(screen.getByRole('option', { name: 'Choose' }).id);
    pressKey(input, 'ArrowUp');
    expect(activeId()).toBe(screen.getByRole('option', { name: 'bare' }).id);
    pressKey(input, 'ArrowDown');
    expect(activeId()).toBe(screen.getByRole('option', { name: 'Choose' }).id);
    pressKey(input, 'ArrowDown');
    pressKey(input, 'ArrowDown');
    expect(activeId()).toBe(
      screen.getByRole('option', { name: /inbox-http:b/ }).id,
    );
    fireEvent.change(input, { target: { value: 'shared' } });
    expect(
      screen
        .getByRole('option', { name: 'Shared alpha' })
        .getAttribute('data-active'),
    ).toBe('');
  });

  it('updates the active row on pointer hover so Enter selects the hovered option', () => {
    const onChange = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxModelPicker {...props} onChange={onChange} />
      </I18nProvider>,
    );
    const input = open();
    const hovered = screen.getByRole('option', { name: /vendor\/model/ });
    fireEvent.mouseEnter(hovered);
    expect(hovered.getAttribute('data-active')).toBe('');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('vendor/model');
  });

  it('does not select a stale keyboard highlight after the option is revoked', () => {
    const onChange = vi.fn();
    const picker = (ids: string[]) => (
      <I18nProvider language="en">
        <InboxModelPicker {...props} ids={ids} onChange={onChange} />
      </I18nProvider>
    );
    const { rerender } = render(picker(props.ids));
    const input = open();
    pressKey(input, 'ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      screen.getByRole('option', { name: /inbox-http:b/ }).id,
    );
    rerender(picker(['alpha']));
    pressKey(input, 'Enter');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps the listbox and query during IME Escape and ignores keyCode 229 Enter', () => {
    const onChange = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxModelPicker {...props} onChange={onChange} />
      </I18nProvider>,
    );
    const input = open();
    fireEvent.change(input, { target: { value: 'vendor' } });
    pressKey(input, 'Enter', { isComposing: true });
    pressKey(input, 'Enter', { keyCode: 229 });
    expect(onChange).not.toHaveBeenCalled();
    pressKey(input, 'Escape', { isComposing: true });
    expect(screen.getByRole('listbox')).toBeTruthy();
    pressKey(document, 'Escape', { keyCode: 229 });
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe('vendor');
    pressKey(input, 'Enter');
    expect(onChange).toHaveBeenCalledWith('vendor/model');
  });

  it('stops IME keyCode 229 Escape from reaching an ancestor handler', () => {
    const ancestor = vi.fn();
    render(
      <div onKeyDown={ancestor}>
        <I18nProvider language="en">
          <InboxModelPicker {...props} />
        </I18nProvider>
      </div>,
    );
    const input = open();
    pressKey(input, 'Escape', { keyCode: 229 });
    expect(ancestor).not.toHaveBeenCalled();
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('leaves modified arrow shortcuts to the input instead of moving the highlight', () => {
    render(
      <I18nProvider language="en">
        <InboxModelPicker {...props} />
      </I18nProvider>,
    );
    const input = open();
    const before = input.getAttribute('aria-activedescendant');
    expect(pressKey(input, 'ArrowDown', { shiftKey: true })).toBe(false);
    expect(input.getAttribute('aria-activedescendant')).toBe(before);
    expect(pressKey(input, 'ArrowUp', { ctrlKey: true })).toBe(false);
    expect(input.getAttribute('aria-activedescendant')).toBe(before);
    expect(pressKey(input, 'ArrowDown', { metaKey: true })).toBe(false);
    expect(input.getAttribute('aria-activedescendant')).toBe(before);
  });

  it.each(WEB_SHELL_LANGUAGES)(
    'renders %s without catalog metadata',
    (language) => {
      render(
        <I18nProvider language={language}>
          <InboxModelPicker {...props} models={undefined} value="" />
        </I18nProvider>,
      );
      expect(trigger().textContent).toBe('Choose');
      const input = open();
      expect(input.getAttribute('aria-label')).toBe(
        inboxModelPickerMessages[language].search,
      );
      expect(
        screen.getByRole('group', {
          name: inboxModelPickerMessages[language].runtime,
        }).textContent,
      ).toContain('bare');
      expect(
        screen.getByRole('group', {
          name: inboxModelPickerMessages[language].http,
        }).textContent,
      ).toContain('inbox-http:b');
      fireEvent.change(input, { target: { value: 'zzzz-no-match' } });
      expect(screen.getByRole('status').textContent).toBe(
        inboxModelPickerMessages[language].none,
      );
    },
  );
});
