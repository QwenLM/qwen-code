/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { mergePersistedArtifactPanelTabs } from './artifactUtils';

type Tab = { id: string; value?: string };

describe('mergePersistedArtifactPanelTabs', () => {
  it('lets live tabs override retained tabs while preserving retained-only ids', () => {
    expect(
      mergePersistedArtifactPanelTabs<Tab>(
        [{ id: 'a', value: 'live' }],
        [
          { id: 'a', value: 'retained' },
          { id: 'b', value: 'kept' },
        ],
      ),
    ).toEqual([
      { id: 'a', value: 'live' },
      { id: 'b', value: 'kept' },
    ]);
  });

  it('drops previousOrder ids that exist in neither input', () => {
    expect(
      mergePersistedArtifactPanelTabs<Tab>(
        [{ id: 'a' }],
        [{ id: 'b' }],
        [{ id: 'a' }, { id: 'gone' }, { id: 'b' }],
      ),
    ).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('appends ids absent from previousOrder after ordered survivors', () => {
    expect(
      mergePersistedArtifactPanelTabs<Tab>(
        [{ id: 'a' }, { id: 'c' }],
        [{ id: 'b' }],
        [{ id: 'b' }, { id: 'a' }],
      ),
    ).toEqual([{ id: 'b' }, { id: 'a' }, { id: 'c' }]);
  });

  it('falls back to retained tab order when previousOrder is omitted', () => {
    expect(
      mergePersistedArtifactPanelTabs<Tab>(
        [{ id: 'a' }, { id: 'c' }],
        [{ id: 'b' }, { id: 'd' }],
      ),
    ).toEqual([{ id: 'b' }, { id: 'd' }, { id: 'a' }, { id: 'c' }]);
  });
});
