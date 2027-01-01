// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { WorkspaceArtifactLibraryPage } from './artifacts/WorkspaceArtifactLibraryPage';
import { ManagedArtifactLibraryPage } from './managed/ManagedArtifactLibraryPage';
import { ScheduledTasksDialog } from './dialogs/ScheduledTasksDialog';
import { AutofixPrWatchesDialog } from './dialogs/AutofixPrWatchesDialog';
import { StartAutofixPrDialog } from './dialogs/StartAutofixPrDialog';
import type { ActiveManagedToolContext } from './WorkspaceToolScopeBanner';

const mocks = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn().mockResolvedValue({
    v: 1,
    workspaceCwd: '/daemon/project',
    available: true,
    pullRequests: [],
  });
  const actions = {
    listScheduledTasks: vi.fn().mockResolvedValue([]),
    createScheduledTask: vi.fn().mockResolvedValue({ id: 'task-new' }),
    updateScheduledTask: vi.fn(),
    loadSkillsStatus: vi.fn().mockResolvedValue({ skills: [] }),
    loadExtensionsStatus: vi.fn().mockResolvedValue({ extensions: [] }),
    listSessionGroups: vi
      .fn()
      .mockResolvedValue({ groups: [], colorOptions: ['blue'] }),
    loadProviders: vi.fn().mockResolvedValue({
      providers: [{ models: [{ modelId: 'm1', name: 'Model One' }] }],
    }),
    listAutofixPrWatches: vi.fn().mockResolvedValue({
      v: 1,
      available: false,
      watches: [],
    }),
    listAutofixPrWatchesBatch: vi.fn().mockResolvedValue({
      v: 1,
      workspaces: [],
    }),
    listPrLinks: vi.fn().mockResolvedValue({ links: [], partial: false }),
    changePrLifecycle: vi.fn(),
    readWorkspaceFile: vi.fn(),
    readFileBytes: vi.fn(),
    stat: vi.fn(),
    listWorkspaceArtifacts: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/daemon/project',
      sessions: [],
    }),
  };
  const client = {
    workspaceByCwd: vi.fn(() => ({ workspaceGitHubPullRequests })),
    readSessionArtifactContent: vi.fn(),
  };
  const capabilities = {
    workspaceCwd: '/daemon/project',
    workspaces: [
      { id: 'ws-local', cwd: '/daemon/project', primary: true, trusted: true },
    ],
    features: [
      'workspace_artifact_library',
      'scheduled_task_session_reuse',
      'autofix_pr_watches',
    ],
  };
  return { actions, client, capabilities, workspaceGitHubPullRequests };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({
    sessionId: undefined,
    clientId: 'client-1',
    status: 'connected',
  }),
  useWorkspace: () => ({
    baseUrl: 'http://daemon',
    token: 'tok',
    capabilities: mocks.capabilities,
    client: mocks.client,
  }),
  useWorkspaceActions: () => mocks.actions,
  useChannels: () => ({ catalog: [], channels: {} }),
}));

vi.mock('./artifacts/useArtifactWorkspaceTarget', () => ({
  useArtifactWorkspaceTarget: (cwd: string | undefined) =>
    cwd ? { workspaceCwd: cwd, actions: mocks.actions } : undefined,
  resolveArtifactWorkspaceOwner: () => undefined,
}));

