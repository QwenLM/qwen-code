/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { InvalidSessionMetadataError } from '@qwen-code/acp-bridge/bridgeErrors';
import { makeFakeBridge } from './create-sub-session-fakes.js';

describe('makeFakeBridge updateSessionMetadata fidelity', () => {
  it('stores overrides without mutating the input titles object', async () => {
    const titles = { s1: 'Initial' };
    const fake = makeFakeBridge({ titles });
    await fake.bridge.updateSessionMetadata('s1', { displayName: 'Updated' });
    expect(titles).toEqual({ s1: 'Initial' });
    expect(fake.bridge.getSessionSummary('s1').displayName).toBe('Updated');
  });

  it('rejects empty and oversized display names like the real bridge', () => {
    const fake = makeFakeBridge();
    expect(() =>
      fake.bridge.updateSessionMetadata('s1', { displayName: '   ' }),
    ).toThrow(InvalidSessionMetadataError);
    expect(() =>
      fake.bridge.updateSessionMetadata('s1', { displayName: 'x'.repeat(201) }),
    ).toThrow(InvalidSessionMetadataError);
    expect(fake.bridge.getSessionSummary('s1').displayName).toBeUndefined();
  });

  it('preserves titleSource on a same-name update and defaults changed names to manual', async () => {
    const bridge = makeFakeBridge().bridge;
    await bridge.updateSessionMetadata('s1', {
      displayName: 'Auto title',
      titleSource: 'auto',
    });
    await bridge.updateSessionMetadata('s1', { displayName: 'Auto title' });
    expect(bridge.getSessionSummary('s1').titleSource).toBe('auto');
    await bridge.updateSessionMetadata('s1', { displayName: 'Renamed' });
    expect(bridge.getSessionSummary('s1').titleSource).toBe('manual');
  });
});
