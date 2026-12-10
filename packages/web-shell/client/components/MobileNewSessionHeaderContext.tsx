import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import { GitModePopover, type SessionGitIntent } from './GitModePopover';
import {
  WorkspaceSelector,
  type WorkspaceSelectorMenuItems,
  type WorkspaceSelectorOption,
} from './WorkspaceSelector';
import styles from './MobileNewSessionHeaderContext.module.css';

export interface MobileNewSessionHeaderContextProps {
  workspaces?: WorkspaceSelectorOption[];
  selectedWorkspaceCwd?: string;
  workspaceSelectionDisabled?: boolean;
  workspaceMutationBusy?: boolean;
  workspaceSelectorAlwaysVisible?: boolean;
  workspaceMenuItems?: WorkspaceSelectorMenuItems;
  scratchWorkspaceSupported?: boolean;
  existingFolderWorkspaceSupported?: boolean;
  standaloneTargetSupported?: boolean;
  selectedStandaloneTarget?: boolean;
  onSelectWorkspace?: (cwd: string | undefined) => void;
  onSelectHostedWorkspace?: (
    hostOrigin: string,
    cwd: string | undefined,
  ) => void;
  onSelectStandaloneTarget?: () => void;
  onCreateScratchWorkspace?: () => void;
  onOpenExistingWorkspace?: () => void;
  gitBranch?: string;
  gitStatus?: DaemonWorkspaceGitStatus;
  gitModeIntent?: SessionGitIntent;
  onGitModeIntentChange?: (intent: SessionGitIntent) => void;
  gitWorktreeRoot?: string;
}

export function MobileNewSessionHeaderContext({
  workspaces,
  selectedWorkspaceCwd,
  workspaceSelectionDisabled,
  workspaceMutationBusy,
  workspaceSelectorAlwaysVisible,
  workspaceMenuItems,
  scratchWorkspaceSupported = false,
  existingFolderWorkspaceSupported = false,
  standaloneTargetSupported,
  selectedStandaloneTarget,
  onSelectWorkspace,
  onSelectHostedWorkspace,
  onSelectStandaloneTarget,
  onCreateScratchWorkspace,
  onOpenExistingWorkspace,
  gitBranch,
  gitStatus,
  gitModeIntent,
  onGitModeIntentChange,
  gitWorktreeRoot,
}: MobileNewSessionHeaderContextProps) {
  const showWorkspace = Boolean(workspaces && onSelectWorkspace);
  const showGitMode = Boolean(
    gitBranch && gitModeIntent && onGitModeIntentChange,
  );
  if (!showWorkspace && !showGitMode) return null;

  return (
    <div className={styles.bar} data-web-shell-mobile-empty-header-context>
      {showWorkspace && workspaces && onSelectWorkspace && (
        <WorkspaceSelector
          workspaces={workspaces}
          selectedWorkspaceCwd={selectedWorkspaceCwd}
          disabled={workspaceSelectionDisabled}
          busy={workspaceMutationBusy}
          alwaysVisible={workspaceSelectorAlwaysVisible}
          menuItems={workspaceMenuItems}
          scratchSupported={scratchWorkspaceSupported}
          existingFolderSupported={existingFolderWorkspaceSupported}
          standaloneSupported={standaloneTargetSupported}
          selectedStandalone={selectedStandaloneTarget}
          className={styles.workspaceBtn}
          contentSide="bottom"
          onSelectWorkspace={onSelectWorkspace}
          onSelectHostedWorkspace={onSelectHostedWorkspace}
          onSelectStandalone={onSelectStandaloneTarget}
          onCreateScratch={onCreateScratchWorkspace ?? (() => {})}
          onOpenExistingFolder={onOpenExistingWorkspace ?? (() => {})}
        />
      )}
      {showGitMode && gitBranch && gitModeIntent && onGitModeIntentChange && (
        <span className={styles.gitSlot}>
          <GitModePopover
            branch={gitBranch}
            status={gitStatus}
            showDetails={false}
            intent={gitModeIntent}
            onIntentChange={onGitModeIntentChange}
            worktreeRoot={gitWorktreeRoot}
          />
        </span>
      )}
    </div>
  );
}
