/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function isWorktreeArtifactReleaseSupported(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'linux';
}
