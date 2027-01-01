export type WebShellSidebarSessionActionItem =
  | 'copyLink'
  | 'details'
  | 'rename'
  | 'branch'
  | 'forkToManaged'
  | 'bindPr'
  | 'group'
  | 'export'
  | 'delete'
  | 'pin'
  | 'split'
  | 'archive'
  | 'move';

/** Subset of action items that have working inline (hover-button) handlers. */
export type WebShellSidebarSessionInlineActionItem =
  | 'pin'
  | 'rename'
  | 'export'
  | 'delete';

export interface WebShellSidebarSessionActionsOptions {
  /** Return an opener only if the host recognizes this verified destination. */
  getTransferredSessionOpener?: (target: {
    linkName: string;
    receiverId: string;
    workspaceId: string;
    sessionId: string;
  }) => (() => void) | undefined;
  /** Session action items to show. Defaults to all. */
  items?: readonly WebShellSidebarSessionActionItem[];
  /**
   * Which items appear as inline buttons on standard session rows (on hover).
   * Defaults to none so titles keep the available width. Coarse-pointer
   * devices always keep these actions in the dropdown instead.
   * archive stays in the dropdown so a stray click on the hover slot cannot
   * archive a session.
   * Only items that also pass their built-in visibility condition are rendered.
   * Only items with working inline handlers are accepted
   * (details/branch/group/archive/split are dropdown-only).
   * Recent sessions use dedicated Pin and Archive buttons instead of this
   * layout; the items policy still controls whether those actions are enabled.
   * Archived rows use Export and Restore inline, independently of this option.
   */
  inlineItems?: readonly WebShellSidebarSessionInlineActionItem[];
}

export const DEFAULT_SESSION_ACTION_ITEMS: readonly WebShellSidebarSessionActionItem[] =
  [
    'details',
    'copyLink',
    'rename',
    'branch',
    'forkToManaged',
    'bindPr',
    'group',
    'export',
    'delete',
    'pin',
    'archive',
    'split',
    'move',
  ];

export const DEFAULT_INLINE_ACTION_ITEMS: readonly WebShellSidebarSessionInlineActionItem[] =
  [];

export interface ForkToManagedSessionTarget {
  sessionId: string;
  workspaceCwd: string;
  displayName?: string;
  archiveState?: 'active' | 'archived';
}

export function buildForkToManagedAction(
  session: { sessionId: string; displayName?: string },
  scope: { cwd?: string },
  flags: {
    standalone: boolean;
    isLiveSession: boolean;
    trusted: boolean;
    busy: boolean;
    allowed: boolean;
    label: string;
  },
  onFork?: (target: ForkToManagedSessionTarget) => void,
) {
  if (
    flags.standalone ||
    flags.isLiveSession ||
    !flags.trusted ||
    !scope.cwd ||
    !onFork ||
    !flags.allowed
  ) {
    return undefined;
  }
  const workspaceCwd = scope.cwd;
  return {
    id: 'forkToManaged' as const,
    label: flags.label,
    disabled: flags.busy,
    opensDialog: true,
    onSelect: () =>
      onFork({
        sessionId: session.sessionId,
        workspaceCwd,
        displayName: session.displayName,
        archiveState: 'active',
      }),
  };
}
