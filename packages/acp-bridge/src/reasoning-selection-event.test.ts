/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { publishReasoningSelectionPersisted } from './reasoning-selection-event.js';

describe('publishReasoningSelectionPersisted', () => {
  it('suppresses workspace broadcasts for standalone sessions', () => {
    const publish = vi.fn();

    publishReasoningSelectionPersisted(
      { sourceType: 'standalone' },
      'user',
      'model.preferences',
      'client-1',
      publish,
    );

    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes settings_changed with key, scope, and originator for ordinary sessions', () => {
    const publish = vi.fn();

    publishReasoningSelectionPersisted(
      { sourceType: 'default' },
      'workspace',
      'model.reasoningEffort',
      'client-1',
      publish,
    );

    expect(publish).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: {
        key: 'model.reasoningEffort',
        value: undefined,
        scope: 'workspace',
      },
      originatorClientId: 'client-1',
    });
  });
});
