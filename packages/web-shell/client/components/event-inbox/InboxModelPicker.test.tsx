// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRef } from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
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
    render(
      <I18nProvider language="en">
        <InboxModelPicker {...props} disabled />
      </I18nProvider>,
    );
    fireEvent.click(trigger());
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it.each(['en', 'zh-CN', 'zh-TW', 'ja', 'ar', 'ru'] as const)(
    'renders %s without catalog metadata',
    (language) => {
      render(
        <I18nProvider language={language}>
          <InboxModelPicker {...props} models={undefined} value="" />
        </I18nProvider>,
      );
      expect(trigger().textContent).toBe('Choose');
      expect(open().getAttribute('aria-label')).toBe(
        inboxModelPickerMessages[language].search,
      );
      expect(
        screen.getByRole('group', {
          name: inboxModelPickerMessages[language].runtime,
        }).textContent,
      ).toContain('bare');
    },
  );
});
