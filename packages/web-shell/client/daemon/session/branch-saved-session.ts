import type {
  DaemonBranchedSession,
  DaemonClient,
} from '@qwen-code/sdk/daemon';

export async function branchSavedSession(
  client: Pick<
    DaemonClient,
    'resumeSession' | 'branchSession' | 'detachSession'
  >,
  sessionId: string,
  workspaceCwd: string,
  onBranched: (branch: DaemonBranchedSession) => Promise<void>,
): Promise<void> {
  const source = await client.resumeSession(sessionId, { workspaceCwd });
  let branch: DaemonBranchedSession;
  try {
    if (
      source.sessionId !== sessionId ||
      source.workspaceCwd !== workspaceCwd ||
      !source.clientId
    ) {
      throw new Error('Could not attach to the selected session.');
    }
    branch = await client.branchSession(sessionId, {}, source.clientId);
  } finally {
    void client
      .detachSession(source.sessionId, source.clientId)
      .catch(() => undefined);
  }

  try {
    await onBranched(branch);
  } finally {
    void client
      .detachSession(branch.sessionId, branch.clientId)
      .catch(() => undefined);
  }
}
