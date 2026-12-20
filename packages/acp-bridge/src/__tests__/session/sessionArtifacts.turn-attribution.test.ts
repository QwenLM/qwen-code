/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  promptIdContext,
  rebuildSessionArtifactSnapshot,
  stableSessionArtifactId,
  type SessionArtifactEventRecordPayload,
} from '@qwen-code/qwen-code-core';
import {
  SessionArtifactStore,
  SessionArtifactValidationError,
} from '../../sessionArtifacts.js';

vi.mock('@xterm/headless', () => ({
  Terminal: class Terminal {},
  default: { Terminal: class Terminal {} },
}));

describe('SessionArtifactStore turn attribution', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-artifacts-turn-'),
    );
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it('tracks explicit turnId and cross-turn actions without overwriting earlier turns, and filters by turnId/turnIds', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'sess-turns',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'report.md'), 'v1\n', 'utf8');

    // Turn 1: create workspace file via write_file with explicit turnId
    const turn1Create = await store.upsertMany([
      {
        title: 'report.md',
        workspacePath: 'report.md',
        source: 'tool',
        toolName: 'write_file',
        toolCallId: 'call-1',
        turnId: 'turn-1',
      },
    ]);
    expect(turn1Create.changes[0]?.artifact).toMatchObject({
      turnId: 'turn-1',
      revision: 1,
      toolCallId: 'call-1',
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-1',
          action: 'created',
          revision: 1,
          toolCallId: 'call-1',
          toolName: 'write_file',
          source: 'tool',
        }),
      ],
    });

    // Turn 1: explicit record_artifact refines title within the same turn -> stays 'created', revision 2
    const turn1Refine = await store.upsertMany([
      {
        title: 'Q1 Report',
        workspacePath: 'report.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-2',
        turnId: 'turn-1',
      },
    ]);
    expect(turn1Refine.changes[0]?.artifact).toMatchObject({
      title: 'Q1 Report',
      turnId: 'turn-1',
      revision: 2,
      toolCallId: 'call-2',
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-1',
          action: 'created',
          revision: 2,
          toolCallId: 'call-2',
          toolName: 'record_artifact',
        }),
      ],
    });

    // Turn 2: edit updates the same workspace file -> latest turnId/toolCallId advance while Turn 1 attribution stays intact
    await fs.writeFile(
      path.join(workspace, 'report.md'),
      'v2 updated\n',
      'utf8',
    );
    const turn2Edit = await store.upsertMany([
      {
        title: 'report.md',
        workspacePath: 'report.md',
        source: 'tool',
        toolName: 'edit',
        toolCallId: 'call-3',
        turnId: 'turn-2',
      },
    ]);
    expect(turn2Edit.changes[0]?.artifact).toMatchObject({
      title: 'Q1 Report',
      turnId: 'turn-2',
      revision: 3,
      toolCallId: 'call-3',
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-1',
          action: 'created',
          revision: 2,
          toolCallId: 'call-2',
        }),
        expect.objectContaining({
          turnId: 'turn-2',
          action: 'updated',
          revision: 3,
          toolCallId: 'call-3',
          toolName: 'edit',
        }),
      ],
    });

    // Managed artifact created in Turn 1, re-recorded unchanged in Turn 3 -> 'referenced' without bumping revision,
    // and idempotent replay in Turn 3 produces no spurious change.
    const managedCreate = await store.upsertMany([
      {
        title: 'Task #101',
        storage: 'managed',
        managedId: 'task-101',
        source: 'hook',
        hookEventName: 'PostToolUse',
        toolCallId: 'call-m1',
        turnId: 'turn-1',
      },
    ]);
    expect(managedCreate.changes[0]?.artifact?.revision).toBe(1);

    const managedRef = await store.upsertMany([
      {
        title: 'Task #101',
        storage: 'managed',
        managedId: 'task-101',
        source: 'hook',
        hookEventName: 'PostToolUse',
        toolCallId: 'call-m2',
        turnId: 'turn-3',
      },
    ]);
    expect(managedRef.changes).toHaveLength(1);
    expect(managedRef.changes[0]?.artifact).toMatchObject({
      turnId: 'turn-3',
      revision: 1,
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-1',
          action: 'created',
          revision: 1,
          toolCallId: 'call-m1',
        }),
        expect.objectContaining({
          turnId: 'turn-3',
          action: 'referenced',
          revision: 1,
          toolCallId: 'call-m2',
          hookEventName: 'PostToolUse',
        }),
      ],
    });

    const managedReplay = await store.upsertMany([
      {
        title: 'Task #101',
        storage: 'managed',
        managedId: 'task-101',
        source: 'hook',
        hookEventName: 'PostToolUse',
        toolCallId: 'call-m2',
        turnId: 'turn-3',
      },
    ]);
    expect(managedReplay.changes).toEqual([]);

    // Querying by Turn 1 returns BOTH artifacts (even though Turn 2 updated report.md and Turn 3 referenced task-101)
    const turn1List = await store.list({ turnId: 'turn-1' });
    expect(turn1List.artifacts.map((a) => a.title)).toEqual([
      'Q1 Report',
      'Task #101',
    ]);
    const turn2List = await store.list({ turnId: 'turn-2' });
    expect(turn2List.artifacts.map((a) => a.title)).toEqual(['Q1 Report']);
    const batchList = await store.list({ turnIds: ['turn-2', 'turn-3'] });
    expect(batchList.artifacts.map((a) => a.title)).toEqual([
      'Q1 Report',
      'Task #101',
    ]);
    const reRecorded = await store.upsertMany([
      {
        title: 'Q1 Report',
        workspacePath: 'report.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-4',
        turnId: 'turn-3',
      },
    ]);
    expect(reRecorded.changes[0]?.artifact).toMatchObject({
      turnId: 'turn-3',
      revision: 3,
      toolCallId: 'call-4',
      turnAttributions: expect.arrayContaining([
        expect.objectContaining({
          turnId: 'turn-3',
          action: 'referenced',
          revision: 3,
          toolCallId: 'call-4',
        }),
      ]),
    });
    const emptyList = await store.list({ turnId: 'turn-missing' });
    expect(emptyList.artifacts).toEqual([]);

    await expect(
      store.list({ turnId: 'bad\u0000turn' }),
    ).rejects.toBeInstanceOf(SessionArtifactValidationError);

    // Removal with explicit turnId records 'removed' turn attribution on the emitted change
    const reportId = turn1Create.changes[0]!.artifactId;
    const removed = await store.remove(reportId, { turnId: 'turn-4' });
    expect(removed.changes[0]?.artifact).toMatchObject({
      turnId: 'turn-4',
      revision: 4,
      turnAttributions: expect.arrayContaining([
        expect.objectContaining({ turnId: 'turn-1', action: 'created' }),
        expect.objectContaining({ turnId: 'turn-2', action: 'updated' }),
        expect.objectContaining({
          turnId: 'turn-4',
          action: 'removed',
          revision: 4,
        }),
      ]),
    });
  });

  it('never infers turnId from ambient promptIdContext and prevents delayed earlier-turn upserts from regressing latest turnId', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'sess-turn-isolation',
      workspaceCwd: workspace,
    });
    await fs.writeFile(path.join(workspace, 'summary.md'), 'v1\n', 'utf8');

    // While a foreground prompt ID is bound in ambient promptIdContext, an
    // unattributed write or remove must NOT inherit the foreground prompt ID.
    const unattributed = await promptIdContext.run('fg-prompt-1', () =>
      store.upsertMany([
        {
          title: 'Ambient Unattributed',
          storage: 'external_url',
          url: 'https://example.com/unattributed',
          source: 'client',
        },
      ]),
    );
    expect(unattributed.changes[0]?.artifact?.turnId).toBeUndefined();
    expect(unattributed.changes[0]?.artifact?.turnAttributions).toBeUndefined();

    const removedUnattributed = await promptIdContext.run('fg-prompt-1', () =>
      store.remove(unattributed.changes[0]!.artifactId),
    );
    expect(removedUnattributed.changes).toHaveLength(1);
    expect(removedUnattributed.changes[0]?.artifact?.turnId).toBeUndefined();

    // Explicit background turnId takes effect even while foreground promptIdContext is active.
    const bgCreate = await promptIdContext.run('fg-prompt-1', () =>
      store.upsertMany([
        {
          title: 'Summary',
          workspacePath: 'summary.md',
          source: 'tool',
          toolName: 'write_file',
          toolCallId: 'bg-call-1',
          turnId: 'bg-turn-1',
        },
      ]),
    );
    expect(bgCreate.changes[0]?.artifact?.turnId).toBe('bg-turn-1');

    // Turn 2 updates summary.md -> latest turnId advances to turn-2.
    await fs.writeFile(path.join(workspace, 'summary.md'), 'v2\n', 'utf8');
    const turn2 = await store.upsertMany([
      {
        title: 'Summary v2',
        workspacePath: 'summary.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-t2',
        turnId: 'turn-2',
      },
    ]);
    expect(turn2.changes[0]?.artifact?.turnId).toBe('turn-2');

    // A delayed upsert from already-attributed bg-turn-1 (both single and
    // batched) must NOT regress latest turnId back from turn-2 to bg-turn-1.
    await fs.writeFile(path.join(workspace, 'summary.md'), 'v2b\n', 'utf8');
    const delayed = await store.upsertMany([
      {
        title: 'Summary delayed',
        workspacePath: 'summary.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'bg-call-late',
        turnId: 'bg-turn-1',
      },
    ]);
    expect(delayed.changes[0]?.artifact?.turnId).toBe('turn-2');
    expect(delayed.changes[0]?.artifact?.turnAttributions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ turnId: 'bg-turn-1', action: 'created' }),
        expect.objectContaining({ turnId: 'turn-2', action: 'updated' }),
      ]),
    );

    // Same-batch merge where a later item repeats an earlier turn must keep the
    // newer turnId, preserve the creator as 'created', and mark non-mutating
    // subsequent turns as 'referenced'.
    const batch = await store.upsertMany([
      {
        title: 'Batch Link',
        storage: 'external_url',
        url: 'https://example.com/batch-link',
        source: 'client',
        turnId: 'turn-a',
      },
      {
        title: 'Batch Link',
        storage: 'external_url',
        url: 'https://example.com/batch-link',
        source: 'client',
        turnId: 'turn-b',
      },
      {
        title: 'Batch Link',
        storage: 'external_url',
        url: 'https://example.com/batch-link',
        source: 'client',
        turnId: 'turn-a',
      },
    ]);
    expect(batch.changes).toHaveLength(1);
    expect(batch.changes[0]?.artifact?.turnId).toBe('turn-b');
    expect(batch.changes[0]?.artifact?.revision).toBe(1);
    expect(batch.changes[0]?.artifact?.turnAttributions).toEqual([
      expect.objectContaining({
        turnId: 'turn-a',
        action: 'created',
        revision: 1,
      }),
      expect.objectContaining({
        turnId: 'turn-b',
        action: 'referenced',
        revision: 1,
      }),
    ]);
    expect(
      (await store.list({ turnId: 'turn-a' })).artifacts.map((a) => a.title),
    ).toContain('Batch Link');

    // Same-batch merge with a core field change marks the subsequent turn 'updated'.
    await fs.writeFile(path.join(workspace, 'batch-doc.md'), 'content\n');
    const mutatingBatch = await store.upsertMany([
      {
        title: 'Batch Doc v1',
        workspacePath: 'batch-doc.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-c',
        turnId: 'turn-c',
      },
      {
        title: 'Batch Doc v2',
        workspacePath: 'batch-doc.md',
        source: 'tool',
        toolName: 'record_artifact',
        toolCallId: 'call-d',
        turnId: 'turn-d',
      },
    ]);
    expect(mutatingBatch.changes[0]?.artifact?.turnId).toBe('turn-d');
    expect(mutatingBatch.changes[0]?.artifact?.turnAttributions).toEqual([
      expect.objectContaining({
        turnId: 'turn-c',
        action: 'created',
      }),
      expect.objectContaining({
        turnId: 'turn-d',
        action: 'updated',
      }),
    ]);

    // Strict client validation rejects invalid turnId explicitly (never silently drops).
    await expect(
      store.upsertMany(
        [
          {
            title: 'Invalid Turn',
            storage: 'external_url',
            url: 'https://example.com/invalid-turn',
            source: 'client',
            turnId: 'bad\u0000turn',
          },
        ],
        { validationStrict: true },
      ),
    ).rejects.toBeInstanceOf(SessionArtifactValidationError);
  });

  it('preserves persisted turn attribution on restore without stamping ambient promptIdContext onto legacy snapshots', async () => {
    const persistedEvents: SessionArtifactEventRecordPayload[] = [];
    const writer = new SessionArtifactStore({
      sessionId: 'sess-restore-turns',
      workspaceCwd: workspace,
      persistence: {
        recordEvent: async (payload) => {
          persistedEvents.push(payload);
        },
        recordSnapshot: async () => undefined,
      },
    });
    await writer.upsertMany([
      {
        title: 'Attributed Link',
        url: 'https://example.com/attributed',
        turnId: 'turn-persisted',
        source: 'tool',
        toolCallId: 'call-persisted',
      },
    ]);
    const snapshot = rebuildSessionArtifactSnapshot(
      persistedEvents.map((systemPayload) => ({
        type: 'system',
        subtype: 'session_artifact_event',
        sessionId: 'sess-restore-turns',
        systemPayload,
      })),
    );
    // Append a legacy persisted artifact without turnId/revision/turnAttributions
    const legacyId = stableSessionArtifactId(
      'sess-restore-turns',
      'url:https://example.com/legacy',
    );
    snapshot!.artifacts.push({
      id: legacyId,
      kind: 'link',
      storage: 'external_url',
      source: 'tool',
      status: 'available',
      title: 'Legacy Link',
      url: 'https://example.com/legacy',
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
    });

    const reader = new SessionArtifactStore({
      sessionId: 'sess-restore-turns',
      workspaceCwd: workspace,
    });
    await promptIdContext.run('unrelated-ambient-turn', () =>
      reader.restore(snapshot),
    );

    const listed = (await reader.list()).artifacts;
    const restoredAttributed = listed.find(
      (a) => a.title === 'Attributed Link',
    );
    const restoredLegacy = listed.find((a) => a.title === 'Legacy Link');
    expect(restoredAttributed).toMatchObject({
      turnId: 'turn-persisted',
      revision: 1,
      turnAttributions: [
        expect.objectContaining({
          turnId: 'turn-persisted',
          action: 'created',
          revision: 1,
          toolCallId: 'call-persisted',
        }),
      ],
    });
    expect(restoredLegacy).toBeDefined();
    expect(restoredLegacy?.turnId).toBeUndefined();
    expect(restoredLegacy?.revision).toBeUndefined();
    expect(restoredLegacy?.turnAttributions).toBeUndefined();
  });

  it('preserves the latest turn through restore even when an older write arrived last', async () => {
    const sessionId = 'restore-admission-order';
    const link = { title: 'Shared', url: 'https://example.com/shared' };
    const reader = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
    });
    const createdAt = '2026-04-01T00:00:00.000Z';
    const updatedAt = '2026-04-01T00:02:00.000Z';
    await reader.restore({
      v: 2,
      sessionId,
      sequence: 1,
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
      artifacts: [
        {
          ...link,
          id: stableSessionArtifactId(
            sessionId,
            'url:https://example.com/shared',
          ),
          kind: 'link',
          storage: 'external_url',
          source: 'tool',
          status: 'available',
          retention: 'restorable',
          clientRetained: false,
          createdAt,
          updatedAt,
          turnId: 'newer',
          revision: 1,
          turnAttributions: [
            {
              turnId: 'newer',
              action: 'created',
              revision: 1,
              updatedAt: createdAt,
            },
            { turnId: 'older', action: 'referenced', revision: 1, updatedAt },
            {
              turnId: 'older-replay',
              action: 'referenced',
              revision: 1,
              updatedAt,
            },
          ],
        },
      ],
    });
    const rewrite = await reader.upsertMany([
      {
        ...link,
        metadata: { edited: true },
        source: 'tool',
        turnId: 'older',
      },
    ]);
    expect(rewrite.changes[0]?.artifact).toMatchObject({
      turnId: 'newer',
      revision: 2,
      turnAttributions: expect.arrayContaining([
        expect.objectContaining({ turnId: 'older', action: 'updated' }),
      ]),
    });
    reader.resolveTurnOrder('live');
    await reader.upsertMany([{ ...link, source: 'tool', turnId: 'live' }]);
    const replay = await reader.upsertMany([
      {
        ...link,
        metadata: { replayed: true },
        source: 'tool',
        turnId: 'older-replay',
      },
    ]);
    expect(replay.changes[0]?.artifact?.turnId).toBe('live');
  });

  it('ranks queued client registrations by later admission, not registration order', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'queued-order',
      workspaceCwd: workspace,
    });
    const link = {
      title: 'Link',
      url: 'https://example.com/queued',
      source: 'client' as const,
    };
    await store.upsertMany([{ ...link, turnId: 'queued-second' }]);
    await store.upsertMany([{ ...link, turnId: 'queued-first' }]);
    store.resolveTurnOrder('queued-first');
    store.resolveTurnOrder('queued-second');
    const replay = await store.upsertMany([
      { ...link, turnId: 'queued-second' },
    ]);
    expect(replay.changes[0]?.artifact).toMatchObject({
      turnId: 'queued-second',
      revision: 1,
    });
  });

  it('keeps a turn admitted while a rejected client batch is waiting on file inspection', async () => {
    let inspecting!: () => void;
    const entered = new Promise<void>((resolve) => {
      inspecting = resolve;
    });
    let resume!: (root: string) => void;
    const root = new Promise<string>((resolve) => {
      resume = resolve;
    });
    const store = new SessionArtifactStore({
      sessionId: 'rollback-admission',
      workspaceCwd: workspace,
      worktreeRoot: () => {
        inspecting();
        return root;
      },
    });
    const link = { title: 'Owned', url: 'https://example.com/owned' };
    await fs.mkdir(path.join(workspace, 'reports'));
    await fs.writeFile(path.join(workspace, 'reports', 'report.md'), 'report');
    await store.upsertMany([{ ...link, source: 'client', clientId: 'owner' }]);
    const rejected = (async () => {
      await expect(
        store.upsertMany(
          [
            {
              title: 'Reports',
              workspacePath: 'reports',
              source: 'client',
              clientId: 'other',
            },
            { ...link, source: 'client', clientId: 'other' },
          ],
          { validationStrict: true },
        ),
      ).rejects.toThrow();
    })();
    await entered;
    const earlier = store.resolveTurnOrder('earlier');
    resume(workspace);
    await rejected;
    expect(store.resolveTurnOrder('later')).toBeGreaterThan(earlier);
    expect(store.resolveTurnOrder('earlier')).toBe(earlier);
  });

  it('keeps newer latest turnId when a delayed unattributed older turn references an unchanged artifact', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'sess-turn-order',
      workspaceCwd: workspace,
    });

    // Explicit monotonic turnOrder: turn-2 creates, then delayed turn-1
    // (never previously attributed on this artifact) references identical content.
    const created = await store.upsertMany([
      {
        title: 'Ordered Report',
        storage: 'external_url',
        url: 'https://example.com/ordered-report',
        source: 'hook',
        hookEventName: 'PostToolUse',
        turnId: 'turn-2',
        turnOrder: 2,
      },
    ]);
    expect(created.changes[0]?.artifact?.turnId).toBe('turn-2');
    expect(created.changes[0]?.artifact?.revision).toBe(1);

    const delayedRef = await store.upsertMany([
      {
        title: 'Ordered Report',
        storage: 'external_url',
        url: 'https://example.com/ordered-report',
        source: 'hook',
        hookEventName: 'PostToolUse',
        turnId: 'turn-1',
        turnOrder: 1,
      },
    ]);
    expect(delayedRef.changes).toHaveLength(1);
    expect(delayedRef.changes[0]?.artifact?.turnId).toBe('turn-2');
    expect(delayedRef.changes[0]?.artifact?.revision).toBe(1);
    expect(delayedRef.changes[0]?.artifact?.turnAttributions).toEqual([
      expect.objectContaining({
        turnId: 'turn-2',
        action: 'created',
        revision: 1,
      }),
      expect.objectContaining({
        turnId: 'turn-1',
        action: 'referenced',
        revision: 1,
      }),
    ]);
    expect(
      (await store.list({ turnId: 'turn-1' })).artifacts.map((a) => a.title),
    ).toEqual(['Ordered Report']);

    // Session-wide turn ordering without explicit turnOrder on the delayed upsert.
    const earlyOrder = store.resolveTurnOrder('turn-early');
    const laterOrder = store.resolveTurnOrder('turn-later');
    expect(earlyOrder).toBeLessThan(laterOrder);

    await store.upsertMany([
      {
        title: 'Session Ordered Link',
        storage: 'external_url',
        url: 'https://example.com/session-ordered',
        source: 'tool',
        turnId: 'turn-later',
      },
    ]);
    const delayedBySessionOrder = await store.upsertMany([
      {
        title: 'Session Ordered Link',
        storage: 'external_url',
        url: 'https://example.com/session-ordered',
        source: 'tool',
        turnId: 'turn-early',
      },
    ]);
    expect(delayedBySessionOrder.changes[0]?.artifact?.turnId).toBe(
      'turn-later',
    );
    expect(delayedBySessionOrder.changes[0]?.artifact?.revision).toBe(1);
    expect(
      delayedBySessionOrder.changes[0]?.artifact?.turnAttributions,
    ).toEqual([
      expect.objectContaining({
        turnId: 'turn-later',
        action: 'created',
        revision: 1,
      }),
      expect.objectContaining({
        turnId: 'turn-early',
        action: 'referenced',
        revision: 1,
      }),
    ]);
  });
});
