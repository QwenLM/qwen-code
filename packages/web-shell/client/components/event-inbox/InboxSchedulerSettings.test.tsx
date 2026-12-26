// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxAgentSettingsView } from '@qwen-code/sdk/daemon';
import type { ComponentProps } from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxSchedulerSettings } from './InboxSchedulerSettings';
import { inboxSettingsMessages } from './inbox-settings-messages';

afterEach(cleanup);
const view: DaemonInboxAgentSettingsView = {
  revision: 1,
  workspaceIds: ['alpha', 'beta'],
  modelServiceIds: ['model1', 'model2'],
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
    policies: [],
    knowledge: [],
  },
};
function setup(
  over: Partial<ComponentProps<typeof InboxSchedulerSettings>> = {},
) {
  const props = {
    onEdit: vi.fn(),
    onSave: vi.fn(),
    onPreview: vi.fn(),
    busy: false,
    refs: [{ id: 'e', version: 'v1', workspaceId: 'alpha' }],
    view,
    ...over,
  };
  const editor = (next: Partial<typeof props>) => (
    <I18nProvider language="en">
      <InboxSchedulerSettings {...props} {...next} />
    </I18nProvider>
  );
  const { rerender } = render(editor({}));
  return {
    ...props,
    update: (next: Partial<typeof props>) => rerender(editor(next)),
  };
}
function change(name: string, value: string) {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}
function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

