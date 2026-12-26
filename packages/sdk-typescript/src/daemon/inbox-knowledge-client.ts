/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  array,
  choice,
  object,
  optional,
  parse,
  type Value,
} from './inbox-validators.js';

const scope = {
  workspaceId: (v: unknown): v is string =>
    typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v),
  eventKind: choice(
    'permission_requested',
    'question_asked',
    'turn_errored',
    'sub_session_failed',
    'turn_completed',
    'sub_session_completed',
    'pr_attention',
    'pr_ready_to_merge',
    'pr_merged_cleanup',
    'daemon_issue',
  ),
  prSignal: optional(
    choice(
      'conflict',
      'failingCi',
      'changesRequested',
      'unresolvedThreads',
      'behind',
      'mergeReady',
      'merged',
    ),
  ),
  source: choice('user_preference', 'user_correction'),
};

const requestShape = object({
  ...scope,
  text: (v): v is string =>
    typeof v === 'string' && v.length <= 4096 && v.trim().length > 0,
});
export type DaemonInboxKnowledgePreviewRequest = Value<typeof requestShape>;

export const parseKnowledgeRequest = parse(
  (v): v is DaemonInboxKnowledgePreviewRequest =>
    requestShape(v) && validSignal(v),
  'Invalid Inbox knowledge preview request',
);

const hex64 = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const routine = choice('development', 'maintenance');
const preference = choice('high_capability', 'flash', 'low_cost');
const draft = object({
  ...scope,
  status: choice('draft'),
  grantsAuthority: (v): v is false => v === false,
  untrusted: (v): v is true => v === true,
  supportCount: (v): v is 0 => v === 0,
  evidenceFingerprints: (v): v is [] => Array.isArray(v) && v.length === 0,
  fingerprint: hex64,
  routine: (v): v is Value<typeof routine> | null => v === null || routine(v),
  preference: (v): v is Value<typeof preference> | null =>
    v === null || preference(v),
  reviewReason: (v): v is 'ambiguous' | 'conflict' | null =>
    v === null || v === 'ambiguous' || v === 'conflict',
  confidence: choice('low', 'explicit'),
});
export type DaemonInboxKnowledgeDraft = Value<typeof draft>;
export interface DaemonInboxKnowledgePreviewResponse {
  drafts: DaemonInboxKnowledgeDraft[];
  token?: string;
}

const responseShape = object({ drafts: array(draft), token: optional(hex64) });
export function knowledgePreviewValidator({
  workspaceId,
  eventKind,
  prSignal,
  source,
}: DaemonInboxKnowledgePreviewRequest) {
  return parse((v): v is DaemonInboxKnowledgePreviewResponse => {
    if (!responseShape(v) || v.drafts.length > 2) return false;
    if (
      v.token !== undefined &&
      (!v.drafts.length || v.drafts.some((d) => d.reviewReason !== null))
    )
      return false;
    const [first, second] = v.drafts;
    if (
      first &&
      second &&
      (first.routine === second.routine ||
        first.fingerprint === second.fingerprint)
    ) {
      return false;
    }
    return v.drafts.every((d) => {
      if (
        d.workspaceId !== workspaceId ||
        d.eventKind !== eventKind ||
        d.prSignal !== prSignal ||
        d.source !== source
      )
        return false;
      if (d.reviewReason === null) {
        return (
          d.confidence === 'explicit' &&
          d.routine !== null &&
          d.preference !== null
        );
      }
      if (d.confidence !== 'low' || d.preference !== null) return false;
      return d.reviewReason === 'ambiguous'
        ? d.routine === null && !second
        : d.routine !== null;
    });
  }, 'Invalid Inbox knowledge preview response');
}

const confirmed = (v: unknown): v is true => v === true;
const save = object({ preview: requestShape, token: hex64, confirmed });
export type DaemonInboxKnowledgeSaveRequest = Value<typeof save>;
export const parseKnowledgeSave = parse(
  (v): v is DaemonInboxKnowledgeSaveRequest =>
    save(v) && validSignal(v.preview),
  'Invalid Inbox knowledge save request',
);
export const parseKnowledgeSaved = parse(
  object({ saved: confirmed }),
  'Invalid Inbox knowledge save response',
);
export type DaemonInboxKnowledgeSaveResponse = ReturnType<
  typeof parseKnowledgeSaved
>;

const { workspaceId, eventKind, prSignal } = scope;
const row = object({ workspaceId, eventKind, prSignal, routine, preference });
export type DaemonInboxKnowledgePreference = Value<typeof row>;
function validSignal(
  value: Pick<DaemonInboxKnowledgePreference, 'eventKind' | 'prSignal'>,
) {
  return value.prSignal === undefined || value.eventKind === 'pr_attention';
}
const item = (v: unknown): v is DaemonInboxKnowledgePreference =>
  row(v) && validSignal(v);
const uuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/.test(
    v,
  );
const revoke = object({ item, revision: uuid, confirmed });
export type DaemonInboxKnowledgeRevokeRequest = Value<typeof revoke>;
export const parseKnowledgeRevoke = parse(
  revoke,
  'Invalid Inbox knowledge revoke request',
);
export const parseKnowledgeRevoked = parse(
  object({ revoked: confirmed }),
  'Invalid Inbox knowledge revoke response',
);
export type DaemonInboxKnowledgeRevokeResponse = ReturnType<
  typeof parseKnowledgeRevoked
>;

export const parseKnowledgeList = parse(
  object({ workspaceId }),
  'Invalid Inbox knowledge list request',
);
export type DaemonInboxKnowledgeListRequest = ReturnType<
  typeof parseKnowledgeList
>;
const list = object({
  revision: (v): v is string => v === 'empty' || uuid(v),
  items: array(item),
});
export type DaemonInboxKnowledgeListResponse = Value<typeof list>;
export function knowledgeListValidator(id: string) {
  return parse((v): v is DaemonInboxKnowledgeListResponse => {
    if (
      !list(v) ||
      v.items.length > 1000 ||
      (v.revision === 'empty' && v.items.length > 0)
    )
      return false;
    const keys = new Set<string>();
    for (const entry of v.items) {
      const key = JSON.stringify([
        entry.eventKind,
        entry.prSignal,
        entry.routine,
      ]);
      if (entry.workspaceId !== id || keys.has(key)) return false;
      keys.add(key);
    }
    return true;
  }, 'Invalid Inbox knowledge list response');
}
