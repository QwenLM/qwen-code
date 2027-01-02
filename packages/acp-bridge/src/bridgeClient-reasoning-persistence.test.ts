/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { publishReasoningSelectionPersistedFromUpdate } from './bridgeClient-reasoning-persistence.js';

describe('publishReasoningSelectionPersistedFromUpdate', () => {
  it('ignores non-config updates, unpersisted updates, and missing handlers', () => {
    const publish = vi.fn();
    const persistedMeta = {
      'qwenCode/reasoningSelectionPersisted': true,
    };

    publishReasoningSelectionPersistedFromUpdate(
      { sessionUpdate: 'agent_message_chunk', _meta: persistedMeta },
      's1',
      'c1',
      publish,
    );
    publishReasoningSelectionPersistedFromUpdate(
      { sessionUpdate: 'config_option_update' },
      's1',
      'c1',
      publish,
    );
    publishReasoningSelectionPersistedFromUpdate(
      { sessionUpdate: 'config_option_update', _meta: persistedMeta },
      's1',
      'c1',
      undefined,
    );

    expect(publish).not.toHaveBeenCalled();
  });

  it('forwards workspace scope and the legacy key with the originator', () => {
    const publish = vi.fn();

    publishReasoningSelectionPersistedFromUpdate(
      {
        sessionUpdate: 'config_option_update',
        _meta: {
          'qwenCode/reasoningSelectionPersisted': true,
          'qwenCode/reasoningSelectionPersistedScope': 'workspace',
          'qwenCode/reasoningSelectionPersistedKey': 'model.reasoningEffort',
        },
      },
      'session-1',
      'client-7',
      publish,
    );

    expect(publish).toHaveBeenCalledWith(
      'session-1',
      'workspace',
      'model.reasoningEffort',
      'client-7',
    );
  });

  it('defaults to user scope and the model.preferences key', () => {
    const publish = vi.fn();

    publishReasoningSelectionPersistedFromUpdate(
      {
        sessionUpdate: 'config_option_update',
        _meta: { 'qwenCode/reasoningSelectionPersisted': true },
      },
      'session-1',
      undefined,
      publish,
    );

    expect(publish).toHaveBeenCalledWith(
      'session-1',
      'user',
      'model.preferences',
      undefined,
    );
  });
});
