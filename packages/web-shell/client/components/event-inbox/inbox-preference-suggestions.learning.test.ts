// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxAgentLearningSettings,
  DaemonInboxAgentSettings,
} from '@qwen-code/sdk/daemon';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  derivePreferenceSuggestions,
  recordPreferenceApproval,
} from './inbox-preference-suggestions';

function makeSettings(
  learning?: DaemonInboxAgentLearningSettings,
): DaemonInboxAgentSettings {
  return {
    mode: 'assist',
    modelServiceId: 'model-1',
    workspaceIds: ['ws-main'],
    instructions: '',
    session: {
      strategy: 'prefer_existing',
      allowCreate: true,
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
    knowledge: [],
    policies: [],
    ...(learning ? { learning } : {}),
  };
}

function learning(
  overrides: Partial<DaemonInboxAgentLearningSettings> = {},
): DaemonInboxAgentLearningSettings {
  return {
    enabled: true,
    maxEpisodes: 2000,
    retentionDays: 90,
    minPatternSupport: 3,
    minAgreementRate: 0.8,
    ...overrides,
  };
}

function seedApprovals(start: number, end: number) {
  for (let i = start; i < end; i += 1) {
    expect(
      recordPreferenceApproval({
        workspaceId: 'ws-main',
        caseId: `case-${i}`,
        decisionId: `dec-${i}`,
        action: 'create_session',
        eventKind: 'turn_errored',
        approvedAt: 1_000 + i,
      }),
    ).toBe(true);
  }
}

describe('inbox preference suggestions learning settings', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('respects explicit learning enabled and minPatternSupport thresholds', () => {
    seedApprovals(0, 3);

    expect(
      derivePreferenceSuggestions(
        makeSettings(learning({ enabled: true, minPatternSupport: 3 })),
      ),
    ).toHaveLength(1);
    expect(
      derivePreferenceSuggestions(
        makeSettings(learning({ enabled: true, minPatternSupport: 5 })),
      ),
    ).toEqual([]);
    expect(
      derivePreferenceSuggestions(
        makeSettings(learning({ enabled: false, minPatternSupport: 3 })),
      ),
    ).toEqual([]);

    seedApprovals(3, 5);

    const enabledAtFive = derivePreferenceSuggestions(
      makeSettings(learning({ enabled: true, minPatternSupport: 5 })),
    );
    expect(enabledAtFive).toHaveLength(1);
    expect(enabledAtFive[0]?.approvalCount).toBe(5);
    expect(derivePreferenceSuggestions(makeSettings())).toHaveLength(1);
    expect(
      derivePreferenceSuggestions(
        makeSettings(learning({ enabled: false, minPatternSupport: 5 })),
      ),
    ).toEqual([]);
  });
});
