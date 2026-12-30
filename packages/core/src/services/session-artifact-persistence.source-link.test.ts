/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  metadataBudgetBytes,
  PUBLISHED_CONTENT_SHA256_METADATA_KEY,
  PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY,
  PUBLISHED_SOURCE_REVISION_METADATA_KEY,
  PUBLISHED_SOURCE_SHA256_METADATA_KEY,
  PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY,
  rebuildSessionArtifactSnapshot,
  remapSessionArtifactPayloadForFork,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
  type PersistedSessionArtifact,
  type SessionArtifactSnapshotRecordPayload,
} from './session-artifact-persistence.js';

const VALID_SHA = 'a'.repeat(64);
const SNAPSHOT_UUID = '11111111-2222-4333-8444-555555555555';

function makeSnapshotArtifact(
  sessionId: string,
  metadata: Record<string, string | number | boolean | null>,
): PersistedSessionArtifact {
  return {
    id: stableSessionArtifactId(sessionId, `managed:preview-${SNAPSHOT_UUID}`),
    kind: 'html',
    storage: 'published',
    source: 'tool',
    status: 'available',
    title: 'Report',
    managedId: `preview-${SNAPSHOT_UUID}`,
    url: `file:///runtime/artifacts/snapshots/${SNAPSHOT_UUID}/index.html`,
    toolName: 'artifact',
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    metadata: {
      artifactType: 'web_preview_snapshot',
      publishedUrl: 'file:///runtime/artifacts/abc/index.html',
      [PUBLISHED_CONTENT_SHA256_METADATA_KEY]: VALID_SHA,
      ...metadata,
    },
  };
}

describe('session-artifact-persistence published source link metadata', () => {
  it('preserves valid source link metadata across rebuild and drops invalid entries', () => {
    const sessionId = 'session-a';
    const sourceId = stableSessionArtifactId(
      sessionId,
      'workspace:reports/q4.html',
    );
    const valid = makeSnapshotArtifact(sessionId, {
      [PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY]: 'reports/q4.html',
      [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: VALID_SHA,
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: sourceId,
      [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 2,
    });
    const malformed = {
      ...makeSnapshotArtifact(sessionId, {
        [PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY]: '../escape.html',
        [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: 'not-a-sha',
        [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: '   ',
        [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 0,
      }),
      id: 'snap-malformed',
    };

    const payload: SessionArtifactSnapshotRecordPayload = {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId,
      sequence: 1,
      recordedAt: '2026-12-22T00:00:00.000Z',
      artifacts: [valid, malformed],
    };
    const rebuilt = rebuildSessionArtifactSnapshot([
      {
        type: 'system',
        subtype: 'session_artifact_snapshot',
        sessionId,
        systemPayload: payload,
      },
    ]);

    expect(rebuilt?.artifacts).toHaveLength(2);
    expect(rebuilt?.artifacts[0]?.metadata).toMatchObject({
      [PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY]: 'reports/q4.html',
      [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: VALID_SHA,
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: sourceId,
      [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 2,
    });
    expect(rebuilt?.artifacts[1]?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY,
    );
    expect(rebuilt?.artifacts[1]?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_SHA256_METADATA_KEY,
    );
    expect(rebuilt?.artifacts[1]?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY,
    );
    expect(rebuilt?.artifacts[1]?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_REVISION_METADATA_KEY,
    );
  });

  it('excludes valid source link metadata from the persisted user metadata budget', () => {
    const metadata = {
      userNote: 'ok',
      [PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY]: 'reports/q4.html',
      [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: VALID_SHA,
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: 'source-id-1234',
      [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 3,
    };
    expect(metadataBudgetBytes(metadata, 'persisted')).toBe(
      Buffer.byteLength(JSON.stringify({ userNote: 'ok' }), 'utf8'),
    );
  });

  it('remaps sourceArtifactId when target maps into the forked session and drops the link when target is absent', () => {
    const sourceSessionId = 'session-source';
    const forkedSessionId = 'session-forked';
    const sourceWsId = stableSessionArtifactId(
      sourceSessionId,
      'workspace:reports/q4.html',
    );
    const expectedForkedWsId = stableSessionArtifactId(
      forkedSessionId,
      'workspace:reports/q4.html',
    );
    const workspaceArtifact: PersistedSessionArtifact = {
      id: sourceWsId,
      kind: 'html',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      title: 'q4.html',
      workspacePath: 'reports/q4.html',
      toolName: 'write_file',
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    };
    const linkedSnap = makeSnapshotArtifact(sourceSessionId, {
      [PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY]: 'reports/q4.html',
      [PUBLISHED_SOURCE_SHA256_METADATA_KEY]: VALID_SHA,
      [PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY]: sourceWsId,
      [PUBLISHED_SOURCE_REVISION_METADATA_KEY]: 1,
    });

    // Case 1: target workspace artifact is present in the forked session
    const withTarget: SessionArtifactSnapshotRecordPayload = {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId: sourceSessionId,
      sequence: 2,
      recordedAt: '2026-12-22T00:00:00.000Z',
      artifacts: [workspaceArtifact, linkedSnap],
    };
    const remappedWithTarget = remapSessionArtifactPayloadForFork(
      withTarget,
      sourceSessionId,
      forkedSessionId,
    ) as SessionArtifactSnapshotRecordPayload;

    expect(
      remappedWithTarget.artifacts[1]?.metadata?.[
        PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY
      ],
    ).toBe(expectedForkedWsId);
    expect(
      remappedWithTarget.artifacts[1]?.metadata?.[
        PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY
      ],
    ).toBe('reports/q4.html');
    expect(
      remappedWithTarget.artifacts[1]?.metadata?.[
        PUBLISHED_SOURCE_REVISION_METADATA_KEY
      ],
    ).toBe(1);

    // Case 2: target workspace artifact does not map into the forked session -> drop link
    const withoutTarget: SessionArtifactSnapshotRecordPayload = {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId: sourceSessionId,
      sequence: 2,
      recordedAt: '2026-12-22T00:00:00.000Z',
      artifacts: [linkedSnap],
    };
    const remappedWithoutTarget = remapSessionArtifactPayloadForFork(
      withoutTarget,
      sourceSessionId,
      forkedSessionId,
    ) as SessionArtifactSnapshotRecordPayload;

    expect(remappedWithoutTarget.artifacts[0]?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY,
    );
    expect(remappedWithoutTarget.artifacts[0]?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY,
    );
    expect(remappedWithoutTarget.artifacts[0]?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_SHA256_METADATA_KEY,
    );
    expect(remappedWithoutTarget.artifacts[0]?.metadata).not.toHaveProperty(
      PUBLISHED_SOURCE_REVISION_METADATA_KEY,
    );
  });
});