const managedContext: ActiveManagedToolContext = {
  workspaceId: 'ws-managed-remote',
  workspaceLabel: 'remote-app',
  workspacePath: '/remote/managed-workspace',
  executionLabel: 'worker-west',
  sessionId: 'managed-sess-1',
  sessionTitle: 'Managed Session Alpha',
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Managed workspace tool scope & target guards (#23601)', () => {
  it('renders ManagedArtifactLibraryPage inline in page mode with service, workspace, and workspace-named empty state', async () => {
    const listArtifacts = vi.fn().mockResolvedValue({
      data: [],
      hasMore: false,
      nextCursor: null,
    });
    render(
      <I18nProvider language="en">
        <ManagedArtifactLibraryPage
          presentation="page"
          library={{ listArtifacts }}
          reader={{
            canDownload: true,
            getResult: vi.fn(),
            getArtifact: vi.fn(),
            listArtifacts: vi.fn(),
            readRange: vi.fn(),
            downloadArtifact: vi.fn(),
          }}
          workspaceId="ws-managed-remote"
          workspaceLabel="remote-app"
          workspacePath="/remote/managed-workspace"
          executionLabel="worker-west"
          clientId="client-managed"
          sessions={[]}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(listArtifacts).toHaveBeenCalledWith(
        'ws-managed-remote',
        expect.objectContaining({ clientId: 'client-managed', limit: 50 }),
      );
    });
    const scope = screen.getByTestId('workspace-tool-scope');
    expect(scope.textContent).toContain('Managed');
    expect(scope.textContent).toContain('worker-west');
    expect(scope.textContent).toContain('remote-app');
    expect(scope.textContent).toContain('/remote/managed-workspace');
    expect(
      (await screen.findByTestId('managed-artifact-library-empty')).textContent,
    ).toBe('No artifacts have been produced in remote-app yet.');
  });

  it('shows local daemon service, workspace path, and Managed fallback notice on daemon WorkspaceArtifactLibraryPage', async () => {
    render(
      <I18nProvider language="en">
        <WorkspaceArtifactLibraryPage
          workspaceCwd="/daemon/project"
          activeManagedContext={managedContext}
          reader={{
            artifactLibrary: vi.fn().mockResolvedValue({
              v: 1,
              workspaceCwd: '/daemon/project',
              generatedAt: '2026-11-21T10:00:00.000Z',
              sessions: [],
              errors: [],
              partial: false,
            }),
            artifactLibraryStream: vi.fn(),
          }}
          features={['workspace_artifact_library']}
          onOpenSession={vi.fn()}
          onJumpToSessionArtifact={vi.fn()}
        />
      </I18nProvider>,
    );

    const scope = screen.getByTestId('workspace-tool-scope');
    expect(scope.textContent).toContain('Local daemon');
    expect(scope.textContent).toContain('project');
    expect(scope.textContent).toContain('/daemon/project');
    expect(
      screen.getByTestId('workspace-tool-scope-notice').textContent,
    ).toContain('Managed artifacts are unavailable for remote-app');
    expect(
      (await screen.findByTestId('workspace-artifact-library-empty'))
        .textContent,
    ).toBe('No artifacts have been produced in project (/daemon/project) yet.');
  });

  it('requires an explicit local daemon workspace choice and explains Managed current-conversation exclusion in ScheduledTasksDialog', async () => {
    render(
      <WebShellPortalRootContext.Provider value={document.body}>
        <I18nProvider language="en">
          <ScheduledTasksDialog
            onRunPrompt={vi.fn()}
            onError={vi.fn()}
            primaryWorkspaceCwd="/daemon/project"
            workspaces={[
              {
                id: 'ws-local',
                cwd: '/daemon/project',
                primary: true,
                trusted: true,
              },
            ]}
            activeManagedContext={managedContext}
            currentSessionSchedulingAvailable
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );

    const scope = screen.getByTestId('workspace-tool-scope');
    expect(scope.textContent).toContain('Local daemon only');
    expect(scope.textContent).toContain('project (/daemon/project)');
    expect(scope.textContent).toContain('remote-app');
    expect(
      screen.queryByRole('button', { name: 'Create via chat' }),
    ).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'New scheduled task' }));

    const select = await screen.findByTestId('scheduled-task-workspace-select');
    expect((select as HTMLSelectElement).value).toBe('__select_workspace__');
    expect(mocks.actions.listSessionGroups).not.toHaveBeenCalled();
    expect(mocks.actions.loadProviders).not.toHaveBeenCalled();

    const summary = screen.getByRole('region', {
      name: 'Configuration summary',
    });
    expect(summary.textContent).toContain('Local daemon');
    expect(summary.textContent).toContain(
      'Not selected (choose a local daemon workspace)',
    );
    expect(
      screen.getByText(
        /Not available for Managed conversations\. Scheduled tasks only run in local daemon conversations\./,
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText(/Open an existing conversation before selecting/),
    ).toBeNull();

    const editor = screen.getByRole('textbox', { name: 'Prompt' });
    editor.textContent = 'Check build status';
    fireEvent.input(editor);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(
      await screen.findByText(
        'Choose a local daemon workspace before creating a scheduled task.',
      ),
    ).toBeTruthy();
    expect(mocks.actions.createScheduledTask).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => {
      expect(mocks.actions.listSessionGroups).toHaveBeenCalledWith(
        '/daemon/project',
      );
      expect(mocks.actions.loadProviders).toHaveBeenCalledWith(
        '/daemon/project',
      );
    });
    expect(summary.textContent).toContain('/daemon/project');

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => {
      expect(mocks.actions.createScheduledTask).toHaveBeenCalledTimes(1);
    });
  });

  it('shows local daemon scope on PR watches and requires explicit workspace choice in StartAutofixPrDialog', async () => {
    const onStart = vi.fn().mockResolvedValue(undefined);
    render(
      <WebShellPortalRootContext.Provider value={document.body}>
        <I18nProvider language="en">
          <AutofixPrWatchesDialog
            onRunPrompt={vi.fn()}
            onOpenSession={vi.fn()}
            onStartWatch={onStart}
            primaryWorkspaceCwd="/daemon/project"
            defaultWorkspaceCwd="/daemon/project"
            workspaces={[
              {
                id: 'ws-local',
                cwd: '/daemon/project',
                primary: true,
                trusted: true,
              },
            ]}
            activeManagedContext={managedContext}
            onError={vi.fn()}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );

    const scope = await screen.findByTestId('workspace-tool-scope');
    expect(scope.textContent).toContain('Local daemon only');
    expect(scope.textContent).toContain('project (/daemon/project)');
    expect(scope.textContent).toContain('remote-app');

    cleanup();

    render(
      <WebShellPortalRootContext.Provider value={document.body}>
        <I18nProvider language="en">
          <StartAutofixPrDialog
            workspaces={[
              {
                id: 'ws-local',
                cwd: '/daemon/project',
                primary: true,
                trusted: true,
              },
            ]}
            defaultWorkspaceCwd="/daemon/project"
            requireExplicitWorkspaceChoice
            onStart={onStart}
            onClose={vi.fn()}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );

    expect(
      screen.getByTestId('start-autofix-pr-local-notice').textContent,
    ).toContain('PR watches run on the local daemon');
    const select = screen.getByTestId(
      'start-autofix-pr-workspace-select',
    ) as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(mocks.workspaceGitHubPullRequests).not.toHaveBeenCalled();
    expect(
      screen.queryByText(
        'Choose a local daemon workspace before starting a PR watch.',
      ),
    ).toBeNull();

    fireEvent.change(screen.getByLabelText('Pull request'), {
      target: { value: 'https://github.com/QwenLM/qwen-code/pull/42' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start watching' }));

    expect(
      await screen.findByText(
        'Choose a local daemon workspace before starting a PR watch.',
      ),
    ).toBeTruthy();
    expect(onStart).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: '/daemon/project' } });
    await waitFor(() => {
      expect(mocks.workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
    });
    fireEvent.change(screen.getByLabelText('Pull request'), {
      target: { value: 'https://github.com/QwenLM/qwen-code/pull/42' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start watching' }));

    await waitFor(() => {
      expect(onStart).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceCwd: '/daemon/project',
          prUrl: 'https://github.com/QwenLM/qwen-code/pull/42',
        }),
      );
    });
  });
});
