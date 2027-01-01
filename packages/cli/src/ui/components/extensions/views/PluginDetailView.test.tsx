/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import type { Extension } from '@qwen-code/qwen-code-core';
import { KeypressProvider } from '../../../contexts/KeypressContext.js';
import { PluginDetailView } from './PluginDetailView.js';

describe('PluginDetailView', () => {
  it('shows what the Mod of the extension does', () => {
    const { lastFrame } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <PluginDetailView
          extension={{ name: 'example', isActive: true } as Extension}
          scope="User"
          isFavorite={false}
          hasUpdateAvailable={false}
          modRows={[
            { label: 'Mod:', text: 'running' },
            { label: 'Failures:', text: '2 in this session', isProblem: true },
          ]}
          isFocused
          onAction={vi.fn()}
        />
      </KeypressProvider>,
    );
    expect(lastFrame()).toMatch(/Mod: +running/);
    expect(lastFrame()).toMatch(/Failures: +2 in this session/);
  });
});
