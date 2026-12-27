import type {
  WorkspaceSelectorMenuItems,
  WorkspaceSelectorOption,
} from './components/WorkspaceSelector';

export interface ComposerWorkspaceSelectorInput {
  enabled: boolean;
  /** Whether the host kept 'workspace' in composerToolbarActions. The header
   *  bar has no toolbar of its own, so it must honour the same removal. */
  workspaceActionVisible: boolean;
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

export function resolveComposerWorkspaceTarget(
  selectedWorkspaceCwd: string | undefined,
  workspaceCwd: string | undefined,
  workspaces: readonly {
    cwd: string;
    primary?: boolean;
    trusted?: boolean;
  }[],
): { targetCwd: string | undefined; sameTarget: boolean } {
  const primaryCwd = workspaces.find(
    (entry) => entry.primary && entry.trusted !== false,
  )?.cwd;
  const targetCwd = workspaceCwd ?? primaryCwd;
  const currentCwd =
    selectedWorkspaceCwd === undefined || selectedWorkspaceCwd === primaryCwd
      ? primaryCwd
      : selectedWorkspaceCwd;
  return { targetCwd, sameTarget: targetCwd === currentCwd };
}

/**
 * The composer picker and the narrow mobile header render the same workspace
 * selector, so both consume this one prop bundle.
 */
export function composerWorkspaceSelectorProps(
  input: ComposerWorkspaceSelectorInput,
) {
  const { enabled } = input;
  const showWorkspace = enabled && input.workspaceActionVisible;
  return {
    // Keep workspaces populated even when the host hides the 'workspace'
    // toolbar action: ChatEditor derives selectedWorkspace?.cwd for
    // BranchPickerPopover from this list, while gating onSelectWorkspace keeps
    // both the composer and mobile-header workspace switchers hidden.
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
    onSelectWorkspace: showWorkspace ? input.onSelectWorkspace : undefined,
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
