import type {
  WorkspaceSelectorMenuItems,
  WorkspaceSelectorOption,
} from './components/WorkspaceSelector';

export interface ComposerWorkspaceSelectorInput {
  enabled: boolean;
  workspaces: WorkspaceSelectorOption[] | undefined;
  menuItems: WorkspaceSelectorMenuItems;
  hasManagedProvider: boolean;
  workspaceContextActive: boolean;
  hasSession: boolean;
  sessionWorkspaceCwd: string | undefined;
  ordinaryWorkspaces: readonly { cwd: string; primary: boolean }[];
  selectedWorkspaceCwd: string | undefined;
  sessionContextKind: string | undefined;
  standaloneSessionsSupported: boolean;
  lockedWorkspaceCwd: string | undefined;
  scratchWorkspaceRegistrationSupported: boolean;
  dynamicWorkspaceRegistrationSupported: boolean;
  workspaceMutationBusy: boolean;
  onSelectWorkspace: (cwd: string | undefined) => void;
  onSelectHostedWorkspace: (
    hostOrigin: string,
    cwd: string | undefined,
  ) => void;
  onSelectStandaloneTarget: () => void;
  onCreateScratchWorkspace: () => void;
  onOpenExistingWorkspace: () => void;
}

/**
 * The composer picker and the narrow mobile header render the same workspace
 * selector, so both consume this one prop bundle.
 */
export function composerWorkspaceSelectorProps(
  input: ComposerWorkspaceSelectorInput,
) {
  const { enabled } = input;
  return {
    workspaces: enabled ? input.workspaces : undefined,
    workspaceSelectorAlwaysVisible: input.hasManagedProvider && enabled,
    workspaceMenuItems: input.menuItems,
    selectedWorkspaceCwd: input.workspaceContextActive
      ? input.hasSession
        ? input.ordinaryWorkspaces.find(
            (entry) =>
              entry.cwd === input.sessionWorkspaceCwd && !entry.primary,
          )?.cwd
        : input.selectedWorkspaceCwd
      : undefined,
    workspaceSelectionDisabled: !enabled,
    onSelectWorkspace: enabled ? input.onSelectWorkspace : undefined,
    onSelectHostedWorkspace: enabled
      ? input.onSelectHostedWorkspace
      : undefined,
    standaloneTargetSupported:
      enabled && input.standaloneSessionsSupported && !input.lockedWorkspaceCwd,
    selectedStandaloneTarget: input.sessionContextKind === 'standalone',
    onSelectStandaloneTarget: enabled
      ? input.onSelectStandaloneTarget
      : undefined,
    scratchWorkspaceSupported:
      enabled && input.scratchWorkspaceRegistrationSupported,
    existingFolderWorkspaceSupported:
      enabled && input.dynamicWorkspaceRegistrationSupported,
    workspaceMutationBusy: input.workspaceMutationBusy,
    onCreateScratchWorkspace: enabled
      ? input.onCreateScratchWorkspace
      : undefined,
    onOpenExistingWorkspace: enabled
      ? input.onOpenExistingWorkspace
      : undefined,
  };
}
