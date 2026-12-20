/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';

export const PROCESS_INSTANCE_ID = randomUUID();

export function getTelemetryProcessInstanceId(): string {
  return PROCESS_INSTANCE_ID;
}
