// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxAgentSettingsView } from '@qwen-code/sdk/daemon';
import { useState, type ComponentProps } from 'react';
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const learning = {
  enabled: true,
  maxEpisodes: 2000,
  retentionDays: 90,
  minPatternSupport: 5,
  minAgreementRate: 0.8,
};
const policy = {
  id: 'p',
  name: 'PR',
  enabled: false,
  mode: 'observe' as const,
  workspaceIds: ['alpha'],
  eventKinds: ['pr_attention'],
  instructions: '',
  allowedActions: [],
  allowedPlaybooks: [],
};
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
    learning,
    policies: [],
    knowledge: [],
  },
};
type Props = ComponentProps<typeof InboxSchedulerSettings>;

function setup(over: Partial<Props> = {}) {
  const props: Props = {
    view,
    busy: false,
    refs: [{ id: 'e', version: 'v1', workspaceId: 'alpha' }],
    onEdit: vi.fn(),
    onSave: vi.fn(),
    onPreview: vi.fn(),
    ...over,
  };
  const { rerender } = render(
    <I18nProvider language="en">
      <InboxSchedulerSettings {...props} />
    </I18nProvider>,
  );
  return {
    ...props,
    update: (next: Partial<Props>) =>
      rerender(
        <I18nProvider language="en">
          <InboxSchedulerSettings {...props} {...next} />
        </I18nProvider>,
      ),
  };
}
function select(name: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 });
}
function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name }));
}
function change(name: string, value: string) {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}
const save = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: 'Save settings' });

