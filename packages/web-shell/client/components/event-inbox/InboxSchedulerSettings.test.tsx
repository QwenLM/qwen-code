// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxAgentSettingsView } from '@qwen-code/sdk/daemon';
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

afterEach(cleanup);
const view: DaemonInboxAgentSettingsView = {
  revision: 1,
  workspaceIds: ['alpha', 'beta'],
  modelServiceIds: ['model1', 'model2'],
  settings: {
    mode: 'off',
    workspaceIds: [],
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
function setup() {
  const props = {
    onEdit: vi.fn(),
    onSave: vi.fn(),
    onPreview: vi.fn(),
    busy: false,
    canPreview: true,
    view,
    draftPolicy: undefined as
      | {
          key: number;
          revision: number;
          policy: DaemonInboxAgentSettingsView['settings']['policies'][number];
        }
      | undefined,
  };
  const editor = (over: Partial<typeof props>) => (
    <I18nProvider language="en">
      <InboxSchedulerSettings {...props} {...over} />
    </I18nProvider>
  );
  const { rerender } = render(editor({}));
  return {
    ...props,
    update: (over: Partial<typeof props>) => rerender(editor(over)),
  };
}
function change(name: string, value: string) {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}
function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

describe('InboxSchedulerSettings', () => {
  it('previews an edited snapshot without saving and submits the same structured policy and knowledge', () => {
    const { onPreview, onSave, onEdit } = setup();
    change('Mode', 'assist');
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    change('Decision model', 'model1');
    change('New session model', 'model2');
    fireEvent.click(screen.getByLabelText('alpha'));
    change('Concurrent tasks', '4');
    change('Archive delay (min)', '0');
    expect(onEdit).toHaveBeenCalledTimes(6);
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
    expect(onPreview).toHaveBeenCalledWith(expected);
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith(expected);
    change('PR signals', '');
    click('Save settings');
    expect(onSave.mock.calls[1][0].policies[0].prSignals).toBeUndefined();
  });
  it('rejects escaping knowledge paths and PR signals without pr_attention', () => {
    const { onPreview, onSave } = setup();
    const disabled = (name: string) =>
      (screen.getByRole('button', { name }) as HTMLButtonElement).disabled;
    fireEvent.click(screen.getByLabelText('alpha'));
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
    update({ view: { ...view, revision: 2 }, canPreview: false });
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
