// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
import { WebShellPortalRootContext } from '../../portalRoot';
import { ScheduledTasksDialog } from './ScheduledTasksDialog';

const { actions, client } = vi.hoisted(() => ({
  client: { workspaceByCwd: vi.fn() },
  actions: {
    listScheduledTasks: vi.fn().mockResolvedValue([]),
    createScheduledTask: vi.fn(),
    updateScheduledTask: vi.fn(),
    loadSkillsStatus: vi.fn(),
    loadExtensionsStatus: vi.fn().mockResolvedValue({ extensions: [] }),
    listSessionGroups: vi
      .fn()
      .mockResolvedValue({ groups: [], colorOptions: ['blue'] }),
    loadProviders: vi.fn().mockResolvedValue({
      providers: [{ models: [{ modelId: 'm1', name: 'Model One' }] }],
    }),
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client }),
  useWorkspaceActions: () => actions,
  useChannels: () => ({
    catalog: [],
    channels: { team: { config: { type: 'dingtalk' } } },
  }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  client.workspaceByCwd.mockReset();
});

async function open(edit = false) {
  render(
    <WebShellPortalRootContext.Provider value={document.body}>
      <I18nProvider language="en">
        <ScheduledTasksDialog
          onRunPrompt={vi.fn()}
          onCreateViaChat={vi.fn()}
          onError={vi.fn()}
          gateAvailable
          deliveryAvailable
          workspaces={[
            { id: 'a', cwd: '/primary', primary: true, trusted: true },
            { id: 'b', cwd: '/secondary', primary: false, trusted: true },
          ]}
        />
      </I18nProvider>
    </WebShellPortalRootContext.Provider>,
  );
  if (edit) {
    fireEvent.keyDown(
      await screen.findByRole('button', { name: 'More task actions' }),
      { key: 'Enter' },
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
  } else {
    fireEvent.click(
      await screen.findByRole('button', { name: 'New scheduled task' }),
    );
  }
  await screen.findByText('Model One', { selector: 'option' });
  return {
    details: screen.getByText(/^Advanced settings/).closest('details')!,
    summary: screen.getByRole('region', { name: 'Configuration summary' }),
    workspace: screen.getByRole('combobox', { name: 'Workspace' }),
  };
}

it('puts frequency before session and keeps advanced choices across templates and collapse', async () => {
  const { details, summary } = await open();
  const frequency = screen.getByRole('combobox', { name: 'Frequency' });
  const session = screen.getByRole('combobox', { name: /Run in/ });
  expect(
    screen.getByLabelText('Prompt').compareDocumentPosition(frequency) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    frequency.compareDocumentPosition(session) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(details.open).toBe(false);
  expect(
    Array.from(summary.querySelectorAll('dd'), (el) => el.textContent),
  ).toEqual([
    '/primary',
    'Daily at 09:00',
    'A new session every run',
    'Workspace default',
    'Delivery off',
  ]);
  fireEvent.click(details.querySelector('summary')!);
  fireEvent.change(screen.getByLabelText(/^Model/), {
    target: { value: 'm1' },
  });
  fireEvent.change(screen.getByLabelText('Gate command (optional)'), {
    target: { value: 'check' },
  });
  fireEvent.click(details.querySelector('summary')!);
  fireEvent.click(
    screen.getByRole('button', { name: /dependency security audit/i }),
  );
  expect(summary.textContent).toContain('09:30');
  expect(summary.textContent).toContain('Model One');
  fireEvent.change(session, { target: { value: 'dedicated' } });
  expect(summary.textContent).toContain('Use session model');
  fireEvent.change(session, { target: { value: 'per_run' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await waitFor(() =>
    expect(actions.createScheduledTask).toHaveBeenCalledWith(
      expect.objectContaining({
        cron: '30 9 * * 1',
        sessionMode: 'per_run',
        modelServiceId: 'm1',
        gate: 'check',
      }),
      undefined,
    ),
  );
});

it('focuses the prompt and reopens a collapsed invalid group', async () => {
  const { details } = await open();
  const create = screen.getByRole('button', { name: 'Create' });
  fireEvent.click(create);
  expect(document.activeElement).toBe(screen.getByLabelText('Prompt'));
  fireEvent.click(
    screen.getByRole('button', { name: /dependency security audit/i }),
  );
  fireEvent.click(details.querySelector('summary')!);
  fireEvent.change(screen.getByLabelText(/^Session group/), {
    target: { value: '__create_group__' },
  });
  fireEvent.click(details.querySelector('summary')!);
  expect(details.open).toBe(false);
  fireEvent.click(create);
  expect(details.open).toBe(true);
  expect(document.activeElement).toBe(screen.getByLabelText('New group name'));
  expect(actions.createScheduledTask).not.toHaveBeenCalled();
});

it('opens saved settings and preserves unknown IDs and unchanged Gate on edit', async () => {
  actions.listScheduledTasks.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      id: 't',
      name: 'Report',
      prompt: 'report',
      cron: '0 9 * * *',
      recurring: true,
      enabled: true,
      sessionMode: 'per_run',
      sessionId: null,
      modelServiceId: 'old',
      groupId: 'g',
      gate: 'first\nsecond',
      runs: [],
    },
  ]);
  const { details, summary, workspace } = await open(true);
  expect(details.open).toBe(true);
  expect(workspace).toHaveProperty('disabled', true);
  expect(summary.textContent).toContain('/secondary');
  expect(summary.textContent).toContain('old');
  expect(screen.getByLabelText('Gate command (optional)')).toHaveProperty(
    'value',
    'first\nsecond',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(actions.updateScheduledTask).toHaveBeenCalledWith(
      't',
      {
        name: 'Report',
        prompt: 'report',
        cron: '0 9 * * *',
        sessionMode: 'per_run',
        modelServiceId: 'old',
        groupId: 'g',
      },
      'b',
      null,
    ),
  );
});

it('keeps delivery outside advanced settings and focuses an incomplete target', async () => {
  const { summary, workspace } = await open();
  const channel = screen.getByRole('combobox', { name: 'Delivery Channel' });
  expect(channel.closest('details')).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: /Run in/ }), {
    target: { value: 'dedicated' },
  });
  fireEvent.change(channel, { target: { value: 'team' } });
  const target = screen.getByLabelText('Destination ID');
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  expect(document.activeElement).toBe(target);
  fireEvent.change(target, { target: { value: 'room' } });
  expect(summary.textContent).toContain('team · room');
  fireEvent.change(workspace, { target: { value: 'b' } });
  expect(summary.textContent).toContain('Delivery off');
  expect(summary.textContent).not.toContain('room');
});

