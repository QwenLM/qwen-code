/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type HookTelemetryFailureKind =
  | 'spawn'
  | 'timeout'
  | 'cancelled'
  | 'schema'
  | 'nonzero_exit';
