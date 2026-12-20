/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createTranscriptUsageUpdate } from '../../transcript-replay.js';

function metaOf(update: ReturnType<typeof createTranscriptUsageUpdate>) {
  return (update as { _meta?: Record<string, unknown> })._meta ?? {};
}

describe('createTranscriptUsageUpdate missing-side marker', () => {
  it('marks only the unreported side and keeps a measured zero unmarked', () => {
    const both = metaOf(createTranscriptUsageUpdate({ totalTokenCount: 75 }));
    expect(both['usageMissing']).toEqual(['input', 'output']);
    expect(both['usage']).toMatchObject({ inputTokens: 0, outputTokens: 0 });

    const noOutput = metaOf(
      createTranscriptUsageUpdate({ promptTokenCount: 1000 }),
    );
    expect(noOutput['usageMissing']).toEqual(['output']);

    const noInput = metaOf(
      createTranscriptUsageUpdate({ candidatesTokenCount: 7 }),
    );
    expect(noInput['usageMissing']).toEqual(['input']);

    const measuredZero = metaOf(
      createTranscriptUsageUpdate({
        promptTokenCount: 1000,
        candidatesTokenCount: 0,
      }),
    );
    expect(measuredZero['usageMissing']).toBeUndefined();
    expect(measuredZero['usage']).toMatchObject({ outputTokens: 0 });
  });

  it('swapping which count maps to which side would change the marker', () => {
    // Pins the producer's input/output mapping: prompt→input, candidates→output.
    const update = metaOf(createTranscriptUsageUpdate({ promptTokenCount: 5 }));
    expect(update['usageMissing']).toEqual(['output']);
    expect(update['usage']).toMatchObject({ inputTokens: 5, outputTokens: 0 });
  });
});
