/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { BridgeSessionSummary } from './acp-session-bridge.js';
import { projectListSummary } from './server/session-list-live-fingerprint.js';

const OPENAPI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
  'docs/developers/daemon-rest-api.openapi.json',
);

// Exhaustive over the producer type so a new public list field forces an
// explicit decision here, and therefore in the published schema, instead of
// letting the wire shape and the document drift apart.
const LIST_FIELDS: Record<keyof BridgeSessionSummary, true> = {
  sessionId: true,
  workspaceCwd: true,
  createdAt: true,
  updatedAt: true,
  lastUserPromptAt: true,
  recencyAt: true,
  displayName: true,
  titleSource: true,
  parentSessionId: true,
  sourceType: true,
  sourceId: true,
  clientCount: true,
  hasActivePrompt: true,
  pendingPromptCount: true,
  activeWorkState: true,
  backgroundTurn: true,
  hasRunningBackgroundTasks: true,
  isWaitingForPermission: true,
  isWaitingForUserQuestion: true,
  pendingInteractionCount: true,
  hasTurnError: true,
  needsContinuation: true,
  turnError: true,
  pendingInteractions: true,
  isArchived: true,
  isPinned: true,
  pinnedAt: true,
  groupId: true,
  color: true,
  worktree: true,
  branch: true,
  baseCommit: true,
  prs: true,
  artifactCount: true,
  artifactCountPending: true,
  goal: true,
};

function readOpenApi() {
  return JSON.parse(readFileSync(OPENAPI, 'utf8')) as {
    components: {
      schemas: Record<
        string,
        {
          properties?: Record<string, unknown>;
          additionalProperties?: unknown;
        }
      >;
    };
  };
}

describe('POST /sessions/catalog OpenAPI list-summary contract', () => {
  it('declares exactly the fields the member projection emits', () => {
    const doc = readOpenApi();
    const page = doc.components.schemas['SessionCatalogPage']!;
    const sessions = page.properties!['sessions'] as {
      items: { $ref: string };
    };
    const refName = sessions.items.$ref.split('/').pop()!;
    const summary = doc.components.schemas[refName]!;

    // Populate every declared field so the projection exercises its full set.
    const populated = Object.fromEntries(
      Object.keys(LIST_FIELDS).map((field) => [field, null]),
    ) as unknown as BridgeSessionSummary;
    const emitted = Object.keys(projectListSummary(populated)).sort();

    expect(Object.keys(summary.properties!).sort()).toEqual(emitted);
    expect(summary.additionalProperties).toBe(false);
  });

  it('declares every sort key the request can select', () => {
    const doc = readOpenApi();
    const request = doc.components.schemas[
      'SessionCatalogRequest'
    ] as unknown as {
      properties: {
        options: { properties: { sortBy: { enum: string[] } } };
      };
    };
    const page = doc.components.schemas['SessionCatalogPage']!;
    const sessions = page.properties!['sessions'] as {
      items: { $ref: string };
    };
    const summary =
      doc.components.schemas[sessions.items.$ref.split('/').pop()!]!;

    const sortKeys = request.properties.options.properties.sortBy.enum;
    expect(sortKeys.length).toBeGreaterThan(0);
    for (const key of sortKeys) {
      expect(summary.properties!).toHaveProperty(key);
    }
    // The organized sidebar reads these off a replayed cached member too.
    for (const key of ['recencyAt', 'isPinned', 'groupId', 'color']) {
      expect(summary.properties!).toHaveProperty(key);
    }
  });
});
