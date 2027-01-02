// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useInboxLeaveGuard } from '../../hooks/useInboxLeaveGuard';
import { I18nProvider } from '../../i18n';
import { InboxModelPicker } from './InboxModelPicker';
import { InboxScheduler } from './InboxScheduler';
import { button, makeClient, view } from './InboxScheduler.test-helpers';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('keeps the draft on cancellation and only navigates after confirmation', async () => {
  const api = makeClient([]);
  api.getInboxAgentSettings.mockResolvedValue({ ...view, modelServiceIds: [] });
  const navigate = vi.fn();
  const confirm = vi
    .spyOn(window, 'confirm')
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);
  function Inbox() {
    const guard = useInboxLeaveGuard('event-inbox', 'Discard?');
    return (
      <InboxScheduler
        open
        start="settings"
        client={api.client}
        onOpen={vi.fn()}
        onEvents={vi.fn()}
        onSettingsDirty={guard.onSettingsDirtyChange}
        onOpenModelSettings={() => {
          if (guard.canLeaveEventInbox()) navigate();
        }}
      />
    );
  }
  render(
    <I18nProvider language="en">
      <Inbox />
    </I18nProvider>,
  );
  const manage = await screen.findByRole('button', { name: 'Manage models' });
  expect(manage.closest('details')).toBeNull();
  expect(button('Refresh models').disabled).toBe(false);
  const mode = screen.getByRole('radio', { name: 'Simulate only' });
  fireEvent.click(mode);
  fireEvent.click(manage);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
  expect(mode.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(manage);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(api.updateInboxAgentSettings).not.toHaveBeenCalled();
});

it('omits Manage models when no model-settings callback is provided', async () => {
  const api = makeClient([]);
  api.getInboxAgentSettings.mockResolvedValue({ ...view, modelServiceIds: [] });
  render(
    <I18nProvider language="en">
      <InboxScheduler
        open
        start="settings"
        client={api.client}
        onOpen={vi.fn()}
        onEvents={vi.fn()}
      />
    </I18nProvider>,
  );
  await screen.findByRole('button', { name: 'Refresh models' });
  expect(screen.queryByRole('button', { name: 'Manage models' })).toBeNull();
});

it('distinguishes an empty field from a missed search without clearing a stale ID', () => {
  const onChange = vi.fn();
  const picker = (ids: string[]) => (
    <I18nProvider language="en">
      <InboxModelPicker
        label="Decision"
        value="old"
        ids={ids}
        emptyLabel="Choose"
        onChange={onChange}
      />
    </I18nProvider>
  );
  const { rerender } = render(picker([]));
  fireEvent.click(button('Decision'));
  const search = screen.getByRole('combobox');
  fireEvent.change(search, { target: { value: 'missing' } });
  expect(screen.getByRole('status').textContent).toBe(
    'No models available for this field',
  );
  rerender(picker(['new']));
  expect(screen.getByRole('status').textContent).toBe('No matching models');
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(button('Decision').textContent).toContain('old — Unavailable');
  expect(onChange).not.toHaveBeenCalled();
});
