import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import { GitModePopover, type SessionGitIntent } from './GitModePopover';
import {
  WorkspaceSelector,
  type WorkspaceSelectorMenuItems,
  type WorkspaceSelectorOption,
} from './WorkspaceSelector';
import styles from './MobileNewSessionHeaderContext.module.css';

/** Git slot inputs, assembled by the caller only when the header owns git. */
export interface MobileNewSessionHeaderGitContext {
  branch?: string;
  status?: DaemonWorkspaceGitStatus;
  intent?: SessionGitIntent;
  onIntentChange?: (intent: SessionGitIntent) => void;
  worktreeRoot?: string;
}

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
  git?: MobileNewSessionHeaderGitContext;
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
  git,
}: MobileNewSessionHeaderContextProps) {
  const showWorkspace = Boolean(workspaces && onSelectWorkspace);
  const showGitMode = Boolean(git?.branch && git.intent && git.onIntentChange);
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
      {git?.branch && git.intent && git.onIntentChange && (
        <span className={styles.gitSlot}>
          <GitModePopover
            branch={git.branch}
            status={git.status}
            showDetails={false}
            intent={git.intent}
            onIntentChange={git.onIntentChange}
            worktreeRoot={git.worktreeRoot}
          />
        </span>
      )}
    </div>
  );
}
