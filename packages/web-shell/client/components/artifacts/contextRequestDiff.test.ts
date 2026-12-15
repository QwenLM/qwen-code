/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSafeModelRequestSnapshot } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  diffSafeRequests,
  filterRequestDiffItems,
  locateChangedItemIndices,
} from './contextRequestDiff';

function makeRequest(
  seq: number,
  entries: DaemonSafeModelRequestSnapshot['entries'],
  promptTokens?: number,
): DaemonSafeModelRequestSnapshot {
  return {
    seq,
    timestamp: 1_700_000_000_000 + seq * 1000,
    promptId: `p-${seq}`,
    model: 'qwen-coder',
    protocol: 'openai',
    outcome: 'success',
    ...(promptTokens !== undefined
      ? { reportedUsage: { promptTokens, cachedTokens: 100 } }
      : {}),
    estimatedTotalTokens: entries.reduce(
      (sum, e) => sum + e.estimatedTokens,
      0,
    ),
    totalEntryCount: entries.length,
    omittedEntryCount: entries.filter((e) => e.visibility !== 'safe_excerpt')
      .length,
    redactedEntryCount: entries.filter((e) => e.redacted).length,
    entriesTruncated: false,
    entries,
  };
}

describe('diffSafeRequests', () => {
  it('identifies unchanged prefix, added entries, modified fixed slots, and token delta', () => {
    const req1 = makeRequest(
      1,
      [
        {
          order: 1,
          kind: 'system_instruction',
          role: 'system',
          visibility: 'omitted',
          omittedReason: 'internal_instruction',
          estimatedTokens: 500,
          fingerprint: 'sys-v1',
        },
        {
          order: 2,
          kind: 'tool_declarations',
          role: 'system',
          visibility: 'metadata_only',
          toolCount: 2,
          toolNames: ['read_file', 'edit'],
          estimatedTokens: 300,
          fingerprint: 'tools-v1',
        },
        {
          order: 3,
          kind: 'user_message',
          role: 'user',
          visibility: 'safe_excerpt',
          excerpt: 'Hello',
          estimatedTokens: 5,
          fingerprint: 'u-1',
        },
      ],
      805,
    );

    const req2 = makeRequest(
      2,
      [
        {
          order: 1,
          kind: 'system_instruction',
          role: 'system',
          visibility: 'omitted',
          omittedReason: 'internal_instruction',
          estimatedTokens: 500,
          fingerprint: 'sys-v1',
        },
        {
          order: 2,
          kind: 'tool_declarations',
          role: 'system',
          visibility: 'metadata_only',
          toolCount: 3,
          toolNames: ['read_file', 'edit', 'glob'],
          estimatedTokens: 450,
          fingerprint: 'tools-v2',
        },
        {
          order: 3,
          kind: 'user_message',
          role: 'user',
          visibility: 'safe_excerpt',
          excerpt: 'Hello',
          estimatedTokens: 5,
          fingerprint: 'u-1',
        },
        {
          order: 4,
          kind: 'assistant_message',
          role: 'assistant',
          visibility: 'safe_excerpt',
          excerpt: 'Hi there!',
          estimatedTokens: 10,
          fingerprint: 'a-1',
        },
      ],
      1050,
    );

    const diff = diffSafeRequests(req1, req2);
    expect(diff.summary).toEqual({
      addedCount: 1,
      removedCount: 0,
      modifiedCount: 1,
      unchangedCount: 2,
      promptTokensDelta: 245,
      cachedTokensDelta: 0,
      estimatedTokensDelta: 160,
    });
    expect(diff.items.map((i) => i.change)).toEqual([
      'unchanged',
      'modified',
      'unchanged',
      'added',
    ]);
    expect(locateChangedItemIndices(diff.items)).toEqual([1, 3]);
    expect(filterRequestDiffItems(diff.items, 'added')).toHaveLength(1);
    expect(filterRequestDiffItems(diff.items, 'changed')).toHaveLength(2);
  });

  it('pinpoints removed older entries, added compaction summary, and preserved tail after compression', () => {
    const before = makeRequest(
      2,
      [
        {
          order: 1,
          kind: 'user_message',
          role: 'user',
          visibility: 'safe_excerpt',
          excerpt: 'Turn 1',
          estimatedTokens: 100,
          fingerprint: 'u-1',
        },
        {
          order: 2,
          kind: 'tool_result',
          role: 'tool',
          visibility: 'metadata_only',
          omittedReason: 'raw_tool_payload',
          toolName: 'read_file',
          toolOutcome: 'ok',
          estimatedTokens: 4000,
          fingerprint: 'tr-1',
        },
        {
          order: 3,
          kind: 'user_message',
          role: 'user',
          visibility: 'safe_excerpt',
          excerpt: 'Recent tail question',
          estimatedTokens: 20,
          fingerprint: 'u-tail',
        },
      ],
      12_000,
    );

    const after = makeRequest(
      3,
      [
        {
          order: 1,
          kind: 'compaction_summary',
          role: 'user',
          visibility: 'metadata_only',
          omittedReason: 'internal_instruction',
          estimatedTokens: 600,
          fingerprint: 'sum-1',
        },
        {
          order: 2,
          kind: 'user_message',
          role: 'user',
          visibility: 'safe_excerpt',
          excerpt: 'Recent tail question',
          estimatedTokens: 20,
          fingerprint: 'u-tail',
        },
        {
          order: 3,
          kind: 'user_message',
          role: 'user',
          visibility: 'safe_excerpt',
          excerpt: 'After compression turn',
          estimatedTokens: 15,
          fingerprint: 'u-post',
        },
      ],
      3_200,
    );

    const diff = diffSafeRequests(before, after);
    expect(diff.summary.removedCount).toBe(2);
    expect(diff.summary.addedCount).toBe(2);
    expect(diff.summary.unchangedCount).toBe(1);
    expect(diff.summary.promptTokensDelta).toBe(-8_800);
    expect(
      filterRequestDiffItems(diff.items, 'removed').map(
        (i) => i.beforeEntry?.fingerprint,
      ),
    ).toEqual(['u-1', 'tr-1']);
    expect(
      filterRequestDiffItems(diff.items, 'added').map(
        (i) => i.afterEntry?.kind,
      ),
    ).toEqual(['compaction_summary', 'user_message']);
  });
});
