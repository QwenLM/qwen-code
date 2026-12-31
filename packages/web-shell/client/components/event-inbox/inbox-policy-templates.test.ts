/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxAgentSettingsView } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import {
  INBOX_POLICY_TEMPLATES,
  createPolicyFromTemplate,
  summarizeInboxPolicy,
  type PolicySummaryLabels,
} from './inbox-policy-templates';
import { inboxSettingsErrors } from './inbox-settings-errors';

const baseView: DaemonInboxAgentSettingsView = {
  revision: 1,
  workspaceIds: ['alpha'],
  modelServiceIds: ['model1'],
  settings: {
    mode: 'off',
    workspaceIds: ['alpha'],
    instructions: '',
    session: {
      strategy: 'prefer_existing',
      allowCreate: false,
      useWorktree: true,
      archive: 'never',
      archiveDelayMinutes: 30,
    },
    limits: {
      maxConcurrentTasks: 3,
      maxTasksPerWorkspace: 2,
      maxConcurrentDecisions: 2,
      maxModelCallsPerHour: 60,
      maxNewSessionsPerDay: 10,
      maxAttemptsPerCase: 2,
    },
    policies: [],
    knowledge: [],
  },
};

const labels: PolicySummaryLabels = {
  enabled: 'Enabled',
  disabled: 'Disabled',
  noProjects: 'No projects selected',
  noEvents: 'No events selected',
  noActions: 'No actions allowed',
  mode: (mode) =>
    ({
      off: 'Off',
      observe: 'Simulate only',
      assist: 'Require confirmation',
      automatic: 'Automatic within grants',
    })[mode],
  project: (id) => ({ alpha: 'Alpha' })[id] ?? id,
  eventKind: (id) =>
    ({ pr_attention: 'PR attention', turn_errored: 'Turn failed' })[id] ?? id,
  prSignal: (id) =>
    ({ failingCi: 'Failing CI', conflict: 'Merge conflict' })[id] ?? id,
  action: (id) =>
    ({ dispatch_playbook: 'Dispatch playbook', defer: 'Defer' })[id] ?? id,
  playbook: (id) =>
    ({ investigate_pr_ci: 'Investigate PR CI', maintain_pr: 'Maintain PR' })[
      id
    ] ?? id,
};

describe('inbox-policy-templates', () => {
  it('builds safe disabled templates that only require choosing a project', () => {
    for (const template of INBOX_POLICY_TEMPLATES) {
      const created = createPolicyFromTemplate(template, [], 'Template name');
      expect(created.enabled).toBe(false);
      expect(created.mode).toBe('observe');
      expect(created.workspaceIds).toEqual([]);
      const errors = inboxSettingsErrors(
        { ...baseView.settings, policies: [created] },
        baseView,
        ['model1'],
      );
      expect([...errors.keys()]).toEqual(['policy:0:workspaceIds']);
      const ready = inboxSettingsErrors(
        {
          ...baseView.settings,
          policies: [{ ...created, workspaceIds: ['alpha'] }],
        },
        baseView,
        ['model1'],
      );
      expect(ready.size).toBe(0);
    }
  });

  it('generates collision-free IDs and independent array copies', () => {
    const ci = INBOX_POLICY_TEMPLATES[0]!;
    const first = createPolicyFromTemplate(ci, [], 'CI');
    const second = createPolicyFromTemplate(ci, [first], 'CI');
    const third = createPolicyFromTemplate(
      ci,
      [first, second, { id: 'investigate-pr-ci-3' }],
      'CI',
    );
    expect([first.id, second.id, third.id]).toEqual([
      'investigate-pr-ci',
      'investigate-pr-ci-2',
      'investigate-pr-ci-4',
    ]);
    first.prSignals?.push('conflict');
    expect(second.prSignals).toEqual(['failingCi']);
  });

  it('summarizes rule scope accurately without implying ungranted playbook execution', () => {
    const ci = createPolicyFromTemplate(INBOX_POLICY_TEMPLATES[0]!, [], 'CI');
    expect(summarizeInboxPolicy(ci, labels)).toBe(
      'Disabled · No projects selected · PR attention (Failing CI) · Simulate only · Dispatch playbook (Investigate PR CI)',
    );
    expect(
      summarizeInboxPolicy(
        {
          ...ci,
          enabled: true,
          mode: 'assist',
          workspaceIds: ['alpha'],
          allowedActions: [],
        },
        labels,
      ),
    ).toBe(
      'Enabled · Alpha · PR attention (Failing CI) · Require confirmation · No actions allowed',
    );
    expect(
      summarizeInboxPolicy(
        {
          ...ci,
          eventKinds: ['turn_errored', 'custom_event'],
          prSignals: ['failingCi'],
          allowedActions: ['defer'],
          allowedPlaybooks: ['maintain_pr'],
        },
        labels,
      ),
    ).toBe(
      'Disabled · No projects selected · Turn failed, custom_event (Failing CI) · Simulate only · Defer',
    );
    expect(
      summarizeInboxPolicy(
        {
          ...ci,
          eventKinds: [],
          prSignals: ['conflict'],
          allowedActions: [],
        },
        labels,
      ),
    ).toBe(
      'Disabled · No projects selected · No events selected (Merge conflict) · Simulate only · No actions allowed',
    );
  });
});
