import { describe, expect, it, vi } from 'vitest';
import {
  composerWorkspaceSelectorProps,
  resolveComposerWorkspaceTarget,
} from './composerWorkspaceSelector';

const WORKSPACES = [
  {
    id: 'ws-1',
    cwd: '/repo/a',
    label: 'repo-a',
    primary: true,
    trusted: true,
  },
  {
    id: 'ws-2',
    cwd: '/repo/b',
    label: 'repo-b',
    primary: false,
    trusted: true,
  },
];

describe('composerWorkspaceSelectorProps', () => {
  it('preserves workspaces for BranchPickerPopover while hiding the workspace switcher when workspaceActionVisible is false', () => {
    const onSelectWorkspace = vi.fn();
    const result = composerWorkspaceSelectorProps({
      enabled: true,
      workspaceActionVisible: false,
      workspaces: WORKSPACES,
      menuItems: undefined,
      hasManagedProvider: false,
      workspaceContextActive: true,
      hasSession: true,
      sessionWorkspaceCwd: '/repo/b',
      ordinaryWorkspaces: [
        { cwd: '/repo/a', primary: true },
        { cwd: '/repo/b', primary: false },
      ],
      selectedWorkspaceCwd: '/repo/b',
      onSelectWorkspace,
      onSelectHostedWorkspace: vi.fn(),
      standaloneSessionsSupported: true,
      lockedWorkspaceCwd: undefined,
      sessionContextKind: 'workspace',
      onSelectStandaloneTarget: vi.fn(),
      scratchWorkspaceRegistrationSupported: true,
      dynamicWorkspaceRegistrationSupported: true,
      workspaceMutationBusy: false,
      onCreateScratchWorkspace: vi.fn(),
      onOpenExistingWorkspace: vi.fn(),
    });

    expect(result.workspaces).toBe(WORKSPACES);
    expect(result.selectedWorkspaceCwd).toBe('/repo/b');
    expect(result.onSelectWorkspace).toBeUndefined();
    expect(result.scratchWorkspaceSupported).toBe(true);
    expect(result.existingFolderWorkspaceSupported).toBe(true);
    expect(result.standaloneTargetSupported).toBe(true);
  });

  it('exposes the switcher callbacks when enabled and workspaceActionVisible are both true', () => {
    const onSelectWorkspace = vi.fn();
    const result = composerWorkspaceSelectorProps({
      enabled: true,
      workspaceActionVisible: true,
      workspaces: WORKSPACES,
      menuItems: undefined,
      hasManagedProvider: false,
      workspaceContextActive: true,
      hasSession: false,
      sessionWorkspaceCwd: undefined,
      ordinaryWorkspaces: [{ cwd: '/repo/a', primary: true }],
      selectedWorkspaceCwd: '/repo/a',
      onSelectWorkspace,
      onSelectHostedWorkspace: vi.fn(),
      standaloneSessionsSupported: false,
      lockedWorkspaceCwd: undefined,
      sessionContextKind: 'workspace',
      onSelectStandaloneTarget: vi.fn(),
      scratchWorkspaceRegistrationSupported: true,
      dynamicWorkspaceRegistrationSupported: false,
      workspaceMutationBusy: false,
      onCreateScratchWorkspace: vi.fn(),
      onOpenExistingWorkspace: vi.fn(),
    });

    expect(result.workspaces).toBe(WORKSPACES);
    expect(result.onSelectWorkspace).toBe(onSelectWorkspace);
    expect(result.scratchWorkspaceSupported).toBe(true);
  });

  it('strips workspaces and callbacks when workspace selection is disabled', () => {
    const result = composerWorkspaceSelectorProps({
      enabled: false,
      workspaceActionVisible: true,
      workspaces: WORKSPACES,
      menuItems: undefined,
      hasManagedProvider: false,
      workspaceContextActive: false,
      hasSession: true,
      sessionWorkspaceCwd: undefined,
      ordinaryWorkspaces: [],
      selectedWorkspaceCwd: undefined,
      onSelectWorkspace: vi.fn(),
      onSelectHostedWorkspace: vi.fn(),
      standaloneSessionsSupported: true,
      lockedWorkspaceCwd: undefined,
      sessionContextKind: 'standalone',
      onSelectStandaloneTarget: vi.fn(),
      scratchWorkspaceRegistrationSupported: true,
      dynamicWorkspaceRegistrationSupported: true,
      workspaceMutationBusy: false,
      onCreateScratchWorkspace: vi.fn(),
      onOpenExistingWorkspace: vi.fn(),
    });

    expect(result.workspaces).toBeUndefined();
    expect(result.onSelectWorkspace).toBeUndefined();
    expect(result.workspaceSelectionDisabled).toBe(true);
  });
});

describe('resolveComposerWorkspaceTarget', () => {
  const workspaces = [
    { cwd: '/repo/primary', primary: true, trusted: true },
    { cwd: '/repo/secondary', primary: false, trusted: true },
  ];

  it('treats the primary cwd and an omitted primary as the same target', () => {
    expect(
      resolveComposerWorkspaceTarget('/repo/primary', undefined, workspaces),
    ).toEqual({
      targetCwd: '/repo/primary',
      sameTarget: true,
    });
    expect(
      resolveComposerWorkspaceTarget(undefined, '/repo/primary', workspaces),
    ).toEqual({
      targetCwd: '/repo/primary',
      sameTarget: true,
    });
  });

  it('distinguishes secondary workspace targets', () => {
    expect(
      resolveComposerWorkspaceTarget(
        '/repo/primary',
        '/repo/secondary',
        workspaces,
      ),
    ).toEqual({
      targetCwd: '/repo/secondary',
      sameTarget: false,
    });
    expect(
      resolveComposerWorkspaceTarget(
        '/repo/secondary',
        '/repo/secondary',
        workspaces,
      ),
    ).toEqual({
      targetCwd: '/repo/secondary',
      sameTarget: true,
    });
  });
});
