/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { INBOX_AGENT_MODES } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { matchEventPrEvidence, type InboxSessionEvidence } from './cluster.js';
import type { InboxEvent } from './events.js';
import type { InboxKnowledge } from './knowledge.js';

const modes = INBOX_AGENT_MODES;
type Mode = (typeof modes)[number];

export interface InboxPolicySettings {
  mode: Mode;
  workspaceIds: readonly string[];
  instructions: string;
  policies: ReadonlyArray<{
    id: string;
    enabled: boolean;
    workspaceIds: readonly string[];
    eventKinds: readonly string[];
    prSignals?: readonly string[];
    instructions: string;
    mode: Mode;
    allowedActions: readonly string[];
    allowedPlaybooks: readonly string[];
  }>;
}

export interface InboxPlanningSettings extends InboxPolicySettings {
  modelServiceId?: string;
  knowledge: readonly InboxKnowledge[];
  session: {
    strategy: 'prefer_existing' | 'existing_only' | 'new_per_case';
    allowCreate: boolean;
    archive: 'never' | 'on_completion';
  };
}

export interface InboxFact {
  event: InboxEvent;
  prSignals?: readonly string[];
  evidence?: InboxSessionEvidence;
}

export function currentPr({ event, evidence }: InboxFact) {
  if (
    event.workspaceId &&
    event.sessionId &&
    evidence?.workspaceId === event.workspaceId &&
    evidence.sessionId === event.sessionId
  ) {
    return matchEventPrEvidence(event, evidence);
  }
  return undefined;
}

export function matchInboxPolicies(
  settings: InboxPolicySettings,
  facts: readonly InboxFact[],
  prSignals?: readonly string[],
) {
  const workspaceId = facts[0]?.event.workspaceId;
  if (
    !workspaceId ||
    !settings.workspaceIds.includes(workspaceId) ||
    facts.some(({ event }) => event.workspaceId !== workspaceId)
  )
    return undefined;
  let level = modes.indexOf(settings.mode);
  const matches = new Set<InboxPolicySettings['policies'][number]>();
  for (const fact of facts) {
    const kind = fact.event.kind;
    const signals =
      kind === 'pr_attention'
        ? [
            currentPr(fact)?.signal,
            ...(fact.prSignals ?? []),
            ...(prSignals ?? []),
          ]
        : [undefined];
    const uncovered = new Set(signals);
    for (const policy of settings.policies) {
      if (
        !policy.enabled ||
        !policy.workspaceIds.includes(workspaceId) ||
        !policy.eventKinds.includes(kind)
      )
        continue;
      const covered = signals.filter(
        (signal) =>
          kind !== 'pr_attention' ||
          !policy.prSignals ||
          (signal && policy.prSignals.includes(signal)),
      );
      if (!covered.length) continue;
      for (const signal of covered) uncovered.delete(signal);
      matches.add(policy);
      level = Math.min(level, modes.indexOf(policy.mode));
    }
    if (uncovered.size || (kind === 'pr_attention' && !signals[0]))
      level = Math.min(level, modes.indexOf('assist'));
  }
  const policies = [...matches];
  const matched = policies.length > 0;
  const instructions = new Set(
    [settings.instructions, ...policies.map((p) => p.instructions)]
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return {
    policyIds: policies.map((p) => p.id),
    mode: matched ? (modes[level] ?? 'off') : 'off',
    instructions: matched ? [...instructions] : [],
    allows: (action: string, playbookId?: string) =>
      matched &&
      policies.every(
        (p) =>
          p.allowedActions.includes(action) &&
          (playbookId === undefined || p.allowedPlaybooks.includes(playbookId)),
      ),
  };
}
