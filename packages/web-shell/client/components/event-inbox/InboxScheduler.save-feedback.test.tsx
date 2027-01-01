// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  button,
  chooseModel,
  makeClient,
  makeSettingsDirty,
  renderScheduler,
  settings,
  view,
} from './InboxScheduler.test-helpers';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('InboxScheduler settings save feedback', () => {
  it.each([
    [400, 'Invalid settings. Correct your draft and save again.'],
    [
      401,
      'Save denied. Your draft is intact. Check connection credentials and workspace permissions.',
    ],
    [
      403,
      'Save denied. Your draft is intact. Check connection credentials and workspace permissions.',
    ],
    [
      503,
      'Service temporarily unavailable. Your draft is intact. Select “Save settings” to retry.',
    ],
    [
      undefined,
      'Save not confirmed. Check the current settings before saving again.',
    ],
  ] as const)(
    'keeps the draft after %s without replaying the write',
    async (status, message) => {
      const { client, getInboxAgentSettings, updateInboxAgentSettings } =
        makeClient([]);
      updateInboxAgentSettings.mockRejectedValueOnce(
        Object.assign(new Error('private diagnostic'), { status }),
      );
      renderScheduler(client);
      await waitFor(() => expect(button('Settings').disabled).toBe(false));
      fireEvent.click(button('Settings'));
      makeSettingsDirty();
      fireEvent.click(button('Save settings'));
      await screen.findByText(message);
      expect(document.body.textContent).not.toContain('private diagnostic');
      expect(screen.queryByText(/Request failed/)).toBeNull();
      expect(getInboxAgentSettings).toHaveBeenCalledOnce();
      expect(updateInboxAgentSettings).toHaveBeenCalledOnce();
      const draft = screen.getByLabelText<HTMLTextAreaElement>('Instructions');
      expect(draft.value).toBe('edited');
      if (status === 400) {
        fireEvent.change(draft, { target: { value: 'corrected' } });
        expect(screen.queryByText(message)).toBeNull();
      }
      fireEvent.click(button('Save settings'));
      await screen.findByText('Settings saved');
      expect(updateInboxAgentSettings).toHaveBeenCalledTimes(2);
      expect(updateInboxAgentSettings.mock.calls[1]?.[0]).toMatchObject({
        revision: view.revision,
        settings: { instructions: status === 400 ? 'corrected' : 'edited' },
      });
      expect(screen.queryByText(message)).toBeNull();
    },
  );

  it('keeps an unconfirmed save visible through edits, discard and a failed refresh', async () => {
    const { client, getInboxAgentSettings, updateInboxAgentSettings } =
      makeClient([]);
    updateInboxAgentSettings.mockRejectedValueOnce(new TypeError('offline'));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderScheduler(client);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    chooseModel('Decision model', 'model1');
    fireEvent.click(
      screen.getByRole('radio', { name: 'Automatic within grants' }),
    );
    fireEvent.click(button('Save settings'));
    const warning = /Save not confirmed/;
    await screen.findByText(warning);
    fireEvent.click(
      screen.getByRole('radio', { name: 'Require confirmation' }),
    );
    screen.getByText(warning);
    fireEvent.click(button('Discard changes'));
    screen.getByText(warning);
    expect(screen.getByTestId('inbox-scheduler-status').textContent).toContain(
      'Last confirmed mode: Off',
    );
    expect(screen.queryByText('Saved mode')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Needs my decision/ }));
    screen.getByText(warning);
    fireEvent.click(button('Settings'));
    screen.getByText(warning);
    expect(getInboxAgentSettings).toHaveBeenCalledOnce();
    getInboxAgentSettings.mockRejectedValueOnce(new TypeError('offline'));
    fireEvent.click(button('Refresh'));
    await screen.findByText(/Request failed/);
    screen.getByText(warning);
    getInboxAgentSettings.mockResolvedValueOnce({
      ...view,
      revision: view.revision + 1,
      settings: { ...settings, mode: 'automatic', modelServiceId: 'model1' },
    });
    fireEvent.click(button('Refresh'));
    const saved = await screen.findByText('Saved mode');
    expect(saved.nextElementSibling?.textContent).toBe(
      'Automatic within grants',
    );
    expect(screen.queryByText(warning)).toBeNull();
    expect(updateInboxAgentSettings).toHaveBeenCalledOnce();
  });

  it('keeps the last confirmed view when a conflict reload fails after an unconfirmed save', async () => {
    const { client, getInboxAgentSettings, updateInboxAgentSettings } =
      makeClient([]);
    getInboxAgentSettings.mockResolvedValue({
      ...view,
      settings: { ...settings, mode: 'assist', modelServiceId: 'model1' },
    });
    updateInboxAgentSettings.mockRejectedValueOnce(new TypeError('offline'));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderScheduler(client);
    await waitFor(() => expect(button('Pause').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.click(
      screen.getByRole('radio', { name: 'Automatic within grants' }),
    );
    fireEvent.click(button('Save settings'));
    await screen.findByText(/Save not confirmed/);
    fireEvent.click(button('Discard changes'));
    expect(screen.getByTestId('inbox-scheduler-status').textContent).toContain(
      'Last confirmed mode: Require confirmation',
    );
    fireEvent.click(screen.getByRole('button', { name: /Needs my decision/ }));
    updateInboxAgentSettings.mockRejectedValueOnce({ status: 409 });
    getInboxAgentSettings.mockRejectedValueOnce(new TypeError('offline'));
    fireEvent.click(button('Pause'));
    await screen.findByText(/Request failed/);
    expect(screen.getByTestId('inbox-scheduler-status').textContent).toContain(
      'Last confirmed mode: Require confirmation',
    );
    expect(button('Settings').disabled).toBe(false);
  });

  it('hides a 403 save-denied notice after leaving settings or discarding the draft', async () => {
    const { client, updateInboxAgentSettings } = makeClient([]);
    updateInboxAgentSettings.mockRejectedValueOnce({ status: 403 });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderScheduler(client);
    await waitFor(() => expect(button('Settings').disabled).toBe(false));
    fireEvent.click(button('Settings'));
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'edited' },
    });
    fireEvent.click(button('Save settings'));
    const denied =
      'Save denied. Your draft is intact. Check connection credentials and workspace permissions.';
    await screen.findByText(denied);
    fireEvent.click(screen.getByRole('button', { name: /Needs my decision/ }));
    expect(screen.queryByText(denied)).toBeNull();
    fireEvent.click(button('Settings'));
    expect(screen.queryByText(denied)).toBeNull();
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'edited-again' },
    });
    expect(screen.queryByText(denied)).toBeNull();
    updateInboxAgentSettings.mockRejectedValueOnce({ status: 403 });
    fireEvent.click(button('Save settings'));
    await screen.findByText(denied);
    fireEvent.click(button('Discard changes'));
    expect(screen.queryByText(denied)).toBeNull();
  });

  it('does not suggest saving a draft when Pause fails', async () => {
    const { client, getInboxAgentSettings, updateInboxAgentSettings } =
      makeClient([]);
    getInboxAgentSettings.mockResolvedValue({
      ...view,
      settings: { ...settings, mode: 'assist' },
    });
    updateInboxAgentSettings.mockRejectedValueOnce({ status: 503 });
    renderScheduler(client);
    await waitFor(() => expect(button('Pause').disabled).toBe(false));
    fireEvent.click(button('Pause'));
    await screen.findByText(/Request failed/);
    expect(screen.queryByText(/Service temporarily unavailable/)).toBeNull();
  });
});
