/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type SessionWorkspaceObservation =
  | { workspace_detection_status: 'success'; workspace_is_git: boolean }
  | { workspace_detection_status: 'timeout' | 'error' };
