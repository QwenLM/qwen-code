/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  earlierFieldCandidates,
  hostedPostToolResponse,
} from './hosted-post-tool-response.js';

describe('hostedPostToolResponse', () => {
  it('populates llmContent and returnDisplay while preserving hosted fields', () => {
    expect(hostedPostToolResponse(undefined)).toBeUndefined();
    expect(
      hostedPostToolResponse({
        output: 'hello from tool',
        executionStatus: 'success',
        capture: { exitCode: 0, previewTruncated: false },
      }),
    ).toEqual({
      output: 'hello from tool',
      executionStatus: 'success',
      capture: { exitCode: 0, previewTruncated: false },
      llmContent: 'hello from tool',
      returnDisplay: '',
    });
  });

  it('builds PartListUnion llmContent when media parts are present', () => {
    const media = [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }];
    expect(hostedPostToolResponse({ output: 'caption' }, media)).toEqual({
      output: 'caption',
      llmContent: [{ text: 'caption' }, ...media],
      returnDisplay: '',
    });
    expect(hostedPostToolResponse({ output: '' }, media)).toEqual({
      output: '',
      llmContent: media,
      returnDisplay: '',
    });
  });

  it('derives llmContent from command preprocessing responseParts', () => {
    expect(
      hostedPostToolResponse({
        executionStatus: 'success',
        responseParts: [{ text: 'line1' }, { text: 'line2' }],
      }),
    ).toEqual({
      executionStatus: 'success',
      responseParts: [{ text: 'line1' }, { text: 'line2' }],
      llmContent: 'line1\nline2',
      returnDisplay: '',
    });
    expect(
      hostedPostToolResponse({
        executionStatus: 'success',
        responseParts: [],
      }),
    ).toEqual({
      executionStatus: 'success',
      responseParts: [],
      llmContent: '',
      returnDisplay: '',
    });
    const mixedParts = [
      { text: 'preview' },
      { inlineData: { mimeType: 'image/png', data: 'BBBB' } },
    ];
    expect(
      hostedPostToolResponse({
        executionStatus: 'success',
        responseParts: mixedParts,
      }),
    ).toEqual({
      executionStatus: 'success',
      responseParts: mixedParts,
      llmContent: mixedParts,
      returnDisplay: '',
    });
  });

  it('preserves pre-populated llmContent and returnDisplay fields', () => {
    expect(
      hostedPostToolResponse({
        output: 'raw',
        llmContent: 'custom',
        returnDisplay: 'display',
      }),
    ).toEqual({
      output: 'raw',
      llmContent: 'custom',
      returnDisplay: 'display',
    });
  });

  it('normalizes earlierFieldCandidates for single and array inputs', () => {
    expect(earlierFieldCandidates(undefined)).toEqual([]);
    expect(earlierFieldCandidates({ a: 1 })).toEqual([{ a: 1 }]);
    expect(earlierFieldCandidates([{ a: 1 }, { b: 2 }])).toEqual([
      { a: 1 },
      { b: 2 },
    ]);
  });
});
