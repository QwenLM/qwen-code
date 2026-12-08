/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { statWorkspaceFile } from './workspace-file-guard.js';
import type { ArtifactWorkspaceActions } from '../components/artifacts/artifact-workspace-target.js';
import type { DaemonFileStat } from '@qwen-code/web-shell/daemon-react-sdk';

type Stat = ArtifactWorkspaceActions['stat'];
type StatActions = Pick<ArtifactWorkspaceActions, 'stat'>;

const workspacePath = '/workspace/notes.md';

function statActions(stat: Stat): StatActions {
  return { stat };
}

function fileStat(type: 'file' | 'directory'): DaemonFileStat {
  return {
    kind: 'stat',
    path: workspacePath,
    type,
    sizeBytes: 0,
    modifiedMs: 0,
  };
}

function owner(isCurrent = true) {
  return { isCurrent: () => isCurrent };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function options(overrides: {
  statActions?: StatActions;
  workspacePath?: string;
  workspaceCwd?: string;
  captureOwner?: () => { isCurrent(): boolean };
  artifactWorkspaceCwd?: string;
  silentUnavailable?: boolean;
  onOpen?: (path: string) => void;
  onFailure?: (message: string) => void;
}) {
  return {
    statActions: undefined as StatActions | undefined,
    workspacePath,
    workspaceCwd: '/workspace',
    artifactWorkspaceCwd: '/workspace',
    captureOwner: () => owner(),
    silentUnavailable: false,
    onOpen: vi.fn(),
    onFailure: vi.fn(),
    failureMessage: 'preview failed',
    ...overrides,
  };
}

describe('statWorkspaceFile', () => {
  it('opens directly when the artifact workspace targets a different cwd', async () => {
    const stat = vi.fn<Stat>();
    const onOpen = vi.fn();
    const onFailure = vi.fn();

    statWorkspaceFile(
      options({
        statActions: statActions(stat),
        artifactWorkspaceCwd: '/other',
        onOpen,
        onFailure,
      }),
    );

    await flush();
    expect(onOpen).toHaveBeenCalledWith(workspacePath);
    expect(stat).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('opens directly when there are no artifact stat actions', async () => {
    const onOpen = vi.fn();
    const onFailure = vi.fn();

    statWorkspaceFile(options({ statActions: undefined, onOpen, onFailure }));

    await flush();
    expect(onOpen).toHaveBeenCalledWith(workspacePath);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('opens a regular file after a successful stat', async () => {
    const stat = vi.fn<Stat>().mockResolvedValue(fileStat('file'));
    const onOpen = vi.fn();
    const onFailure = vi.fn();

    statWorkspaceFile(
      options({ statActions: statActions(stat), onOpen, onFailure }),
    );

    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith(workspacePath));
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('opens nothing for a directory', async () => {
    const stat = vi.fn<Stat>().mockResolvedValue(fileStat('directory'));
    const onOpen = vi.fn();
    const onFailure = vi.fn();

    statWorkspaceFile(
      options({ statActions: statActions(stat), onOpen, onFailure }),
    );

    await flush();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('toasts a stat failure when not silent', async () => {
    const stat = vi.fn<Stat>().mockRejectedValue(new Error('stat failed'));
    const onOpen = vi.fn();
    const onFailure = vi.fn();

    statWorkspaceFile(
      options({ statActions: statActions(stat), onOpen, onFailure }),
    );

    await vi.waitFor(() =>
      expect(onFailure).toHaveBeenCalledWith('stat failed'),
    );
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('stays silent on a stat failure when silentUnavailable is set', async () => {
    const stat = vi.fn<Stat>().mockRejectedValue(new Error('stat failed'));
    const onOpen = vi.fn();
    const onFailure = vi.fn();

    statWorkspaceFile(
      options({
        statActions: statActions(stat),
        silentUnavailable: true,
        onOpen,
        onFailure,
      }),
    );

    await flush();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('does not open when the captured owner is stale', async () => {
    const stat = vi.fn<Stat>().mockResolvedValue(fileStat('file'));
    const onOpen = vi.fn();
    const onFailure = vi.fn();

    statWorkspaceFile(
      options({
        statActions: statActions(stat),
        captureOwner: () => owner(false),
        onOpen,
        onFailure,
      }),
    );

    await flush();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('does not toast when the captured owner is stale after a failure', async () => {
    const stat = vi.fn<Stat>().mockRejectedValue(new Error('stat failed'));
    const onOpen = vi.fn();
    const onFailure = vi.fn();

    statWorkspaceFile(
      options({
        statActions: statActions(stat),
        captureOwner: () => owner(false),
        onOpen,
        onFailure,
      }),
    );

    await flush();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('guards cross-workspace paths when statActions target the resolved workspace', async () => {
    const resolvedPath = '/workspace-other/entry';
    const dirStat = vi.fn<Stat>().mockResolvedValue({
      ...fileStat('directory'),
      path: resolvedPath,
    });
    const onOpenDir = vi.fn();
    const onFailureDir = vi.fn();

    statWorkspaceFile(
      options({
        statActions: { stat: dirStat },
        workspacePath: resolvedPath,
        workspaceCwd: '/workspace-other',
        artifactWorkspaceCwd: '/workspace-other',
        onOpen: onOpenDir,
        onFailure: onFailureDir,
      }),
    );

    await flush();
    expect(dirStat).toHaveBeenCalledWith(resolvedPath);
    expect(onOpenDir).not.toHaveBeenCalled();
    expect(onFailureDir).not.toHaveBeenCalled();

    const filePath = '/workspace-other/notes.md';
    const regularStat = vi.fn<Stat>().mockResolvedValue({
      ...fileStat('file'),
      path: filePath,
    });
    const onOpenFile = vi.fn();
    const onFailureFile = vi.fn();

    statWorkspaceFile(
      options({
        statActions: { stat: regularStat },
        workspacePath: filePath,
        workspaceCwd: '/workspace-other',
        artifactWorkspaceCwd: '/workspace-other',
        onOpen: onOpenFile,
        onFailure: onFailureFile,
      }),
    );

    await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledWith(filePath));
    expect(regularStat).toHaveBeenCalledWith(filePath);
    expect(onFailureFile).not.toHaveBeenCalled();
  });
});
