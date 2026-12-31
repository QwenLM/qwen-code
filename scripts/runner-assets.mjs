/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Runtime modules copied into both CLI distributions, outside the TS graph.
// Use repository-relative POSIX paths for Git, npm and archive manifests.
export const CLI_RUNNER_FILES = ['fleet.mjs', 'manager.mjs'];
export const CLI_RUNNER_DIST_PATHS = CLI_RUNNER_FILES.map(
  (file) => 'ephemeral-runner/' + file,
);
export const CLI_RUNNER_INPUT_PATHS = CLI_RUNNER_DIST_PATHS.map(
  (file) => 'scripts/ci/' + file,
);
