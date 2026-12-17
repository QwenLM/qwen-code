/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';

export type TelemetryOsType =
  | 'darwin'
  | 'linux'
  | 'windows'
  | 'android'
  | 'harmonyos'
  | 'unknown';

export function getTelemetryOsType(): TelemetryOsType {
  return normalizeTelemetryOsType(os.platform());
}

export function normalizeTelemetryOsType(
  platform: NodeJS.Platform | string | undefined,
): TelemetryOsType {
  switch (platform) {
    case 'darwin':
    case 'linux':
    case 'android':
      return platform;
    case 'openharmony':
    case 'ohos':
      return 'harmonyos';
    case 'win32':
    case 'windows':
      return 'windows';
    default:
      return 'unknown';
  }
}
