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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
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

function tab(name: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }));
}
function picker(name: string, scope: ReturnType<typeof within> = screen) {
  fireEvent.click(scope.getByRole('button', { name }));
  return within(screen.getByRole('listbox', { name }));
}
function choose(name: string, option: string) {
  fireEvent.click(picker(name).getByRole('option', { name: option }));
}
function orderedPool() {
  return {
    id: 'p',
    name: 'Pool',
    purpose: 'maintenance',
    costTier: 'flash' as const,
    members: (['low', 'medium', 'high'] as const).map((reasoningEffort) => ({
      modelServiceId: 'model1',
      reasoningEffort,
      enabled: true,
    })),
  };
}
function togglePool(name: string) {
  fireEvent.click(screen.getByText(name, { selector: 'summary strong' }));
}

describe('InboxSchedulerSettings', () => {
  it('keeps the saved summary separate, locates errors and discards the entire draft', () => {
    const onRefreshModels = vi.fn();
    const { onSave } = setup({ onRefreshModels });
    const save = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Save settings',
    });
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByText('Can’t find a model?'));
    click('Refresh models');
    expect(onRefreshModels).toHaveBeenCalledOnce();
    fireEvent.click(
      screen.getByRole('radio', { name: 'Require confirmation' }),
    );
    expect(screen.getAllByRole('definition')[0].textContent).toBe('Off');
    click('Go to first error (1)');
    expect(document.activeElement).toBe(
      screen.getByLabelText('Decision model'),
    );
    choose('Decision model', 'model1');
    expect(save.disabled).toBe(false);
    expect(screen.getAllByRole('tab')).toHaveLength(5);
    tab('Sessions and limits');
    change('Concurrent tasks', '0');
    fireEvent.click(
      screen.getByText('Sessions and limits', { selector: 'summary' }),
    );
    tab('Models');
    click('Go to first error (1)');
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Sessions and limits',
    );
    const tasks = screen.getByLabelText('Concurrent tasks') as HTMLInputElement;
    expect(tasks.closest('details')?.open).toBe(true);
    expect(document.activeElement).toBe(tasks);
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    click('Discard changes');
    expect(tasks.value).toBe('0');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    click('Discard changes');
    expect(tasks.value).toBe('3');
    expect(save.disabled).toBe(true);
    expect(onSave).not.toHaveBeenCalled();
    tab('Models');
    choose('Decision model', 'model1');
    choose('Decision model', 'Not selected');
    expect(save.disabled).toBe(true);
  });

  it('explains an empty decision list without offering unauthorized models', () => {
    setup({
      view: { ...view, modelServiceIds: [] },
      models: [{ id: 'manual', label: 'Manual' }],
    });
    expect(screen.getByText(/No decision models available/)).toBeTruthy();
    expect(picker('Decision model').getAllByRole('option')).toHaveLength(1);
  });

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
    const options = picker('Decision model');
    const selected = `${south.label} ${south.id}`;
    expect(options.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Not selected',
      selected,
      `${north.label} ${north.id}`,
      'Regular model1',
    ]);
    fireEvent.click(options.getByRole('option', { name: selected }));
    update({ models: [south, north] });
    const choice = picker('Decision model').getByRole('option', {
      selected: true,
    });
    expect(choice.textContent).toBe(selected);
    fireEvent.click(choice);
    const session = picker('New session model');
    expect(session.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Use default session model',
      'model1',
    ]);
    fireEvent.click(session.getByRole('option', { selected: true }));
    click('Add pool');
    const member = picker('Member model');
    expect(member.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Not selected',
      'model1',
    ]);
    fireEvent.click(member.getByRole('option', { selected: true }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    click('Remove pool');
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

  it('keeps decision grants separate and sends ordered, independent efforts to preview and save', () => {
    const { onSave, onPreview } = setup();
    tab('Project access and instructions');
    change('Instructions', 'draft');
    click('Save settings');
    expect(onSave.mock.calls[0][0]).toStrictEqual({
      ...view.settings,
      instructions: 'draft',
    });
    change('Instructions', '');
    tab('Models');
    click('Add pool');
    expect(document.activeElement).toBe(screen.getByLabelText('Pool ID'));
    change('Pool ID', 'dev');
    change('Pool name', 'Development pool');
    change('Purpose', 'development');
    change('Cost tier', 'high');
    choose('Member model', 'model1');
    change('Requested effort', 'max');
    fireEvent.click(
      screen.getByRole('radio', { name: 'Require confirmation' }),
    );
    click('Save settings');
    expect(onSave).toHaveBeenCalledTimes(1);
    choose('Decision model', 'model2');
    click('Add member');
    const second = within(screen.getByRole('group', { name: 'Member 2' }));
    const trigger = second.getByLabelText('Member model');
    expect(document.activeElement).toBe(trigger);
    togglePool('Development pool');
    expect(trigger.closest('details')?.open).toBe(false);
    tab('Policies');
    screen.getByRole('button', { name: 'Go to first error (1)' }).focus();
    click('Go to first error (1)');
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Models',
    );
    expect(trigger.closest('details')?.open).toBe(true);
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(
      picker('Member model', second).getByRole('option', { name: 'model1' }),
    );
    const effort = second.getByLabelText('Requested effort');
    fireEvent.change(effort, { target: { value: 'max' } });
    fireEvent.click(second.getByLabelText('Enabled'));
    click('Preview matches');
    click('Save settings');
    expect(onPreview).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledTimes(1);
    fireEvent.change(effort, { target: { value: '' } });
    fireEvent.click(second.getByText('Move up'));
    click('Preview matches');
    click('Save settings');
    const expected = {
      ...view.settings,
      mode: 'assist',
      modelServiceId: 'model2',
      modelPools: [
        {
          id: 'dev',
          name: 'Development pool',
          purpose: 'development',
          costTier: 'high',
          members: [
            { modelServiceId: 'model1', enabled: false },
            { modelServiceId: 'model1', enabled: true, reasoningEffort: 'max' },
          ],
        },
      ],
    };
    expect(onPreview.mock.calls[0][0]).toStrictEqual(expected);
    expect(onSave.mock.calls[1][0]).toStrictEqual(expected);
    const moved = within(screen.getByRole('group', { name: 'Member 1' }));
    fireEvent.click(moved.getByText('Remove'));
    click('Save settings');
    expect(onSave).toHaveBeenCalledTimes(3);
    expect(onSave.mock.calls[2][0].modelPools[0].members).toStrictEqual([
      { modelServiceId: 'model1', enabled: true, reasoningEffort: 'max' },
    ]);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    click('Remove pool');
    click('Save settings');
    expect(onSave.mock.calls[3][0]).not.toHaveProperty('modelPools');
  });

  it('keeps member row identity and focus during keyboard reordering', () => {
    const pool = orderedPool();
    const { onSave } = setup({
      view: { ...view, settings: { ...view.settings, modelPools: [pool] } },
    });
    togglePool('Pool');
    const first = within(screen.getByRole('group', { name: 'Member 1' }));
    const last = within(screen.getByRole('group', { name: 'Member 3' }));
    expect(
      (first.getByRole('button', { name: 'Move up' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (last.getByRole('button', { name: 'Move down' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    const moveDown = first.getByRole('button', { name: 'Move down' });
    moveDown.focus();
    fireEvent.click(moveDown);
    expect(document.activeElement).toBe(moveDown);
    expect(
      screen.getByRole('group', { name: 'Member 2' }).contains(moveDown),
    ).toBe(true);
    expect(
      (
        within(screen.getByRole('group', { name: 'Member 1' })).getByLabelText(
          'Requested effort',
        ) as HTMLSelectElement
      ).value,
    ).toBe('medium');
    expect(
      (
        within(screen.getByRole('group', { name: 'Member 2' })).getByLabelText(
          'Requested effort',
        ) as HTMLSelectElement
      ).value,
    ).toBe('low');
    click('Save settings');
    expect(
      onSave.mock.calls[0][0].modelPools[0].members.map(
        (member: { reasoningEffort?: string }) => member.reasoningEffort,
      ),
    ).toStrictEqual(['medium', 'low', 'high']);
  });

  it('moves keyboard focus to the opposite enabled control at a reorder boundary', () => {
    const pool = orderedPool();
    const { onSave } = setup({
      view: { ...view, settings: { ...view.settings, modelPools: [pool] } },
    });
    togglePool('Pool');
    const first = within(screen.getByRole('group', { name: 'Member 1' }));
    const moveDown = first.getByRole('button', { name: 'Move down' });
    moveDown.focus();
    fireEvent.click(moveDown);
    fireEvent.click(moveDown);
    const boundaryRow = within(screen.getByRole('group', { name: 'Member 3' }));
    expect((moveDown as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(
      boundaryRow.getByRole('button', { name: 'Move up' }),
    );
    click('Save settings');
    expect(
      onSave.mock.calls[0][0].modelPools[0].members.map(
        (member: { reasoningEffort?: string }) => member.reasoningEffort,
      ),
    ).toStrictEqual(['medium', 'high', 'low']);
  });

  it('moves keyboard focus to Move down when a member reaches the first position', () => {
    const pool = orderedPool();
    const { onSave } = setup({
      view: { ...view, settings: { ...view.settings, modelPools: [pool] } },
    });
    togglePool('Pool');
    const second = within(screen.getByRole('group', { name: 'Member 2' }));
    const moveUp = second.getByRole('button', { name: 'Move up' });
    moveUp.focus();
    fireEvent.click(moveUp);
    const boundaryRow = within(screen.getByRole('group', { name: 'Member 1' }));
    expect((moveUp as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(
      boundaryRow.getByRole('button', { name: 'Move down' }),
    );
    click('Save settings');
    expect(
      onSave.mock.calls[0][0].modelPools[0].members.map(
        (member: { reasoningEffort?: string }) => member.reasoningEffort,
      ),
    ).toStrictEqual(['medium', 'low', 'high']);
  });

  it('restores keyboard focus after removing a member', () => {
    const pool = orderedPool();
    setup({
      view: { ...view, settings: { ...view.settings, modelPools: [pool] } },
    });
    togglePool('Pool');
    const first = within(screen.getByRole('group', { name: 'Member 1' }));
    const remove = first.getByRole('button', { name: 'Remove' });
    remove.focus();
    fireEvent.click(remove);
    const nextFirst = within(screen.getByRole('group', { name: 'Member 1' }));
    expect(
      (nextFirst.getByLabelText('Requested effort') as HTMLSelectElement).value,
    ).toBe('medium');
    expect(document.activeElement).toBe(
      nextFirst.getByRole('button', { name: 'Move down' }),
    );
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Member 2' })).getByRole(
        'button',
        { name: 'Remove' },
      ),
    );
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Add member' }),
    );
  });

  it('restores keyboard focus after removing a pool', () => {
    const pool = {
      id: 'one',
      name: 'One',
      purpose: 'maintenance',
      costTier: 'flash' as const,
      members: [{ modelServiceId: 'model1', enabled: true }],
    };
    setup({
      view: {
        ...view,
        settings: {
          ...view.settings,
          modelPools: [pool, { ...pool, id: 'two', name: 'Two' }],
        },
      },
    });
    togglePool('One');
    const next = screen.getByText('Two').closest('summary');
    expect(next?.closest('details')?.open).toBe(false);
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const remove = within(
      screen.getByRole('group', { name: 'Pool 1' }),
    ).getByRole('button', { name: 'Remove pool' });
    fireEvent.click(remove);
    expect(confirm).toHaveBeenCalledWith('Remove this pool?\nOne · one');
    expect(screen.getAllByLabelText('Pool ID')).toHaveLength(2);
    fireEvent.click(remove);
    expect(document.activeElement).toBe(next);
    expect(next?.closest('details')?.open).toBe(false);
    togglePool('Two');
    const remaining = within(screen.getByRole('group', { name: 'Pool 1' }));
    expect(
      (remaining.getByLabelText('Pool ID') as HTMLInputElement).value,
    ).toBe('two');
    fireEvent.click(remaining.getByRole('button', { name: 'Remove pool' }));
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Add pool' }),
    );
  });

  it('falls back to the pools summary when the last pool is removed without session models', () => {
    const pool = {
      id: 'one',
      name: 'One',
      purpose: 'maintenance',
      costTier: 'flash' as const,
      members: [{ modelServiceId: 'model1', enabled: true }],
    };
    setup({
      view: {
        ...view,
        modelServiceIds: [],
        settings: { ...view.settings, modelPools: [pool] },
      },
    });
    expect(screen.getByText('No authorized session models.')).toBeTruthy();
    const summary = screen.getByRole('heading', { name: /Model pools/ });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    togglePool('One');
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Pool 1' })).getByRole(
        'button',
        { name: 'Remove pool' },
      ),
    );
    expect(document.activeElement).toBe(summary);
  });

  it('preserves custom purposes and blocks duplicate IDs and stale models even when disabled', () => {
    const pool = {
      id: 'one',
      name: 'One',
      purpose: 'custom',
      costTier: 'flash' as const,
      members: [
        { modelServiceId: 'model1', enabled: true },
        { modelServiceId: 'model2', enabled: false },
      ],
    };
    const settings = {
      ...view.settings,
      modelPools: [pool, { ...pool, id: 'two' }],
    };
    const { onSave, update } = setup({ view: { ...view, settings } });
    tab('Project access and instructions');
    change('Instructions', 'draft');
    click('Save settings');
    expect(onSave.mock.calls[0][0]).toStrictEqual({
      ...settings,
      instructions: 'draft',
    });
    tab('Models');
    fireEvent.click(
      screen.getAllByText('One', { selector: 'summary strong' })[1],
    );
    const id = screen.getAllByLabelText('Pool ID')[1];
    for (const value of ['one', ' ', 'bad\u0007']) {
      fireEvent.change(id, { target: { value } });
      click('Save settings');
    }
    expect(onSave).toHaveBeenCalledTimes(1);
    update({
      view: { ...view, revision: 2, settings, modelServiceIds: ['model1'] },
    });
    expect(
      screen
        .getAllByLabelText('Member model')
        .map((button) => button.textContent),
    ).toEqual([
      'model1',
      'model2 — Unavailable',
      'model1',
      'model2 — Unavailable',
    ]);
    tab('Project access and instructions');
    change('Instructions', 'edit while paused');
    click('Save settings');
    expect(onSave).toHaveBeenCalledTimes(2);
    tab('Models');
    choose('Decision model', 'model1');
    fireEvent.click(
      screen.getByRole('radio', { name: 'Require confirmation' }),
    );
    click('Save settings');
    expect(onSave).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    click('Save settings');
    expect(onSave).toHaveBeenCalledTimes(3);
    update({ view: { ...view, revision: 3, modelServiceIds: [] } });
    expect(screen.getByText('Add pool').hasAttribute('disabled')).toBe(true);
  });

  it('blocks saving pools with an invalid purpose or cost tier', () => {
    const pool = {
      id: 'one',
      name: 'One',
      purpose: 'maintenance',
      costTier: 'flash',
      members: [{ modelServiceId: 'model1', enabled: true }],
    };
    for (const invalid of [
      { ...pool, purpose: ' ' },
      { ...pool, purpose: 'bad\u0007' },
      { ...pool, name: ' ' },
      { ...pool, name: 'bad\u0007' },
      { ...pool, costTier: 'medium' as unknown as 'flash' },
      {
        ...pool,
        members: [{ ...pool.members[0], modelServiceId: '' }],
      },
      {
        ...pool,
        members: [{ ...pool.members[0], modelServiceId: 'bad\u0007' }],
      },
      {
        ...pool,
        members: [{ ...pool.members[0], reasoningEffort: 'ultra' as never }],
      },
      {
        ...pool,
        members: [{ ...pool.members[0], enabled: 'yes' as unknown as boolean }],
      },
    ]) {
      const { onSave } = setup({
        view: {
          ...view,
          settings: { ...view.settings, modelPools: [invalid] },
        },
      });
      click('Save settings');
      expect(onSave).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toContain('Give each pool');
      cleanup();
    }
  });

  it('previews an edited snapshot without saving and submits the same structured policy and knowledge', () => {
    const { onPreview, onSave, onEdit } = setup();
    fireEvent.click(
      screen.getByRole('radio', { name: 'Require confirmation' }),
    );
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    choose('Decision model', 'model1');
    choose('New session model', 'model2');
    tab('Sessions and limits');
    change('Concurrent tasks', '4');
    change('Archive delay (min)', '0');
    expect(onEdit).toHaveBeenCalledTimes(5);
    expect(screen.getByText(/Event versions: e @ v1/)).toBeTruthy();
    expect(screen.queryByText(/eventInbox\.schedulerSettings\./)).toBeNull();
    tab('Knowledge');
    click('Add knowledge');
    change('Source', 'path');
    change('Project-relative path', 'docs/guide.md');
    tab('Policies');
    click('Add policy');
    const policy = within(screen.getByRole('group', { name: 'Policy 1' }));
    expect(policy.queryByLabelText('beta')).toBeNull();
    fireEvent.click(policy.getByLabelText('alpha'));
    fireEvent.click(policy.getByLabelText('Dispatch playbook'));
    change('Policy ID', 'p');
    change('Policy name', 'PR');
    expect(policy.queryByLabelText('Failing CI')).toBeNull();
    for (const name of [
      'PR attention',
      'Failing CI',
      'Changes requested',
      'Maintain PR',
    ]) {
      fireEvent.click(policy.getByRole('checkbox', { name }));
    }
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
          prSignals: ['failingCi', 'changesRequested'],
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
    fireEvent.click(policy.getByLabelText('Failing CI'));
    fireEvent.click(policy.getByLabelText('Changes requested'));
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
    tab('Project access and instructions');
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
    tab('Knowledge');
    click('Add knowledge');
    change('Source', 'path');
    for (const path of ['../secret', '/etc/passwd']) {
      change('Project-relative path', path);
      expect(disabled('Preview matches')).toBe(true);
    }
    change('Project-relative path', 'docs/guide.md');
    expect(disabled('Preview matches')).toBe(false);
    tab('Policies');
    click('Add policy');
    const policy = within(screen.getByRole('group', { name: 'Policy 1' }));
    fireEvent.click(policy.getByLabelText('alpha'));
    change('Policy ID', 'p');
    change('Policy name', 'PR');
    expect(disabled('Save settings')).toBe(true);
    fireEvent.click(policy.getByLabelText('Turn failed'));
    fireEvent.click(policy.getByLabelText('PR attention'));
    fireEvent.click(policy.getByLabelText('Failing CI'));
    fireEvent.click(policy.getByLabelText('PR attention'));
    expect(disabled('Save settings')).toBe(true);
    expect(
      policy.getByRole('checkbox', { name: 'Failing CI', checked: true }),
    ).toBeTruthy();
    fireEvent.click(policy.getByLabelText('PR attention'));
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
    tab('Project access and instructions');
    fireEvent.click(screen.getAllByLabelText('beta')[0]!);
    tab('Policies');
    click('Add policy');
    const policy = within(screen.getByRole('group', { name: 'Policy 1' }));
    fireEvent.click(policy.getByLabelText('beta'));
    change('Policy ID', 'p');
    change('Policy name', 'PR');
    fireEvent.click(policy.getByLabelText('PR attention'));
    expect(
      (
        screen.getByRole('button', {
          name: 'Save settings',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    tab('Project access and instructions');
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    fireEvent.click(screen.getAllByLabelText('beta')[0]!);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Policy: PR'));
    expect(
      screen.getByRole('checkbox', { name: 'beta', checked: true }),
    ).toBeTruthy();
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
    tab('Project access and instructions');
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
  it('preserves unavailable models on pause and requires explicit repair to resume', () => {
    const unavailableModels = {
      mode: 'automatic' as const,
      modelServiceId: 'removed-decision',
      executionModelServiceId: 'removed-session',
    };
    const { onSave } = setup({ view: { ...view, unavailableModels } });
    expect(
      screen.getByRole('radio', {
        name: 'Automatic within grants',
        checked: true,
      }),
    ).toBeTruthy();
    for (const [name, id] of [
      ['Decision model', 'removed-decision'],
      ['New session model', 'removed-session'],
    ] as const) {
      expect(screen.getByRole('button', { name }).textContent).toBe(
        `${id} — Unavailable`,
      );
      const options = picker(name);
      expect(
        options.queryByRole('option', { name: new RegExp(id) }),
      ).toBeNull();
      expect(options.queryByRole('option', { selected: true })).toBeNull();
      click(name);
    }
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith({
      ...view.settings,
      ...unavailableModels,
      mode: 'off',
    });
    fireEvent.click(
      screen.getByRole('radio', { name: 'Automatic within grants' }),
    );
    choose('Decision model', 'model1');
    click('Save settings');
    expect(onSave).toHaveBeenCalledTimes(1);
    choose('New session model', 'Use default session model');
    click('Save settings');
    expect(onSave).toHaveBeenLastCalledWith({
      ...view.settings,
      mode: 'automatic',
      modelServiceId: 'model1',
      executionModelServiceId: undefined,
    });
  });
  it('blocks invalid limits and unavailable models, and resets drafts on revision changes', () => {
    const { onSave, onPreview, update } = setup();
    tab('Sessions and limits');
    change('Concurrent tasks', '0');
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('limits');
    change('Concurrent tasks', '1');
    tab('Models');
    choose('Decision model', 'model1');
    update({ view: { ...view, modelServiceIds: ['model2'] } });
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    update({ view: { ...view, revision: 2 }, refs: [] });
    click('Preview matches');
    expect(onPreview).not.toHaveBeenCalled();
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
    tab('Project access and instructions');
    change('Instructions', 'test');
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith({
      ...view.settings,
      instructions: 'test',
    });
    update({ view: { ...view, revision: 2 }, refs: [], busy: true });
    expect(
      screen
        .getByRole<HTMLButtonElement>('button', { name: 'Save settings' })
        .matches(':disabled'),
    ).toBe(true);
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
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Policies',
    );
    expect((screen.getByLabelText('Policy ID') as HTMLInputElement).value).toBe(
      'pref-draft',
    );

    // A reloaded revision drops the stale pre-fill and shows the latest settings.
    update({
      view: { ...editable, revision: 6 },
      draftPolicy: { key: 1, revision: 5, policy },
    });
    tab('Policies');
    expect(screen.queryByRole('group', { name: 'Policy 1' })).toBeNull();
    tab('Sessions and limits');
    change('Concurrent tasks', '5');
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
    expect(screen.getByRole('group', { name: 'Policy 1' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Policy 2' })).toBeNull();
    tab('Sessions and limits');
    change('Concurrent tasks', '5');
    click('Save settings');
    expect(onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ policies: [policy] }),
    );
  });
});