describe('InboxSchedulerSettings', () => {
  it('keeps HTTP decision labels bound to their authorized IDs across reordering', () => {
    const north = { id: 'inbox-http:a', label: 'Test (HTTP · north)' };
    const south = { id: 'inbox-http:b', label: 'Test (HTTP · south)' };
    const { onSave, update } = setup({
      view: { ...view, modelServiceIds: [south.id, 'model1', north.id] },
      models: [
        north,
        south,
        { id: 'inbox-http:c', label: 'Revoked' },
        { id: 'model1', label: 'Regular' },
      ],
    });
    const options = within(screen.getByLabelText('Decision model'));
    expect(options.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Not selected',
      south.label,
      'model1',
      north.label,
    ]);
    const choice = options.getByRole<HTMLOptionElement>('option', {
      name: south.label,
    });
    change('Decision model', choice.value);
    update({ models: [south, north] });
    expect(options.getByRole('option', { selected: true }).textContent).toBe(
      south.label,
    );
    const session = within(screen.getByLabelText('New session model'));
    expect(session.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Inherit',
      'model1',
    ]);
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith({
      ...view.settings,
      modelServiceId: south.id,
    });
  });

  it.each([{ modelServiceIds: [] }, { modelServiceIds: ['synthetic-model'] }])(
    'offers read-only connection help with $modelServiceIds',
    ({ modelServiceIds }) => {
      const { onEdit, onPreview, onSave } = setup({
        view: { ...view, modelServiceIds },
      });
      const summary = screen.getByText('Can’t find a model?');
      const help = summary.closest('details');
      expect(help?.open).toBe(false);
      fireEvent.click(summary);
      expect(help?.open).toBe(true);
      expect(help?.textContent).toContain('Prefer HTTPS');
      expect(help?.textContent).toContain(
        'Only 127.0.0.1 and [::1] are exempt by default',
      );
      expect(help?.textContent).toContain(
        'including localhost, must be listed exactly in the user setting serve.inboxHttpModelBaseUrls',
      );
      expect(help?.textContent).toContain('127.0.0.1');
      expect(help?.textContent).toContain(
        'credentials and event content in plain text',
      );
      expect(help?.textContent).not.toMatch(/synthetic-model|https?:\/\//i);
      fireEvent.click(summary);
      expect(help?.open).toBe(false);
      expect(onEdit).not.toHaveBeenCalled();
      expect(onPreview).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
    },
  );

  it('names the exempt loopback hosts in every language hint', () => {
    for (const entries of Object.values(inboxSettingsMessages)) {
      const hint = entries['eventInbox.schedulerSettings.modelTransport'];
      expect(hint).toContain('serve.inboxHttpModelBaseUrls');
      expect(hint).toContain('127.0.0.1');
      expect(hint).toContain('[::1]');
      expect(hint).not.toContain('الاسترجاع المحلي');
      expect(hint).not.toMatch(/https?:\/\//i);
    }
  });

  it('previews an edited snapshot without saving and submits the same structured policy and knowledge', () => {
    const { onPreview, onSave, onEdit } = setup();
    change('Mode', 'assist');
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    change('Decision model', 'model1');
    change('New session model', 'model2');
    change('Concurrent tasks', '4');
    change('Archive delay (min)', '0');
    expect(onEdit).toHaveBeenCalledTimes(5);
    expect(screen.getByText(/Event versions: e @ v1/)).toBeTruthy();
    expect(screen.queryByText(/eventInbox\.schedulerSettings\./)).toBeNull();
    click('Add knowledge');
    change('Source', 'path');
    change('Project-relative path', 'docs/guide.md');
    click('Add policy');
    const policy = within(screen.getByRole('group', { name: 'Policy 1' }));
    expect(policy.queryByLabelText('beta')).toBeNull();
    fireEvent.click(policy.getByLabelText('alpha'));
    fireEvent.click(policy.getByLabelText('dispatch_playbook'));
    change('Policy ID', 'p');
    change('Policy name', 'PR');
    change('Event kinds', 'pr_attention');
    change('PR signals', 'failingCi\nreview');
    change('Allowed playbooks', 'maintain_pr');
    click('Preview matches');
    expect(onSave).not.toHaveBeenCalled();
    const expected = {
      ...view.settings,
      mode: 'assist',
      modelServiceId: 'model1',
      executionModelServiceId: 'model2',
      workspaceIds: ['alpha'],
      limits: { ...view.settings.limits, maxConcurrentTasks: 4 },
      session: { ...view.settings.session, archiveDelayMinutes: 0 },
      knowledge: [{ workspaceId: 'alpha', path: 'docs/guide.md' }],
      policies: [
        {
          id: 'p',
          name: 'PR',
          enabled: false,
          mode: 'observe',
          instructions: '',
          workspaceIds: ['alpha'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi', 'review'],
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['maintain_pr'],
        },
      ],
    };
    expect(onPreview).toHaveBeenCalledWith(expected, [
      { id: 'e', version: 'v1' },
    ]);
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith(expected);
    change('PR signals', '');
    click('Save settings');
    expect(onSave.mock.calls[1][0].policies[0].prSignals).toBeUndefined();
  });
  it('previews only references in authorized draft projects and disables an empty selection', () => {
    const { onPreview } = setup({
      refs: [
        { id: 'a', version: 'v1', workspaceId: 'alpha' },
        { id: 'b', version: 'v2', workspaceId: 'beta' },
        { id: 'c', version: 'v3' },
      ],
      view: {
        ...view,
        settings: { ...view.settings, workspaceIds: ['alpha'] },
      },
    });
    expect(screen.getByText(/a @ v1/)).toBeTruthy();
    expect(screen.queryByText(/b @ v2/)).toBeNull();
    click('Preview matches');
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: ['alpha'] }),
      [{ id: 'a', version: 'v1' }],
    );
    fireEvent.click(screen.getByLabelText('alpha'));
    expect(
      (
        screen.getByRole('button', {
          name: 'Preview matches',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
  it('rejects escaping knowledge paths and PR signals without pr_attention', () => {
    const { onPreview, onSave } = setup();
    const disabled = (name: string) =>
      (screen.getByRole('button', { name }) as HTMLButtonElement).disabled;
    click('Add knowledge');
    change('Source', 'path');
    for (const path of ['../secret', '/etc/passwd']) {
      change('Project-relative path', path);
      expect(disabled('Preview matches')).toBe(true);
    }
    change('Project-relative path', 'docs/guide.md');
    expect(disabled('Preview matches')).toBe(false);
    click('Add policy');
    const policy = within(screen.getByRole('group', { name: 'Policy 1' }));
    fireEvent.click(policy.getByLabelText('alpha'));
    change('Policy ID', 'p');
    change('Policy name', 'PR');
    expect(disabled('Save settings')).toBe(true);
    change('Event kinds', 'turn_errored');
    change('PR signals', 'failingCi');
    expect(disabled('Save settings')).toBe(true);
    change('Event kinds', 'pr_attention');
    expect(disabled('Save settings')).toBe(false);
    click('Save settings');
    expect(onPreview).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].policies[0].prSignals).toEqual([
      'failingCi',
    ]);
  });
  it('rejects a policy workspace deselected from the draft', () => {
    const { onSave } = setup();
    fireEvent.click(screen.getAllByLabelText('beta')[0]!);
    click('Add policy');
    const policy = within(screen.getByRole('group', { name: 'Policy 1' }));
    fireEvent.click(policy.getByLabelText('beta'));
    change('Policy ID', 'p');
    change('Policy name', 'PR');
    change('Event kinds', 'pr_attention');
    expect(
      (
        screen.getByRole('button', {
          name: 'Save settings',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    fireEvent.click(screen.getAllByLabelText('beta')[0]!);
    expect(
      (
        screen.getByRole('button', {
          name: 'Save settings',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
  });
  it('shows translated evidence labels and empty guidance', () => {
    setup({ refs: [] });
    expect(
      screen.getByText(
        'Event versions: Open a case or run manual analysis to preview.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/eventInbox\.schedulerSettings\./)).toBeNull();
  });
  it('disables preview when the draft adds projects until they are saved', () => {
    const { onSave } = setup();
    const preview = () =>
      screen.getByRole('button', {
        name: 'Preview matches',
      }) as HTMLButtonElement;
    const save = () =>
      screen.getByRole('button', {
        name: 'Save settings',
      }) as HTMLButtonElement;
    expect(preview().disabled).toBe(false);
    fireEvent.click(screen.getByLabelText('beta'));
    expect(preview().disabled).toBe(true);
    expect(save().disabled).toBe(false);
    expect(
      screen.getByText(
        'Save project access before previewing newly added projects.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByLabelText('beta'));
    expect(preview().disabled).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
  });
  it('blocks invalid limits and unavailable models, and resets drafts on revision changes', () => {
    const { onSave, onPreview, update } = setup();
    change('Concurrent tasks', '0');
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    change('Concurrent tasks', '1');
    change('Decision model', 'model1');
    update({ view: { ...view, modelServiceIds: ['model2'] } });
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    update({ view: { ...view, revision: 2 }, refs: [] });
    click('Preview matches');
    expect(onPreview).not.toHaveBeenCalled();
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith(view.settings);
    update({ busy: true });
    click('Save settings');
    expect(onSave).toHaveBeenCalledTimes(1);
  });
  it('applies draftPolicy only for the matching revision and never duplicates an existing policy ID', () => {
    const policy = {
      id: 'pref-draft',
      name: 'Assist: turn_errored -> create_session',
      enabled: false,
      workspaceIds: ['alpha'],
      eventKinds: ['turn_errored'],
      instructions: '',
      mode: 'assist' as const,
      allowedActions: ['create_session' as const],
      allowedPlaybooks: [],
    };
    const editable: DaemonInboxAgentSettingsView = {
      ...view,
      revision: 5,
      settings: {
        ...view.settings,
        mode: 'assist',
        modelServiceId: 'model1',
        workspaceIds: ['alpha'],
        policies: [],
      },
    };
    const { onSave, update } = setup();

    update({
      view: editable,
      draftPolicy: { key: 1, revision: 5, policy },
    });
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-draft',
    );

    // A reloaded revision drops the stale pre-fill and shows the latest settings.
    update({
      view: { ...editable, revision: 6 },
      draftPolicy: { key: 1, revision: 5, policy },
    });
    expect(screen.queryByRole('group', { name: 'Policy 1' })).toBeNull();
    click('Save settings');
    expect(onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ policies: [] }),
    );

    // If the latest settings already contain the draft policy ID, keep one copy.
    update({
      view: {
        ...editable,
        revision: 7,
        settings: { ...editable.settings, policies: [policy] },
      },
      draftPolicy: { key: 2, revision: 7, policy },
    });
    expect(screen.queryByRole('group', { name: 'Policy 2' })).toBeNull();
    click('Save settings');
    expect(onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ policies: [policy] }),
    );
  });
});
