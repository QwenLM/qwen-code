/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deferTextAttachments,
  TEXT_ATTACHMENT_METADATA,
} from './text-attachment-context.js';
import { estimateContentTokens } from './tokenEstimation.js';

describe('deferTextAttachments', () => {
  it.each([
    undefined,
    null,
    {},
    { uri: 'attachment:///a.txt' },
    {
      uri: 'attachment:///a.txt',
      absolutePath: 'relative.txt',
    },
  ])('keeps text without a usable stored reference: %j', (metadata) => {
    const content: Content = {
      role: 'user',
      parts: [
        {
          text: 'original'.repeat(1000),
          partMetadata: { [TEXT_ATTACHMENT_METADATA]: metadata },
        },
      ],
    };
    const estimate = vi.fn(() => 10_000);
    expect(deferTextAttachments(content, 100, estimate)).toBe(content);
    expect(estimate).not.toHaveBeenCalled();
  });

  it('preserves caller-owned content and other metadata when deferring', () => {
    const absolutePath = join(tmpdir(), 'notes 中文.txt');
    const content: Content = {
      role: 'user',
      parts: [
        {
          text: '原文'.repeat(2000),
          partMetadata: {
            [TEXT_ATTACHMENT_METADATA]: {
              uri: 'attachment:///notes.txt',
              absolutePath,
            },
            unrelated: true,
          },
        },
        { text: 'find the relevant line' },
      ],
    };
    const original = structuredClone(content);
    const result = deferTextAttachments(content, 2000, (pending) =>
      estimateContentTokens([pending]),
    );
    expect(content).toEqual(original);
    expect(result.parts?.[0].text).toContain(JSON.stringify(absolutePath));
    expect(result.parts?.[0].text).not.toContain('原文');
    expect(result.parts?.[0].partMetadata).toEqual({ unrelated: true });
    expect(result.parts?.[1]).toBe(content.parts?.[1]);
    expect(deferTextAttachments(result, 100, () => 10_000)).toBe(result);
  });
});
