/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SessionPrInfo } from '@qwen-code/acp-bridge';
import {
  SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH,
  SESSION_PR_VERIFICATION_ASSERTION_MAX,
  SESSION_PR_VERIFICATION_REASONS,
  SESSION_PR_VERIFICATION_STATUSES,
  toSessionPrInfo,
  type SessionPr,
  type SessionPrActivity,
  type SessionPrCommentActivity,
  type SessionPrVerification,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { BridgeSessionSummary } from './acp-session-bridge.js';
import type { CatalogSession } from './server/session-family-sort.js';
import { SESSION_CATALOG_SORT_KEYS } from './routes/session-catalog.js';
import { projectListSummary } from './server/session-list-live-fingerprint.js';

const OPENAPI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../docs/developers/daemon-rest-api.openapi.json',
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
  scheduledTaskPending: true,
  clientCount: true,
  hasActivePrompt: true,
  hasActiveSideRequest: true,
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
  retryStatus: true,
  pendingInteractions: true,
  isArchived: true,
  archivedAt: true,
  isPinned: true,
  pinnedAt: true,
  groupId: true,
  color: true,
  worktree: true,
  dependsOnSessionIds: true,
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
      [...Object.keys(LIST_FIELDS), 'groupSortAt'].map((field) => [
        field,
        null,
      ]),
    ) as unknown as CatalogSession;
    const emitted = Object.keys(projectListSummary(populated)).sort();

    expect(Object.keys(summary.properties!).sort()).toEqual(emitted);
    expect(summary.additionalProperties).toBe(false);
  });

  it('declares every sort key the route accepts and nothing extra', () => {
    const doc = readOpenApi();
    const request = doc.components.schemas[
      'SessionCatalogRequest'
    ] as unknown as {
      properties: {
        options: {
          properties: Record<string, unknown> & {
            sortBy: { enum: string[]; description?: string };
          };
          if?: {
            properties?: { sortBy?: { const?: string } };
            required?: string[];
          };
          then?: {
            properties?: { archiveState?: { const?: string } };
            required?: string[];
          };
        };
      };
    };
    const page = doc.components.schemas['SessionCatalogPage']!;
    const sessions = page.properties!['sessions'] as {
      items: { $ref: string };
    };
    const summary =
      doc.components.schemas[sessions.items.$ref.split('/').pop()!]!;

    const sortKeys = request.properties.options.properties.sortBy.enum;
    expect([...sortKeys].sort()).toEqual([...SESSION_CATALOG_SORT_KEYS].sort());
    expect(request.properties.options.properties).toHaveProperty(
      'groupByParent',
      expect.objectContaining({ type: 'boolean' }),
    );
    expect(request.properties.options.if).toEqual({
      properties: { sortBy: { const: 'archivedAt' } },
      required: ['sortBy'],
    });
    expect(request.properties.options.then).toEqual({
      properties: { archiveState: { const: 'archived' } },
      required: ['archiveState'],
    });
    for (const key of SESSION_CATALOG_SORT_KEYS) {
      const summaryField = key === 'alphabetical' ? 'displayName' : key;
      expect(summary.properties!).toHaveProperty(summaryField);
    }
    // The organized sidebar reads these off a replayed cached member too.
    for (const key of ['recencyAt', 'isPinned', 'groupId', 'color']) {
      expect(summary.properties!).toHaveProperty(key);
    }
  });

  it('declares every PR binding and activity field the daemon emits on catalog members', () => {
    const doc = readOpenApi();
    const page = doc.components.schemas['SessionCatalogPage']!;
    const sessions = page.properties!['sessions'] as {
      items: { $ref: string };
    };
    const summary =
      doc.components.schemas[sessions.items.$ref.split('/').pop()!]!;
    const prsProp = summary.properties!['prs'] as {
      items: { $ref: string };
    };
    const prSchema =
      doc.components.schemas[prsProp.items.$ref.split('/').pop()!]!;

    const commentFields: Record<keyof SessionPrCommentActivity, true> = {
      id: true,
      createdAt: true,
      author: true,
      excerpt: true,
    };
    const verificationFields: Record<keyof SessionPrVerification, true> = {
      status: true,
      reason: true,
      headSha: true,
      assertionsPassed: true,
      assertionsFailed: true,
      assertionsTotal: true,
      updatedAt: true,
      commentId: true,
    };
    const activityFields: Record<keyof SessionPrActivity, true> = {
      inboxAttention: true,
      observedAt: true,
      commentsObservedAt: true,
      headSha: true,
      isDraft: true,
      mergeable: true,
      mergeStateStatus: true,
      checks: true,
      failingChecks: true,
      failingChecksTotal: true,
      pendingChecks: true,
      pendingChecksTotal: true,
      reviewDecision: true,
      approvedBy: true,
      approvedByTotal: true,
      changesRequestedBy: true,
      changesRequestedByTotal: true,
      latestComment: true,
      verification: true,
      unresolvedReviewThreads: true,
      unresolvedReviewThreadsTruncated: true,
      unresolvedReviewThreadAuthors: true,
      unresolvedReviewThreadAuthorsTotal: true,
    };
    const fullComment: SessionPrCommentActivity = {
      id: 'IC_1',
      createdAt: '2026-12-12T00:00:00Z',
      author: 'reviewer',
      excerpt: 'Looks good once the verification assertion passes.',
    };
    const fullVerification: SessionPrVerification = {
      status: 'failed',
      reason: 'flaky',
      headSha: 'a'.repeat(40),
      assertionsPassed: 4,
      assertionsFailed: 1,
      assertionsTotal: 5,
      updatedAt: '2026-12-12T00:00:00Z',
      commentId: 'IC_verify_1',
    };
    const fullActivity: SessionPrActivity = {
      inboxAttention: {
        headSha: 'abcdef1',
        observedAt: '2026-12-12T00:00:00Z',
        validUntil: '2026-12-12T00:10:00Z',
        complete: false,
        reasons: [
          {
            kind: 'thread',
            key: 'thread',
            state: 'action',
            evidence: 'unresolved',
          },
        ],
      },
      observedAt: '2026-12-12T00:00:00Z',
      commentsObservedAt: '2026-12-12T00:00:00Z',
      headSha: 'abcdef1',
      isDraft: false,
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      checks: 'passing',
      failingChecks: ['ci'],
      failingChecksTotal: 1,
      pendingChecks: ['lint'],
      pendingChecksTotal: 1,
      reviewDecision: 'approved',
      approvedBy: ['reviewer'],
      approvedByTotal: 1,
      changesRequestedBy: ['blocker'],
      changesRequestedByTotal: 1,
      latestComment: fullComment,
      verification: fullVerification,
      unresolvedReviewThreads: 1,
      unresolvedReviewThreadsTruncated: true,
      unresolvedReviewThreadAuthors: [{ author: 'reviewer', count: 1 }],
      unresolvedReviewThreadAuthorsTotal: 1,
    };
    const prInput: Omit<SessionPr, 'createdAt' | 'issuesDropped'> = {
      number: 19993,
      url: 'https://github.com/QwenLM/qwen-code/pull/19993',
      state: 'open',
      source: 'create',
      role: 'fix',
      dependsOnPrs: [
        {
          number: 19992,
          url: 'https://github.com/QwenLM/qwen-code/pull/19992',
        },
      ],
      dependsOnPrsUpdatedAt: '2026-12-12T00:00:00.000Z',
      activity: fullActivity,
      issues: [
        {
          number: 19594,
          url: 'https://github.com/QwenLM/qwen-code/issues/19594',
          state: 'open',
        },
      ],
      headRefName: 'feat/stack-view',
      baseRefName: 'main',
    };
    // Exhaustive over the wire type, like LIST_FIELDS above: every optional
    // field is populated so the projection emits its full set. Without this a
    // new optional field would silently absent itself from `emittedKeys` and
    // let the published schema drift past the parity assertion below.
    const prFields: Record<keyof SessionPrInfo, true> = {
      number: true,
      url: true,
      state: true,
      activity: true,
      source: true,
      role: true,
      issues: true,
      headRefName: true,
      baseRefName: true,
      dependsOnPrs: true,
      dependsOnPrsUpdatedAt: true,
    };
    const emittedPr = toSessionPrInfo(prInput);
    const projectedSession = projectListSummary({
      sessionId: 's1',
      workspaceCwd: '/ws',
      createdAt: '2026-12-12T00:00:00Z',
      clientCount: 0,
      hasActivePrompt: false,
      prs: [emittedPr],
    });
    const emittedKeys = Object.keys(projectedSession.prs![0]!).sort();

    expect(emittedKeys).toEqual(Object.keys(prFields).sort());
    expect(Object.keys(prSchema.properties!).sort()).toEqual(emittedKeys);
    expect(prSchema.additionalProperties).toBe(false);

    const activityRef = (
      prSchema.properties!['activity'] as { $ref: string }
    ).$ref
      .split('/')
      .pop()!;
    const activitySchema = doc.components.schemas[activityRef]!;
    expect(Object.keys(activitySchema.properties!).sort()).toEqual(
      Object.keys(activityFields).sort(),
    );
    expect(activitySchema.additionalProperties).toBe(false);
    const attentionSchema = activitySchema.properties!['inboxAttention'] as {
      additionalProperties?: unknown;
      properties?: {
        reasons?: {
          items?: {
            additionalProperties?: unknown;
            properties?: { evidence?: { enum?: string[] } };
          };
        };
      };
    };
    expect(attentionSchema.additionalProperties).toBe(false);
    expect(
      attentionSchema.properties?.reasons?.items?.additionalProperties,
    ).toBe(false);
    expect(
      [
        ...(attentionSchema.properties?.reasons?.items?.properties?.evidence
          ?.enum ?? []),
      ].sort(),
    ).toEqual(
      [
        'rerequested',
        'head_updated',
        'prior_review',
        'changes_requested',
        'recheck_requested',
        'review_resolved',
        'unresolved',
        'threads_resolved',
        'checks_failed',
        'checks_passed',
        'checks_pending',
        'conflicting',
        'mergeable',
        'behind',
        'up_to_date',
        'incomplete',
      ].sort(),
    );

    const commentRef = (
      activitySchema.properties!['latestComment'] as { $ref: string }
    ).$ref
      .split('/')
      .pop()!;
    const commentSchema = doc.components.schemas[commentRef]!;
    expect(Object.keys(commentSchema.properties!).sort()).toEqual(
      Object.keys(commentFields).sort(),
    );
    expect(commentSchema.additionalProperties).toBe(false);

    const verificationRef = (
      activitySchema.properties!['verification'] as { $ref: string }
    ).$ref
      .split('/')
      .pop()!;
    const verificationSchema = doc.components.schemas[verificationRef]!;
    expect(Object.keys(verificationSchema.properties!).sort()).toEqual(
      Object.keys(verificationFields).sort(),
    );
    expect(verificationSchema.additionalProperties).toBe(false);
    expect(
      (commentSchema.properties!['excerpt'] as { maxLength?: number })
        .maxLength,
    ).toBe(SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH);
    expect(
      (verificationSchema.properties!['status'] as { enum?: string[] }).enum,
    ).toEqual([...SESSION_PR_VERIFICATION_STATUSES]);
    expect(
      (verificationSchema.properties!['reason'] as { enum?: string[] }).enum,
    ).toEqual([...SESSION_PR_VERIFICATION_REASONS]);
    expect(
      (
        verificationSchema.properties!['assertionsTotal'] as {
          maximum?: number;
        }
      ).maximum,
    ).toBe(SESSION_PR_VERIFICATION_ASSERTION_MAX);
    // The runtime validators require the assertion triple all-or-none; the
    // schema must not accept a spec-conformant partial triple.
    expect(
      (
        verificationSchema as {
          dependentRequired?: Record<string, string[]>;
        }
      ).dependentRequired,
    ).toEqual({
      assertionsPassed: ['assertionsFailed', 'assertionsTotal'],
      assertionsFailed: ['assertionsPassed', 'assertionsTotal'],
      assertionsTotal: ['assertionsPassed', 'assertionsFailed'],
    });
  });
});
