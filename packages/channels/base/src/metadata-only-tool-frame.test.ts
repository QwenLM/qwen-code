/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isMetadataOnlyToolFrame } from './metadata-only-tool-frame.js';

describe('isMetadataOnlyToolFrame', () => {
  it('treats a metadata-only lifecycle or approval frame as metadata-only', () => {
    expect(
      isMetadataOnlyToolFrame({
        _meta: { toolLifecycle: { v: 1, phase: 'started' } },
      }),
    ).toBe(true);
    expect(
      isMetadataOnlyToolFrame({
        _meta: {
          autoApproval: {
            id: '2f000000-0000-4000-8000-000000000004',
            source: 'policy',
            result: 'approved',
            stages: [],
          },
        },
      }),
    ).toBe(true);
  });

  it.each([
    ['status', { status: 'completed' }],
    ['content', { content: [] }],
    ['title', { title: 'Shell' }],
    ['kind', { kind: 'execute' }],
    ['rawInput', { rawInput: { command: 'pwd' } }],
    ['rawOutput', { rawOutput: 'ok' }],
  ])('keeps a frame carrying %s as a regular frame', (_field, payload) => {
    expect(
      isMetadataOnlyToolFrame({
        _meta: {
          autoApproval: {
            id: '2f000000-0000-4000-8000-000000000004',
            source: 'policy',
            result: 'approved',
            stages: [],
          },
        },
        ...payload,
      }),
    ).toBe(false);
  });

  it('does not treat a frame without a lifecycle or approval marker as metadata-only', () => {
    expect(isMetadataOnlyToolFrame({ _meta: { timestamp: 1 } })).toBe(false);
    expect(isMetadataOnlyToolFrame({})).toBe(false);
  });
});