describe('InboxSchedulerSettings review fixes', () => {
  it('keeps the active section when a new revision remounts the editor', () => {
    const { onSave, update } = setup();
    select('Project access and instructions');
    change('Instructions', 'draft');
    click('Save settings');
    expect(onSave).toHaveBeenCalledOnce();
    update({
      view: {
        ...view,
        revision: 2,
        settings: { ...view.settings, instructions: 'saved' },
      },
    });
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Project access and instructions',
    );
    expect(
      (screen.getByLabelText('Instructions') as HTMLTextAreaElement).value,
    ).toBe('saved');
  });

  it('treats normalized no-op edits as clean', () => {
    setup({
      view: {
        ...view,
        settings: { ...view.settings, policies: [policy] },
      },
    });
    select('Policies');
    change('Event kinds', 'pr_attention\n');
    expect(save().disabled).toBe(true);
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
    change('PR signals', 'failingCi');
    expect(save().disabled).toBe(false);
    change('PR signals', '');
    expect(save().disabled).toBe(true);
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
  });

  it('treats toggling a pool member effort off and back on as clean', () => {
    setup({
      view: {
        ...view,
        settings: {
          ...view.settings,
          modelPools: [
            {
              id: 'pool-1',
              name: 'Pool',
              purpose: 'maintenance',
              costTier: 'flash',
              members: [
                {
                  modelServiceId: 'model1',
                  reasoningEffort: 'high',
                  enabled: true,
                },
              ],
            },
          ],
        },
      },
    });
    fireEvent.click(screen.getByText('Pool', { selector: 'summary strong' }));
    const effort = screen.getByLabelText('Requested effort');
    change('Requested effort', '');
    expect(save().disabled).toBe(false);
    fireEvent.change(effort, { target: { value: 'high' } });
    expect(save().disabled).toBe(true);
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
  });

  it('keeps Refresh models enabled when dirty or prefilled', () => {
    const onRefreshModels = vi.fn();
    setup({ onRefreshModels });
    change('Mode', 'assist');
    fireEvent.click(screen.getByText('Can’t find a model?'));
    const refresh = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Refresh models',
    });
    expect(refresh.disabled).toBe(false);
    fireEvent.click(refresh);
    expect(onRefreshModels).toHaveBeenCalledOnce();
    cleanup();
    setup({
      onRefreshModels,
      draftPolicy: {
        key: 1,
        revision: 1,
        policy: {
          ...policy,
          id: 'prefilled',
          name: 'Prefilled',
        },
      },
    });
    expect(screen.getByText(/Unsaved changes/)).toBeTruthy();
    select('Models');
    fireEvent.click(screen.getByText('Can’t find a model?'));
    const prefilledRefresh = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Refresh models',
    });
    expect(prefilledRefresh.disabled).toBe(false);
    fireEvent.click(prefilledRefresh);
    expect(onRefreshModels).toHaveBeenCalledTimes(2);
  });

  it('shows the empty-project hint on knowledge and policies tabs', () => {
    setup({
      view: {
        ...view,
        workspaceIds: [],
        settings: { ...view.settings, workspaceIds: [] },
      },
    });
    for (const tab of ['Knowledge', 'Policies']) {
      select(tab);
      expect(
        within(screen.getByRole('tabpanel')).getByText(
          /No projects authorized/,
        ),
      ).toBeTruthy();
    }
  });

  it('wires all learning field errors for inline feedback and first-error navigation', () => {
    setup();
    select('Sessions and limits');
    fireEvent.click(screen.getByText('Behavior learning'));
    const inputs: Array<[RegExp, string]> = [
      [/Max episodes/, '0'],
      [/Retention days/, '400'],
      [/Min pattern support/, '2'],
      [/Min agreement rate/, '2'],
    ];
    for (const [name, value] of inputs) {
      const input = screen.getByRole('spinbutton', { name });
      fireEvent.change(input, { target: { value } });
      expect(input.getAttribute('aria-invalid')).toBe('true');
      const description = input
        .getAttribute('aria-describedby')
        ?.split(' ')
        .map((id) => document.getElementById(id)?.textContent)
        .join(' ');
      expect(description).toContain('Invalid value');
    }
    select('Models');
    click('Go to first error (4)');
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Sessions and limits',
    );
    expect(document.activeElement).toBe(
      screen.getByRole('spinbutton', { name: /Max episodes/ }),
    );
  });

  it('wires knowledge workspace and path errors to their controls', () => {
    setup({
      view: {
        ...view,
        settings: { ...view.settings, workspaceIds: ['alpha', 'beta'] },
      },
    });
    select('Knowledge');
    click('Add knowledge');
    change('Project', 'beta');
    select('Project access and instructions');
    fireEvent.click(screen.getAllByLabelText('beta')[0]!);
    select('Knowledge');
    const project = screen.getByLabelText('Project');
    expect(project.getAttribute('aria-invalid')).toBe('true');
    select('Models');
    click(/Go to first error/);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Knowledge',
    );
    expect(document.activeElement).toBe(screen.getByLabelText('Project'));
    cleanup();

    setup();
    select('Knowledge');
    click('Add knowledge');
    change('Source', 'path');
    change('Project-relative path', '../secret');
    const path = screen.getByLabelText('Project-relative path');
    expect(path.getAttribute('aria-invalid')).toBe('true');
    expect(
      document.getElementById(
        path.getAttribute('aria-describedby')!.split(' ')[0]!,
      )?.textContent,
    ).toBe('Invalid value');
    select('Models');
    click(/Go to first error/);
    expect(document.activeElement).toBe(path);
  });

  it('wires policy field errors and focuses the first missing field', () => {
    setup();
    select('Policies');
    click('Add policy');
    select('Models');
    click(/Go to first error/);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Policies',
    );
    expect(document.activeElement).toBe(screen.getByLabelText('Policy ID'));
    change('Policy ID', 'p');
    change('Policy name', 'PR');
    const policyGroup = within(screen.getByRole('group', { name: 'Policy 1' }));
    fireEvent.click(policyGroup.getByLabelText('alpha'));
    change('Event kinds', 'pr_attention');
    for (const [name, value] of [
      ['Policy ID', 'bad\u0007'],
      ['Policy name', 'bad\u0007'],
      ['Event kinds', 'turn_error'],
      ['PR signals', 'review'],
      ['Allowed playbooks', 'nope'],
    ] as const) {
      change(name, value);
      const field = screen.getByLabelText(name);
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(
        document.getElementById(
          field.getAttribute('aria-describedby')!.split(' ')[0]!,
        )?.textContent,
      ).toBe('Invalid value');
    }
  });

  it('restores focus to the active tab when discarding a prefilled policy clears it', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    function Prefilled() {
      const [draftPolicy, setDraftPolicy] = useState<
        ComponentProps<typeof InboxSchedulerSettings>['draftPolicy']
      >({
        key: 1,
        revision: 1,
        policy: { ...policy, id: 'prefilled', name: 'Prefilled' },
      });
      return (
        <InboxSchedulerSettings
          view={view}
          busy={false}
          refs={[{ id: 'e', version: 'v1', workspaceId: 'alpha' }]}
          onEdit={vi.fn()}
          onSave={vi.fn()}
          onPreview={vi.fn()}
          draftPolicy={draftPolicy}
          onDiscard={() => setDraftPolicy(undefined)}
        />
      );
    }
    render(
      <I18nProvider language="en">
        <Prefilled />
      </I18nProvider>,
    );
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Policies',
    );
    click('Discard changes');
    expect(confirm).toHaveBeenCalledWith('Discard unsaved settings?');
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Policies',
    );
    expect(document.activeElement).toBe(
      screen.getByRole('tab', { selected: true }),
    );
  });

  it('warns on beforeunload only while the draft is dirty', () => {
    setup();
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    change('Mode', 'assist');
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    click('Discard changes');
    expect(save().disabled).toBe(true);
    const discarded = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(discarded);
    expect(discarded.defaultPrevented).toBe(false);
  });

  it('blocks saving a copied maintenance pool with a routing conflict', () => {
    const { onSave } = setup({
      view: {
        ...view,
        settings: {
          ...view.settings,
          modelPools: [
            {
              id: 'pool-1',
              name: 'Pool',
              purpose: 'maintenance',
              costTier: 'flash',
              members: [{ modelServiceId: 'model1', enabled: true }],
            },
          ],
        },
      },
    });
    fireEvent.click(screen.getByText('Pool', { selector: 'summary strong' }));
    click('Duplicate pool');
    expect(screen.getAllByText(/Routing conflict/).length).toBeGreaterThan(0);
    expect(save().disabled).toBe(true);
    click('Save settings');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('confirms discard, invokes onDiscard on confirm, and keeps the draft on cancel', () => {
    const onDiscard = vi.fn();
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    setup({ onDiscard });
    change('Mode', 'assist');
    click('Discard changes');
    expect(screen.queryByText(/Unsaved changes/)).toBeTruthy();
    expect(onDiscard).not.toHaveBeenCalled();
    click('Discard changes');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(onDiscard).toHaveBeenCalledOnce();
    expect(save().disabled).toBe(true);
  });
});
