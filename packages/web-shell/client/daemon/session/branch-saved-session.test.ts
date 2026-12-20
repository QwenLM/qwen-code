import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonBranchedSession,
  DaemonRestoredSession,
} from '@qwen-code/sdk/daemon';
import { branchSavedSession } from './branch-saved-session';

const workspaceCwd = '/project';
const source: DaemonRestoredSession = {
  sessionId: 'source',
  workspaceCwd,
  clientId: 'source-client',
  attached: true,
  state: {},
};
const branch: DaemonBranchedSession = {
  ...source,
  sessionId: 'branch',
  clientId: 'branch-client',
  displayName: 'Source (Branch)',
  forkedFrom: { sessionId: source.sessionId, displayName: 'Source' },
};

function createClient() {
  return {
    resumeSession: vi.fn(async () => source),
    branchSession: vi.fn(async () => branch),
    detachSession: vi.fn(async () => undefined),
  };
}

describe('branchSavedSession', () => {
  it('uses the temporary source attachment and releases the child after opening it', async () => {
    const client = createClient();
    await branchSavedSession(
      client,
      source.sessionId,
      workspaceCwd,
      async (result) => {
        expect(result).toBe(branch);
        expect(client.detachSession).toHaveBeenCalledExactlyOnceWith(
          source.sessionId,
          source.clientId,
        );
      },
    );
    expect(client.resumeSession).toHaveBeenCalledExactlyOnceWith(
      source.sessionId,
      { workspaceCwd },
    );
    expect(client.branchSession).toHaveBeenCalledExactlyOnceWith(
      source.sessionId,
      {},
      source.clientId,
    );
    expect(client.detachSession).toHaveBeenLastCalledWith(
      branch.sessionId,
      branch.clientId,
    );
  });

  it('releases the source when branching fails', async () => {
    const client = createClient();
    const onBranched = vi.fn();
    client.branchSession.mockRejectedValueOnce(new Error('Session is busy'));

    await expect(
      branchSavedSession(client, source.sessionId, workspaceCwd, onBranched),
    ).rejects.toThrow('Session is busy');
    expect(onBranched).not.toHaveBeenCalled();
    expect(client.detachSession).toHaveBeenCalledExactlyOnceWith(
      source.sessionId,
      source.clientId,
    );
  });

  it('releases the branch attachment when opening the published chat fails', async () => {
    const client = createClient();

    await expect(
      branchSavedSession(client, source.sessionId, workspaceCwd, async () => {
        throw new Error('Could not load branch');
      }),
    ).rejects.toThrow('Could not load branch');
    expect(client.detachSession.mock.calls).toEqual([
      [source.sessionId, source.clientId],
      [branch.sessionId, branch.clientId],
    ]);
  });

  it('rejects a resume response from the wrong workspace', async () => {
    const client = createClient();
    const onBranched = vi.fn();
    client.resumeSession.mockResolvedValueOnce({
      ...source,
      workspaceCwd: '/other',
    });

    await expect(
      branchSavedSession(client, source.sessionId, workspaceCwd, onBranched),
    ).rejects.toThrow('Could not attach');
    expect(client.branchSession).not.toHaveBeenCalled();
    expect(onBranched).not.toHaveBeenCalled();
    expect(client.detachSession).toHaveBeenCalledExactlyOnceWith(
      source.sessionId,
      source.clientId,
    );
  });
});
