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
      if (status === undefined) return;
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
