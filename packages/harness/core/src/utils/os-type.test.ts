/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getTelemetryOsType,
  normalizeTelemetryOsType,
} from './os-type.js';

describe('telemetry platform normalization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['darwin', 'darwin'],
    ['linux', 'linux'],
    ['android', 'android'],
    ['openharmony', 'harmonyos'],
    ['ohos', 'harmonyos'],
    ['win32', 'windows'],
    ['windows', 'windows'],
    ['freebsd', 'unknown'],
    [undefined, 'unknown'],
  ] as const)('normalizes %s to %s', (platform, normalized) => {
    expect(normalizeTelemetryOsType(platform)).toBe(normalized);
  });

  it.each(['openharmony', 'ohos'] as const)(
    'recognizes the %s runtime platform',
    (platform) => {
      vi.spyOn(os, 'platform').mockReturnValue(platform as NodeJS.Platform);

      expect(getTelemetryOsType()).toBe('harmonyos');
    },
  );
});
