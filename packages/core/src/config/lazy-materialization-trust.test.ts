/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from './config.js';
import {
  configureLazyMaterializationPathTrust,
  isLazyMaterializationPathTrusted,
  setLazyMaterializationPathTrust,
} from './lazy-materialization-trust.js';

describe('lazy materialization path trust', () => {
  it('allows paths unless a folder-trust checker rejects them', () => {
    const config = {} as Config;
    expect(isLazyMaterializationPathTrusted(config, '/anywhere')).toBe(true);

    setLazyMaterializationPathTrust(
      config,
      (candidate) => candidate === '/trusted',
    );
    expect(isLazyMaterializationPathTrusted(config, '/trusted')).toBe(true);
    expect(isLazyMaterializationPathTrusted(config, '/untrusted')).toBe(false);

    const derived = Object.create(config) as Config;
    expect(isLazyMaterializationPathTrusted(derived, '/trusted')).toBe(true);
    expect(isLazyMaterializationPathTrusted(derived, '/untrusted')).toBe(false);
  });

  it('installs the checker only when folder trust is enabled', () => {
    const disabled = {} as Config;
    configureLazyMaterializationPathTrust(disabled, false, () => ({
      isPathTrusted: () => false,
    }));
    expect(isLazyMaterializationPathTrusted(disabled, '/anywhere')).toBe(true);

    const enabled = {} as Config;
    configureLazyMaterializationPathTrust(enabled, true, () => ({
      isPathTrusted: (candidate) => candidate === '/trusted',
    }));
    expect(isLazyMaterializationPathTrusted(enabled, '/trusted')).toBe(true);
    expect(isLazyMaterializationPathTrusted(enabled, '/untrusted')).toBe(false);
  });
});
