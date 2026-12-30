// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ComponentProps } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxSchedulerSettings } from './InboxSchedulerSettings';

afterEach(cleanup);

type Props = ComponentProps<typeof InboxSchedulerSettings>;
const view: Props['view'] = {
  revision: 1,
  workspaceIds: ['alpha', 'beta'],
  modelServiceIds: ['m'],
  settings: {
    mode: 'off',
    workspaceIds: ['alpha'],
    instructions: '',
    session: {
      strategy: 'prefer_existing',
      allowCreate: false,
      useWorktree: true,
      archive: 'never',
      archiveDelayMinutes: 30,
    },
    limits: {
      maxConcurrentTasks: 3,
      maxTasksPerWorkspace: 2,
      maxConcurrentDecisions: 2,
      maxModelCallsPerHour: 60,
      maxNewSessionsPerDay: 10,
      maxAttemptsPerCase: 2,
    },
    learning: {
      enabled: true,
      maxEpisodes: 2000,
      retentionDays: 90,
      minPatternSupport: 5,
      minAgreementRate: 0.8,
    },
    policies: [],
    knowledge: [],
  },
};
function setup(
  draftPolicy?: Props['draftPolicy'],
  language: 'en' | 'ar' = 'en',
) {
  const props = {
    view,
    draftPolicy,
    busy: false,
    refs: [{ id: 'e', version: '1', workspaceId: 'alpha' }],
    onEdit: vi.fn(),
    onSave: vi.fn(),
    onPreview: vi.fn(),
  };
  const editor = (revision: number) => (
    <I18nProvider language={language}>
      <InboxSchedulerSettings {...props} view={{ ...view, revision }} />
    </I18nProvider>
  );
  const { rerender } = render(editor(1));
  return { ...props, reload: () => rerender(editor(2)) };
}
function select(name: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 });
  expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(
    screen.getByRole('tab', { name, selected: true }).id,
  );
}
function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name }));
}

it('keeps a single draft and preview across keyboard and pointer navigation', async () => {
  const { onEdit, onPreview, onSave } = setup();
  const models = screen.getByRole('tab', { name: 'Models', selected: true });
  expect(screen.getAllByRole('tab')).toHaveLength(5);
  act(() => models.focus());
  fireEvent.keyDown(models, { key: 'ArrowRight' });
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('tab', {
        name: 'Project access and instructions',
        selected: true,
      }),
    ),
  );
  fireEvent.change(screen.getByRole('textbox', { name: 'Instructions' }), {
    target: { value: 'Check' },
  });
  select('Knowledge');
  click('Add knowledge');
  fireEvent.change(screen.getByRole('textbox', { name: 'Text' }), {
    target: { value: 'Notes' },
  });
  click('Preview matches');
  select('Policies');
  expect(onEdit).toHaveBeenCalledTimes(3);
  expect(onPreview).toHaveBeenCalledWith(
    {
      ...view.settings,
      instructions: 'Check',
      knowledge: [{ workspaceId: 'alpha', text: 'Notes' }],
    },
    [{ id: 'e', version: '1' }],
  );
  click('Save settings');
  expect(onSave).toHaveBeenCalledWith(onPreview.mock.calls[0][0]);
});

it('moves to the next tab with ArrowLeft in Arabic', async () => {
  setup(undefined, 'ar');
  const models = screen.getByRole('tab', { name: 'النماذج', selected: true });
  act(() => models.focus());
  fireEvent.keyDown(models, { key: 'ArrowLeft' });
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('tab', {
        name: 'أذونات المشاريع والتعليمات',
        selected: true,
      }),
    ),
  );
});

it('opens a hidden learning error, then locates the next section and discards both edits', () => {
  setup();
  select('Sessions and limits');
  const learning = screen.getByText('Behavior learning');
  fireEvent.click(learning);
  const episodes = screen.getByRole('spinbutton', { name: /Max episodes/ });
  fireEvent.change(episodes, { target: { value: '0' } });
  fireEvent.click(learning);
  select('Knowledge');
  click('Add knowledge');
  select('Models');
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Save settings' })
      .disabled,
  ).toBe(true);
  click('Go to first error (2)');
  expect(episodes.closest('details')?.open).toBe(true);
  expect(screen.getByRole('tabpanel').contains(episodes)).toBe(true);
  expect(document.activeElement).toBe(episodes);
  fireEvent.change(episodes, { target: { value: '500' } });
  click('Go to first error (1)');
  expect(document.activeElement).toBe(
    screen.getByRole('textbox', { name: 'Text' }),
  );
  const confirm = vi
    .spyOn(window, 'confirm')
    .mockReturnValueOnce(false)
    .mockReturnValue(true);
  click('Discard changes');
  expect(confirm).toHaveBeenCalledWith('Discard unsaved settings?');
  expect(screen.getByRole('textbox', { name: 'Text' })).toBeTruthy();
  click('Discard changes');
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole('tab', { selected: true }),
  );
  select('Sessions and limits');
  expect(
    screen.getByRole<HTMLInputElement>('spinbutton', { name: /Max episodes/ })
      .value,
  ).toBe('2000');
});

it('reveals only a current-revision policy prefill', async () => {
  const { reload } = setup({
    key: 1,
    revision: 1,
    policy: {
      id: 'p',
      name: 'Suggested',
      enabled: false,
      workspaceIds: ['alpha'],
      eventKinds: ['turn_errored'],
      mode: 'observe',
      instructions: '',
      allowedActions: [],
      allowedPlaybooks: [],
    },
  });
  expect(
    screen.getByRole('tab', { name: 'Policies', selected: true }),
  ).toBeTruthy();
  expect(
    screen.getByRole<HTMLInputElement>('textbox', { name: 'Policy ID' }).value,
  ).toBe('p');
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('group', { name: 'Policy 1' }),
    ),
  );
  reload();
  expect(
    screen.getByRole('tab', { name: 'Policies', selected: true }),
  ).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Policy ID' })).toBeNull();
});