it('queries MCP for the selected primary directory rather than the host conversation', async () => {
  await open();
  const runtimeMcp = vi.fn().mockResolvedValue({ servers: [] });
  client.workspaceByCwd.mockReturnValue({ runtimeMcp });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'MCP' }));
  });
  expect(client.workspaceByCwd).toHaveBeenCalledWith('/primary');
  expect(runtimeMcp).toHaveBeenCalledOnce();
});

it('discards an in-flight primary picker and scopes subsequent references', async () => {
  const { workspace } = await open();
  const primary = Promise.withResolvers<{ skills: unknown[] }>();
  const secondary = Promise.withResolvers<{ skills: unknown[] }>();
  actions.loadSkillsStatus.mockReturnValueOnce(primary.promise);
  const workspaceSkills = vi.fn().mockReturnValueOnce(secondary.promise);
  client.workspaceByCwd.mockReturnValue({ workspaceSkills });
  const skills = screen.getByRole('button', { name: 'Skills' });
  fireEvent.click(skills);
  fireEvent.change(workspace, { target: { value: 'b' } });
  fireEvent.click(skills);
  await act(async () =>
    primary.resolve({ skills: [{ name: 'stale', modelInvocable: true }] }),
  );
  expect(screen.queryByText('stale')).toBeNull();
  await act(async () =>
    secondary.resolve({
      skills: [{ name: 'secondary-skill', modelInvocable: true }],
    }),
  );
  await screen.findByText('secondary-skill');
  expect(client.workspaceByCwd).toHaveBeenCalledWith('/secondary');
  expect(actions.loadSkillsStatus).toHaveBeenCalledTimes(1);
});

it('routes secondary MCP by workspace and primary extensions through global actions', async () => {
  const { workspace } = await open();
  const runtimeMcp = vi.fn().mockResolvedValue({ servers: [] });
  client.workspaceByCwd.mockReturnValue({ runtimeMcp });
  fireEvent.change(workspace, { target: { value: 'b' } });
  fireEvent.click(screen.getByRole('button', { name: 'MCP' }));
  await waitFor(() => expect(runtimeMcp).toHaveBeenCalledOnce());
  expect(client.workspaceByCwd).toHaveBeenCalledWith('/secondary');
  fireEvent.change(workspace, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Extensions' }));
  await waitFor(() =>
    expect(actions.loadExtensionsStatus).toHaveBeenCalledOnce(),
  );
});

it('uses cached scoped skills and only enabled extensions for a secondary workspace', async () => {
  const { workspace } = await open();
  const workspaceSkills = vi.fn().mockResolvedValue({
    skills: [{ name: 'cached-skill', modelInvocable: true }],
  });
  const workspaceExtensions = vi.fn().mockResolvedValue({
    extensions: [
      {
        extensionId: 'ext-on',
        name: 'Enabled extension',
        version: '1.0.0',
        effectiveActivation: 'enabled',
      },
      {
        extensionId: 'ext-off',
        name: 'Disabled extension',
        version: '2.0.0',
        effectiveActivation: 'disabled',
      },
    ],
  });
  client.workspaceByCwd.mockReturnValue({
    workspaceSkills,
    workspaceExtensions,
  });
  fireEvent.change(workspace, { target: { value: 'b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Extensions' }));
  await screen.findByText('Enabled extension');
  expect(screen.queryByText('Disabled extension')).toBeNull();
  expect(workspaceExtensions).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Skills' }));
  await screen.findByText('cached-skill');
  expect(workspaceSkills).toHaveBeenCalledOnce();
});
