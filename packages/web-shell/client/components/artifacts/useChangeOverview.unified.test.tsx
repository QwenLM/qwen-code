// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChangeOverview } from './useChangeOverview';

const mock = vi.hoisted(() => {
  const workspaceByCwd = vi.fn();
  const sessionStatus = vi.fn();
  const capabilities = {
    features: ['workspace_github_pr_files', 'workspace_git_log_exclude_refs'],
  };
  return {
    workspaceByCwd,
    sessionStatus,
    value: {
      client: {
        workspaceByCwd,
        sessionStatus,
      },
      capabilities,
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => mock.value,
}));

let output: ReturnType<typeof useChangeOverview>;
function Harness({
  cwd,
  session,
  enabled = true,
}: {
  cwd: string;
  session?: string;
  enabled?: boolean;
}) {
  output = useChangeOverview(cwd, session, enabled);
  return null;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mock.workspaceByCwd.mockReset();
  mock.sessionStatus.mockReset();
  mock.sessionStatus.mockResolvedValue({
    prs: [],
    branch: { name: 'feat', baseBranch: 'origin/main' },
    worktree: { path: '/work/wt' },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

async function settle() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('useChangeOverview unified panel extensions', () => {
  it('skips all fetches and stays idle when enabled is false', async () => {
    const ws = {
      workspaceGitDiff: vi.fn(),
      workspaceGitHubPullRequestFiles: vi.fn(),
      workspaceGitLog: vi.fn(),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);

    act(() => {
      root.render(<Harness cwd="/work" session="s1" enabled={false} />);
    });
    await settle();

    expect(output.loading).toBe(false);
    expect(output.units).toEqual([]);
    expect(output.gitCwd).toBeUndefined();
    expect(mock.sessionStatus).not.toHaveBeenCalled();
    expect(ws.workspaceGitDiff).not.toHaveBeenCalled();
  });

  it('exposes resolved worktree gitCwd, file metadata, and refreshGeneration', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue({
        available: true,
        filesCount: 2,
        linesAdded: 5,
        linesRemoved: 2,
        hiddenCount: 0,
        files: [
          {
            path: 'renamed.ts',
            oldPath: 'old.ts',
            added: 2,
            removed: 2,
            isBinary: false,
            isUntracked: false,
            isDeleted: false,
          },
          {
            path: 'added.ts',
            added: 3,
            removed: 0,
            isBinary: false,
            isUntracked: true,
            isDeleted: false,
          },
        ],
      }),
      workspaceGitHubPullRequestFiles: vi.fn(),
      workspaceGitLog: vi
        .fn()
        .mockResolvedValue({ available: true, entries: [], hasMore: false }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);

    act(() => {
      root.render(<Harness cwd="/work" session="s1" enabled />);
    });
    await settle();

    expect(output.gitCwd).toBe('/work/wt');
    expect(output.refreshGeneration).toBe(0);
    expect(output.units[0]?.files).toEqual([
      {
        path: 'renamed.ts',
        oldPath: 'old.ts',
        additions: 2,
        deletions: 2,
        isBinary: false,
      },
      {
        path: 'added.ts',
        additions: 3,
        deletions: 0,
        isBinary: false,
        isUntracked: true,
      },
    ]);

    act(() => {
      output.refresh();
    });
    await settle();
    expect(output.refreshGeneration).toBe(1);
    expect(ws.workspaceGitDiff).toHaveBeenCalledTimes(2);
  });
});
