/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type TaskTrigger =
  | 'user_prompt'
  | 'continuation'
  | 'scheduled'
  | 'subagent'
  | 'workflow'
  | 'unknown';
