import type { WebShellAssetProvider } from '../../customization';
import type { AssetSource } from '../../hooks/use-asset-reference';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

export function managedAssetSource(
  catalog: WebShellAssetProvider | undefined,
  owner: ManagedAgentProvider,
  session: ManagedAgentSessionSummary | undefined,
  workspaceId?: string,
): AssetSource | undefined {
  if (
    !catalog?.managedText ||
    !session?.runtimeReady ||
    !session.capabilities.canSend ||
    !session.capabilities.workspaceTurns ||
    session.workspace?.state !== 'ready' ||
    !session.workspace.workspaceId ||
    (workspaceId && workspaceId !== session.workspace.workspaceId)
  )
    return;
  const { workspace, worktree, sessionId } = session;
  if (
    worktree &&
    (worktree.state !== 'ready' ||
      worktree.sessionId !== sessionId ||
      worktree.workspaceId !== workspace.workspaceId ||
      worktree.cwdRelative !== workspace.cwdRelative)
  )
    return;
  return {
    catalog,
    owner,
    sessionId,
    workspaceId: workspace.workspaceId,
    revision: JSON.stringify([
      workspace.contextRevision,
      workspace.cwdRelative,
      worktree?.id,
      worktree?.revision,
    ]),
  };
}
