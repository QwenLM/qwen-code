/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isNativeDirectoryPickerAvailable } from './native-directory-picker.js';
import {
  isLocalPathOpenAvailable,
  isLocalTerminalAvailable,
} from './local-path-open.js';
import { isWorktreeArtifactReleaseSupported } from './routes/workspace-git-worktrees-artifact-release.js';

export type HostCapabilities = {
  nativeDirectoryPickerAvailable: boolean;
  localPathOpenAvailable: boolean;
  localTerminalOpenAvailable: boolean;
  worktreeArtifactReleaseAvailable?: boolean;
};

/**
 * These probes stat `/dev/console` (macOS) or scan `PATH` (Linux), so one
 * daemon run evaluates them once and shares the result between its bootstrap
 * and runtime apps instead of probing per app or per request.
 */
export function createHostCapabilitiesProbe(): () => HostCapabilities {
  let cached: HostCapabilities | undefined;
  return () =>
    (cached ??= {
      nativeDirectoryPickerAvailable: isNativeDirectoryPickerAvailable(),
      localPathOpenAvailable: isLocalPathOpenAvailable(),
      localTerminalOpenAvailable: isLocalTerminalAvailable(),
      worktreeArtifactReleaseAvailable: isWorktreeArtifactReleaseSupported(),
    });
}
