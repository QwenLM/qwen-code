// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { GitHubPrSettings } from './GitHubPrSettings';
afterEach(cleanup);
it('submits only the selected public fields and displays the restart notice', async () => {
  const settings = {
    enabled: false,
    revision: 'one',
    modelServiceId: '',
    models: ['test-flash(openai)'],
    repositories: {},
    maxConcurrentTasks: 1,
  };
  const inboxPrSettings = vi.fn().mockResolvedValue(settings);
  render(
    <I18nProvider language="en">
      <GitHubPrSettings
        client={{ inboxPrSettings }}
        workspaces={[{ id: 'ws', cwd: '/work' }]}
      />
    </I18nProvider>,
  );
  fireEvent.click(await screen.findByText(/Automated GitHub PR tasks/));
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.change(screen.getByRole('combobox'), {
    target: { value: settings.models[0] },
  });
  fireEvent.click(screen.getByText('+ GitHub → Workspace'));
  fireEvent.change(screen.getByLabelText('GitHub'), {
    target: { value: 'github.com/Team/Repo' },
  });
  fireEvent.change(screen.getByLabelText('Workspace'), {
    target: { value: 'ws' },
  });
  fireEvent.click(screen.getByText('Save for next daemon start'));
  await screen.findByText('Saved. Restart the daemon to apply.');
  expect(inboxPrSettings).toHaveBeenLastCalledWith({
    enabled: true,
    revision: 'one',
    maxConcurrentTasks: 1,
    modelServiceId: settings.models[0],
    repositories: { 'github.com/team/repo': 'ws' },
  });
});
