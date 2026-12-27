/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CoreToolCallStatus } from '../tool-executor/types.js';

export type SlashCommandSource =
  | 'typed'
  | 'menu'
  | 'suggestion'
  | 'programmatic';

export enum SlashCommandStatus {
  SUCCESS = CoreToolCallStatus.Success,
  ERROR = CoreToolCallStatus.Error,
  CANCELLED = 'cancelled',
}
