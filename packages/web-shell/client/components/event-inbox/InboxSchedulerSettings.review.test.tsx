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
  it('keeps an optional session override across modes without expanding advanced settings', () => {
    const { onSave } = setup({
      view: {
        ...view,
        settings: {
          ...view.settings,
          modelServiceId: 'model1',
          session: { ...view.settings.session, allowCreate: true },
        },
      },
    });
    const advanced = screen.getByText('Advanced model settings', {
      selector: 'summary',
    });
    const details = advanced.closest('details');
    expect(details?.open).toBe(false);
    fireEvent.click(advanced);
    click('New session model');
    fireEvent.click(screen.getByRole('option', { name: 'model2' }));
    expect(
      screen.getByText(
        'To create restricted sessions, use the default session model.',
      ),
    ).toBeTruthy();
    fireEvent.click(advanced);
    for (const name of [
      'Require confirmation',
      'Simulate only',
      'Automatic within grants',
      'Off',
    ]) {
      fireEvent.click(screen.getByRole('radio', { name }));
      expect(details?.open).toBe(false);
      expect(advanced.textContent?.includes('model2')).toBe(
        name === 'Require confirmation' || name === 'Automatic within grants',
      );
    }
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'off',
        executionModelServiceId: 'model2',
      }),
    );
  });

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
    fireEvent.click(screen.getByLabelText('PR attention'));
    fireEvent.click(screen.getByLabelText('PR attention'));
    expect(save().disabled).toBe(true);
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
    fireEvent.click(screen.getByLabelText('Failing CI'));
    expect(save().disabled).toBe(false);
    fireEvent.click(screen.getByLabelText('Failing CI'));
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
    fireEvent.click(
      screen.getByRole('radio', { name: 'Require confirmation' }),
    );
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

  it('guides setup without refreshing, granting or saving automatically', () => {
    const onRefreshModels = vi.fn();
    const { onSave, onEdit } = setup({
      onRefreshModels,
      view: {
        ...view,
        modelServiceIds: [],
        settings: { ...view.settings, workspaceIds: [] },
      },
    });
    expect(onRefreshModels).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'Refresh models' }).closest('details'),
    ).toBeNull();
    click('Refresh models');
    expect(onRefreshModels).toHaveBeenCalledOnce();
    click('Choose projects');
    expect(document.activeElement).toBe(
      screen.getByRole('checkbox', { name: 'alpha', checked: false }),
    );
    expect(onEdit).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('only describes valid drafts and keeps the saved mode separate', () => {
    setup();
    fireEvent.click(screen.getByRole('radio', { name: 'Simulate only' }));
    expect(screen.queryByText(/After saving/)).toBeNull();
    click('Decision model');
    fireEvent.click(screen.getByRole('option', { name: 'model1' }));
    expect(screen.getByText(/After saving/).textContent).toContain(
      'Suggest actions without running them.',
    );
    expect(screen.getAllByRole('definition')[0].textContent).toBe('Off');
    select('Project access and instructions');
    fireEvent.click(screen.getByRole('checkbox', { name: 'alpha' }));
    expect(screen.getByText(/After saving/).textContent).toContain(
      'No events will be processed',
    );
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

  it('disambiguates projects across grants, knowledge and policies but saves IDs', () => {
    const alpha = 'App · /one/app';
    const beta = 'App · /two/app · Current project';
    const { onSave } = setup({
      currentCwd: '/two/app',
      workspaces: [
        {
          id: 'alpha',
          displayName: 'App',
          cwd: '/one/app',
          primary: true,
          trusted: true,
        },
        {
          id: 'beta',
          displayName: 'App',
          cwd: '/two/app',
          primary: false,
          trusted: true,
        },
      ],
      view: {
        ...view,
        workspaceIds: ['alpha', 'beta', 'unknown-id'],
        settings: { ...view.settings, policies: [policy] },
      },
    });
    select('Project access and instructions');
    expect(
      screen.getByRole('checkbox', { name: alpha, checked: true }),
    ).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'unknown-id' })).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: beta }));
    select('Knowledge');
    click('Add knowledge');
    change('Project', 'beta');
    expect(
      screen.getByRole('option', { name: beta, selected: true }),
    ).toBeTruthy();
    change('Source', 'path');
    change('Project-relative path', 'docs/guide.md');
    select('Policies');
    fireEvent.click(screen.getByRole('checkbox', { name: beta }));
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceIds: ['alpha', 'beta'],
        knowledge: [{ workspaceId: 'beta', path: 'docs/guide.md' }],
        policies: [
          expect.objectContaining({ workspaceIds: ['alpha', 'beta'] }),
        ],
      }),
    );
  });

  it('filters grants by trusted location or ID without changing the draft', () => {
    const { onEdit } = setup({
      workspaces: [
        {
          id: 'alpha',
          cwd: '/one/app',
          displayName: 'My App',
          trusted: true,
          primary: true,
        },
        { id: 'beta', cwd: '/private/hidden', trusted: false, primary: false },
      ],
    });
    select('Project access and instructions');
    for (const query of ['MY APP', '/one', 'alpha']) {
      change('Search projects', query);
      expect(
        screen.getByRole('checkbox', { name: 'My App', checked: true }),
      ).toBeTruthy();
      expect(screen.queryByRole('checkbox', { name: 'beta' })).toBeNull();
    }
    change('Search projects', 'private');
    expect(screen.getByText('No matching projects')).toBeTruthy();
    const search = screen.getByRole<HTMLInputElement>('searchbox');
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
    expect(search.value).toBe('private');
    expect(fireEvent.keyDown(search, { key: 'Escape' })).toBe(false);
    expect(search.value).toBe('');
    expect(screen.getByRole('checkbox', { name: 'beta' })).toBeTruthy();
    expect(fireEvent.keyDown(search, { key: 'Escape' })).toBe(true);
    expect(screen.getByText('Selected: 1')).toBeTruthy();
    expect(onEdit).not.toHaveBeenCalled();
    expect(save().disabled).toBe(true);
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
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    fireEvent.click(screen.getAllByLabelText('beta')[0]!);
    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('Knowledge: 1'),
    );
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
    expect(document.activeElement).toBe(screen.getByLabelText('Policy name'));
    change('Policy name', 'PR');
    const policyGroup = within(screen.getByRole('group', { name: 'Policy 1' }));
    fireEvent.click(policyGroup.getByLabelText('alpha'));
    const conditions = policyGroup.getByText('Rule conditions and ID', {
      selector: 'summary',
    });
    const details = conditions.closest('details');
    expect(details?.open).toBe(true);
    expect(conditions.textContent).toContain('Fields to fix (2)');
    if (details) details.open = false;
    click(/Go to first error/);
    expect(details?.open).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText('Policy ID'));
    change('Policy ID', 'p');
    click(/Go to first error/);
    expect(document.activeElement).toBe(
      policyGroup.getByRole('group', { name: 'Event kinds' }),
    );
    fireEvent.click(policyGroup.getByLabelText('PR attention'));
    for (const [name, value] of [
      ['Policy ID', 'bad\u0007'],
      ['Policy name', 'bad\u0007'],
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

  it('keeps unknown policy IDs visible and invalid until explicitly removed', () => {
    const { onSave } = setup({
      view: {
        ...view,
        settings: {
          ...view.settings,
          policies: [
            {
              ...policy,
              eventKinds: ['pr_attention', 'turn_error'],
              prSignals: ['review'],
              allowedPlaybooks: ['nope'],
            },
          ],
        },
      },
    });
    select('Policies');
    expect(
      screen
        .getByText('Rule conditions and ID', { selector: 'summary' })
        .closest('details')?.open,
    ).toBe(true);
    fireEvent.click(screen.getByLabelText('Maintain PR'));
    for (const [name, id] of [
      ['Event kinds', 'turn_error'],
      ['PR signals', 'review'],
      ['Allowed playbooks', 'nope'],
    ] as const) {
      const group = screen.getByRole('group', { name });
      expect(group.getAttribute('aria-invalid')).toBe('true');
      expect(
        document.getElementById(group.getAttribute('aria-describedby')!)
          ?.textContent,
      ).toBe('Invalid value');
      expect(save().disabled).toBe(true);
      fireEvent.click(
        within(group).getByRole('checkbox', {
          name: `${id} — Unavailable`,
          checked: true,
        }),
      );
    }
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        policies: [
          expect.objectContaining({
            eventKinds: ['pr_attention'],
            allowedActions: [],
            allowedPlaybooks: ['maintain_pr'],
          }),
        ],
      }),
    );
  });

  it('adds safe rule templates with folded conditions, project focus and live summaries', () => {
    const { onSave } = setup({
      workspaces: [
        {
          id: 'alpha',
          cwd: '/work/qwen-code',
          displayName: 'qwen-code',
          trusted: true,
          primary: true,
        },
      ],
    });
    select('Policies');
    click('Investigate failing PR CI');
    const first = within(screen.getByRole('group', { name: 'Policy 1' }));
    const projectBox = first.getByRole('checkbox', {
      name: 'qwen-code',
      checked: false,
    });
    expect(document.activeElement).toBe(projectBox);
    expect(
      first
        .getByText('Rule conditions and ID', { selector: 'summary' })
        .closest('details')?.open,
    ).toBe(false);
    expect(
      first.getByText(
        'Disabled · No projects selected · PR attention (Failing CI) · Simulate only · Dispatch playbook (Investigate PR CI)',
      ),
    ).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.click(projectBox);
    expect(
      first.getByText(
        'Disabled · qwen-code · PR attention (Failing CI) · Simulate only · Dispatch playbook (Investigate PR CI)',
      ),
    ).toBeTruthy();
    expect(save().disabled).toBe(false);
    click('Investigate failing PR CI');
    const second = within(screen.getByRole('group', { name: 'Policy 2' }));
    fireEvent.click(second.getByRole('checkbox', { name: 'qwen-code' }));
    click('Save settings');
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        policies: [
          expect.objectContaining({
            id: 'investigate-pr-ci',
            name: 'Investigate failing PR CI',
            enabled: false,
            mode: 'observe',
            workspaceIds: ['alpha'],
            eventKinds: ['pr_attention'],
            prSignals: ['failingCi'],
            allowedActions: ['dispatch_playbook'],
            allowedPlaybooks: ['investigate_pr_ci'],
          }),
          expect.objectContaining({
            id: 'investigate-pr-ci-2',
            enabled: false,
            mode: 'observe',
            workspaceIds: ['alpha'],
          }),
        ],
      }),
    );
  });

  it('folds conditions for valid saved rules and disables templates without project access', () => {
    setup({
      view: {
        ...view,
        settings: { ...view.settings, policies: [policy] },
      },
    });
    select('Policies');
    expect(
      screen
        .getByText('Rule conditions and ID', { selector: 'summary' })
        .closest('details')?.open,
    ).toBe(false);
    cleanup();
    setup({
      view: {
        ...view,
        workspaceIds: [],
        settings: { ...view.settings, workspaceIds: [] },
      },
    });
    select('Policies');
    for (const name of [
      'Investigate failing PR CI',
      'Address PR review feedback',
      'Resolve PR merge conflicts',
      'Maintain open PRs',
    ]) {
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name }).disabled,
      ).toBe(true);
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
    fireEvent.click(
      screen.getByRole('radio', { name: 'Require confirmation' }),
    );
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
    fireEvent.click(
      screen.getByRole('radio', { name: 'Require confirmation' }),
    );
    click('Discard changes');
    expect(screen.queryByText(/Unsaved changes/)).toBeTruthy();
    expect(onDiscard).not.toHaveBeenCalled();
    click('Discard changes');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(onDiscard).toHaveBeenCalledOnce();
    expect(save().disabled).toBe(true);
  });
});
