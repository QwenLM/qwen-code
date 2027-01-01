/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type {
  ManagedDeliverableRecord,
  ManagedDeliverableRecordItem,
  ManagedDeliverableStoreClient,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { HostedDeliverablePublisher } from './hosted-deliverable-publisher.js';

describe('HostedDeliverablePublisher metadata batching', () => {
  it('batches consecutive metadata-only deliverables into one store request', async () => {
    const calls: Array<readonly ManagedDeliverableRecordItem[]> = [];
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        calls.push(req.deliverables);
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map(
            (item, index): ManagedDeliverableRecord => ({
              id: `deliv-${index + 1}`,
              revision: 1,
              storage: item.storage ?? 'external',
              content_status: 'none',
            }),
          ),
        };
      },
      async uploadDeliverableContent() {
        throw new Error('should not upload metadata-only deliverables');
      },
    };
    const publisher = new HostedDeliverablePublisher(store);
    await publisher.publish(
      {
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'report_tool',
        source: 'tool',
      },
      [
        {
          title: 'Dashboard A',
          storage: 'external',
          url: 'https://example.test/a',
        },
        {
          title: 'Table B',
          storage: 'managed',
          managedId: 'table:b',
        },
        {
          title: 'Dashboard C',
          storage: 'external',
          url: 'https://example.test/c',
        },
      ],
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.map((item) => item.title)).toEqual([
      'Dashboard A',
      'Table B',
      'Dashboard C',
    ]);
  });

  it('falls back per item if a batched metadata request fails', async () => {
    const calls: Array<readonly ManagedDeliverableRecordItem[]> = [];
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        calls.push(req.deliverables);
        if (req.deliverables.some((item) => item.title === 'Bad')) {
          throw new Error('rejected');
        }
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map(
            (item, index): ManagedDeliverableRecord => ({
              id: `deliv-${index + 1}`,
              revision: 1,
              storage: item.storage ?? 'external',
              content_status: 'none',
            }),
          ),
        };
      },
      async uploadDeliverableContent() {
        throw new Error('unexpected upload');
      },
    };
    const publisher = new HostedDeliverablePublisher(store);
    await publisher.publish(
      {
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'report_tool',
        source: 'tool',
      },
      [
        { title: 'Good 1', storage: 'external', url: 'https://example.test/1' },
        { title: 'Bad', storage: 'external', url: 'https://example.test/bad' },
        { title: 'Good 2', storage: 'external', url: 'https://example.test/2' },
      ],
    );
    expect(calls).toHaveLength(4);
    expect(calls[0]!).toHaveLength(3);
    expect(calls.slice(1).map((c) => c[0]!.title)).toEqual([
      'Good 1',
      'Bad',
      'Good 2',
    ]);
  });

  it('keeps updateOnly items ordered after preceding items that mark the same workspace path tracked', async () => {
    const calls: Array<readonly ManagedDeliverableRecordItem[]> = [];
    const trackedWorkspacePaths = new Set<string>();
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        calls.push(req.deliverables);
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map(
            (item, index): ManagedDeliverableRecord => ({
              id: `deliv-${index + 1}`,
              revision: 1,
              storage: item.storage ?? 'workspace',
              workspace_path: item.workspacePath,
              content_status: 'none',
            }),
          ),
        };
      },
      async uploadDeliverableContent() {
        throw new Error('unexpected upload');
      },
    };
    const publisher = new HostedDeliverablePublisher(
      store,
      undefined,
      undefined,
      {
        trackedWorkspacePaths,
        skipUpdateOnlyWhenUntracked: true,
      },
    );
    await publisher.publish(
      {
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'report_tool',
        source: 'tool',
      },
      [
        {
          title: 'Report',
          storage: 'workspace',
          workspacePath: 'out/report.md',
        },
        {
          title: 'Report Refresh',
          storage: 'workspace',
          workspacePath: 'out/report.md',
          updateOnly: true,
        },
      ],
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]![0]!.updateOnly).toBeUndefined();
    expect(calls[1]![0]!.updateOnly).toBe(true);
    expect(trackedWorkspacePaths.has('out/report.md')).toBe(true);
  });
});
