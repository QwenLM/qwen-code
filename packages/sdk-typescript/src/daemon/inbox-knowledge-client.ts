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
    requestShape(v) &&
    (v.prSignal === undefined || v.eventKind === 'pr_attention'),
  'Invalid Inbox knowledge preview request',
);

const routine = choice('development', 'maintenance');
const preference = choice('high_capability', 'flash', 'low_cost');
const draft = object({
  ...scope,
  status: choice('draft'),
  grantsAuthority: (v): v is false => v === false,
  untrusted: (v): v is true => v === true,
  supportCount: (v): v is 0 => v === 0,
  evidenceFingerprints: (v): v is [] => Array.isArray(v) && v.length === 0,
  fingerprint: (v): v is string =>
    typeof v === 'string' && /^[a-f0-9]{64}$/.test(v),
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
}

const responseShape = object({ drafts: array(draft) });
export function knowledgePreviewValidator({
  workspaceId,
  eventKind,
  prSignal,
  source,
}: DaemonInboxKnowledgePreviewRequest) {
  return parse((v): v is DaemonInboxKnowledgePreviewResponse => {
    if (!responseShape(v) || v.drafts.length > 2) return false;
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
