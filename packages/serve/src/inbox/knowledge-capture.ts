/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  inboxAgentEventKindSchema,
  inboxAgentPrSignalSchema,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { z } from 'zod';

const scopeSchema = z.object({
  workspaceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  eventKind: inboxAgentEventKindSchema,
  prSignal: inboxAgentPrSignalSchema.optional(),
});
const routineSchema = z.enum(['development', 'maintenance']);
const preferenceSchema = z.enum(['high_capability', 'flash', 'low_cost']);
const evidenceSchema = scopeSchema.extend({
  episodeId: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^\s\p{Cc}]+$/u),
  routine: routineSchema,
  preference: preferenceSchema,
});
const sourceSchema = z.enum(['user_preference', 'user_correction']);

export const knowledgePreviewSchema = scopeSchema
  .extend({
    source: sourceSchema,
    text: z.string().max(4096).trim().min(1),
  })
  .strict()
  .refine(
    ({ eventKind, prSignal }) => !prSignal || eventKind === 'pr_attention',
  );

type Scope = z.infer<typeof scopeSchema>;
type Routine = z.infer<typeof routineSchema>;
type Preference = z.infer<typeof preferenceSchema>;

export interface InboxKnowledgeCaptureInput extends Scope {
  source: z.infer<typeof sourceSchema>;
  text: string;
  /** Explicit choices only, not dispatches or inferred outcomes. */
  evidence: ReadonlyArray<z.infer<typeof evidenceSchema>>;
}

export interface InboxKnowledgeDraft extends Scope {
  source: InboxKnowledgeCaptureInput['source'];
  status: 'draft';
  grantsAuthority: false;
  untrusted: true;
  routine: Routine | null;
  preference: Preference | null;
  reviewReason: 'ambiguous' | 'conflict' | null;
  confidence: 'low' | 'explicit';
  supportCount: number;
  evidenceFingerprints: string[];
  fingerprint: string;
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Match whole clauses only: negation, conditions and unknown qualifiers must
// not be silently dropped when turning operator text into structured data.
function parseClause(clause: string): [Routine, Preference] | undefined {
  const zh =
    /^(开发|维护|日常维护|新建\s*pr|处理评论、冲突和\s*ci)\s*(?:优先用|使用|改用|用)\s*(高能力模型|低成本模型|flash)$/i.exec(
      clause,
    );
  if (zh) {
    return [
      /^(开发|新建)/.test(zh[1]) ? 'development' : 'maintenance',
      zh[2] === '高能力模型'
        ? 'high_capability'
        : zh[2] === '低成本模型'
          ? 'low_cost'
          : 'flash',
    ];
  }
  const en =
    /^(?:use|prefer) (?:a )?(stronger model|high-capability model|low-cost model|flash) for (development|maintenance)$/.exec(
      clause,
    );
  if (!en) return undefined;
  return [
    en[2] === 'development' ? 'development' : 'maintenance',
    en[1] === 'flash'
      ? 'flash'
      : en[1] === 'low-cost model'
        ? 'low_cost'
        : 'high_capability',
  ];
}

export function captureInboxKnowledge(
  input: InboxKnowledgeCaptureInput,
): InboxKnowledgeDraft[] {
  const parsed = scopeSchema.safeParse(input);
  if (
    !parsed.success ||
    !sourceSchema.safeParse(input.source).success ||
    typeof input.text !== 'string' ||
    input.text.length > 4096 ||
    !input.text.trim() ||
    !Array.isArray(input.evidence) ||
    input.evidence.length > 200
  )
    return [];
  const { workspaceId, eventKind, prSignal } = parsed.data;
  if (prSignal && eventKind !== 'pr_attention') return [];
  const scope = { workspaceId, eventKind, prSignal };
  const choices = new Map<Routine | null, Set<Preference>>();
  for (const part of input.text.toLowerCase().split(/[,，;；。\n.]/)) {
    const clause = part.trim().replace(/\s+/g, ' ');
    if (!clause) continue;
    const choice = parseClause(clause);
    if (!choice) {
      choices.clear();
      choices.set(null, new Set());
      break;
    }
    const [routine, preference] = choice;
    const preferences = choices.get(routine) ?? new Set<Preference>();
    preferences.add(preference);
    choices.set(routine, preferences);
  }

  const evidence = input.evidence.flatMap((item) => {
    const result = evidenceSchema.safeParse(item);
    if (!result.success) return [];
    const row = result.data;
    return row.workspaceId === workspaceId &&
      row.eventKind === eventKind &&
      row.prSignal === prSignal
      ? [row]
      : [];
  });
  return Array.from(choices, ([routine, preferences]) => {
    const matching = evidence.filter((row) => row.routine === routine);
    const conflict =
      preferences.size > 1 ||
      matching.some((row) => !preferences.has(row.preference));
    const reviewReason = !routine ? 'ambiguous' : conflict ? 'conflict' : null;
    const preference = reviewReason ? null : [...preferences][0];
    const evidenceFingerprints = [
      ...new Set(matching.map((row) => fingerprint(row.episodeId))),
    ].sort();
    return {
      ...scope,
      source: input.source,
      status: 'draft',
      grantsAuthority: false,
      untrusted: true,
      routine,
      preference,
      reviewReason,
      confidence: reviewReason ? 'low' : 'explicit',
      supportCount: reviewReason ? 0 : evidenceFingerprints.length,
      evidenceFingerprints,
      fingerprint: fingerprint([
        scope,
        routine,
        [...preferences].sort(),
        reviewReason,
      ]),
    };
  });
}
