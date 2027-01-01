/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxAgentSettings } from '@qwen-code/sdk/daemon';

type Policy = DaemonInboxAgentSettings['policies'][number];

export interface InboxPolicyTemplate {
  readonly id: string;
  readonly labelKey: string;
  readonly eventKinds: readonly string[];
  readonly prSignals: readonly string[];
  readonly allowedActions: Policy['allowedActions'];
  readonly allowedPlaybooks: readonly string[];
}

export const INBOX_POLICY_TEMPLATES: readonly InboxPolicyTemplate[] = [
  {
    id: 'investigate-pr-ci',
    labelKey: 'templatePrCi',
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    allowedActions: ['dispatch_playbook'],
    allowedPlaybooks: ['investigate_pr_ci'],
  },
  {
    id: 'address-pr-review',
    labelKey: 'templatePrReview',
    eventKinds: ['pr_attention'],
    prSignals: ['changesRequested', 'unresolvedThreads'],
    allowedActions: ['dispatch_playbook'],
    allowedPlaybooks: ['address_pr_review'],
  },
  {
    id: 'resolve-pr-conflict',
    labelKey: 'templatePrConflict',
    eventKinds: ['pr_attention'],
    prSignals: ['conflict'],
    allowedActions: ['dispatch_playbook'],
    allowedPlaybooks: ['resolve_pr_conflict'],
  },
  {
    id: 'maintain-pr',
    labelKey: 'templateMaintainPr',
    eventKinds: ['pr_attention'],
    prSignals: [
      'failingCi',
      'conflict',
      'changesRequested',
      'unresolvedThreads',
    ],
    allowedActions: ['dispatch_playbook'],
    allowedPlaybooks: ['maintain_pr'],
  },
];

export function createPolicyFromTemplate(
  template: InboxPolicyTemplate,
  existing: readonly Pick<Policy, 'id'>[],
  name: string,
): Policy {
  const used = new Set(existing.map((entry) => entry.id));
  let id = template.id;
  for (let suffix = 2; used.has(id); suffix += 1) {
    id = `${template.id}-${suffix}`;
  }
  return {
    id,
    name,
    enabled: false,
    mode: 'observe',
    workspaceIds: [],
    eventKinds: [...template.eventKinds],
    prSignals: [...template.prSignals],
    instructions: '',
    allowedActions: [...template.allowedActions],
    allowedPlaybooks: [...template.allowedPlaybooks],
  };
}

export interface PolicySummaryLabels {
  enabled: string;
  disabled: string;
  noProjects: string;
  noEvents: string;
  noActions: string;
  mode: (mode: Policy['mode']) => string;
  project: (id: string) => string;
  eventKind: (id: string) => string;
  prSignal: (id: string) => string;
  action: (id: Policy['allowedActions'][number]) => string;
  playbook: (id: string) => string;
}

export function summarizeInboxPolicy(
  policy: Policy,
  labels: PolicySummaryLabels,
): string {
  const status = policy.enabled ? labels.enabled : labels.disabled;
  const projects = policy.workspaceIds.length
    ? policy.workspaceIds.map(labels.project).join(', ')
    : labels.noProjects;
  const kinds = policy.eventKinds.map((id) => id.trim()).filter(Boolean);
  const signals = (policy.prSignals ?? [])
    .map((id) => id.trim())
    .filter(Boolean);
  const signalText = signals.map(labels.prSignal).join(', ');
  const events = kinds.length
    ? kinds
        .map((id) => {
          const text = labels.eventKind(id);
          return id === 'pr_attention' && signalText
            ? `${text} (${signalText})`
            : text;
        })
        .join(', ') +
      (!kinds.includes('pr_attention') && signalText ? ` (${signalText})` : '')
    : signalText
      ? `${labels.noEvents} (${signalText})`
      : labels.noEvents;
  const playbooks = policy.allowedPlaybooks
    .map((id) => id.trim())
    .filter(Boolean)
    .map(labels.playbook)
    .join(', ');
  const actions = policy.allowedActions.length
    ? policy.allowedActions
        .map((id) => {
          const text = labels.action(id);
          return id === 'dispatch_playbook' && playbooks
            ? `${text} (${playbooks})`
            : text;
        })
        .join(', ')
    : labels.noActions;
  return [status, projects, events, labels.mode(policy.mode), actions].join(
    ' · ',
  );
}
