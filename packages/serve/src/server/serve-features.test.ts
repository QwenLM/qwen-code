/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ invalidateUpdateSettings: vi.fn() }));
vi.mock('../routes/daemon-update.js', () => ({
  invalidateDaemonUpdateSettingsCache: mocks.invalidateUpdateSettings,
}));

import { createServeFeatures } from './serve-features.js';

// Only the invalidation path is exercised here, so the capability inputs the
// advertisement path needs are left out.
const features = () =>
  createServeFeatures({} as Parameters<typeof createServeFeatures>[0]);

describe('serve features cache invalidation', () => {
  it('invalidates the daemon update settings cache', () => {
    features().invalidateServeFeaturesCache();
    expect(mocks.invalidateUpdateSettings).toHaveBeenCalledTimes(1);
  });
});
