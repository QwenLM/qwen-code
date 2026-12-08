/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionOwnerSnapshot } from '@qwen-code/web-shell/daemon-react-sdk';
import type { ArtifactWorkspaceActions } from '../components/artifacts/artifact-workspace-target.js';
import { formatError } from './errorDetail.js';

/**
 * Stats a workspace file and invokes `onOpen` only when it is a regular file
 * and the captured session owner is still current. A directory or a deleted
 * file never reaches `onOpen`; a stat failure surfaces through `onFailure`
 * unless `silentUnavailable` is set. When the artifact workspace cannot be
 * stat'd (different cwd or no stat actions), it opens directly (#10585 R3-14).
 */
export function statWorkspaceFile(options: {
  statActions: Pick<ArtifactWorkspaceActions, 'stat'> | undefined;
  workspacePath: string;
  workspaceCwd: string | undefined;
  artifactWorkspaceCwd: string | undefined;
  captureOwner: () => DaemonSessionOwnerSnapshot;
  silentUnavailable: boolean;
  onOpen: (workspacePath: string) => void;
  onFailure: (message: string) => void;
  failureMessage: string;
}): void {
  if (
    options.artifactWorkspaceCwd !== options.workspaceCwd ||
    !options.statActions
  ) {
    options.onOpen(options.workspacePath);
    return;
  }
  const owner = options.captureOwner();
  void options.statActions
    .stat(options.workspacePath)
    .then((stat) => {
      if (!owner.isCurrent() || stat.type !== 'file') return;
      options.onOpen(options.workspacePath);
    })
    .catch((error: unknown) => {
      if (!owner.isCurrent()) return;
      if (!options.silentUnavailable) {
        options.onFailure(formatError(error, options.failureMessage));
      }
    });
}
