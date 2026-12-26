// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxAgentPolicy,
  DaemonInboxAgentSettings,
} from '@qwen-code/sdk/daemon';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACK_STORAGE_KEY } from './event-inbox-model';
import { BRIEFING_WATERMARK_STORAGE_KEY } from './inbox-briefing';
import { CASE_WAKE_STORAGE_KEY } from './inbox-case-wake';
import {
  INBOX_PREFERENCE_SIGNALS_CHANGED_EVENT,
  MAX_DISMISSED_PATTERNS,
  MAX_PREFERENCE_EVENTS,
  MIN_PREFERENCE_APPROVALS,
  PREFERENCE_SIGNALS_STORAGE_KEY,
  buildDraftPolicyFromSuggestion,
  derivePreferenceSuggestions,
  dismissPreferenceSuggestion,
  preferenceStorageKey,
  recordPreferenceApproval,
  resolveApprovalEventKind,
  usePreferenceStoreState,
  type InboxPreferenceSuggestion,
  type PreferenceStoreState,
} from './inbox-preference-suggestions';

function makeSettings(
  overrides: Partial<DaemonInboxAgentSettings> = {},
): DaemonInboxAgentSettings {
  return {
    mode: 'assist',
    modelServiceId: 'model-1',
    workspaceIds: ['ws-main', 'ws-docs'],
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
    ...overrides,
  };
}

function makePolicy(
  overrides: Partial<DaemonInboxAgentPolicy> = {},
): DaemonInboxAgentPolicy {
  return {
    id: 'existing-policy',
    name: 'Existing Policy',
    enabled: true,
    workspaceIds: ['ws-main'],
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    instructions: '',
    mode: 'assist',
    allowedActions: ['dispatch_playbook'],
    allowedPlaybooks: ['diagnose_pr_readonly'],
    ...overrides,
  };
}

function resetPreferenceStorage() {
  window.localStorage.clear();
  window.dispatchEvent(
    new StorageEvent('storage', { key: PREFERENCE_SIGNALS_STORAGE_KEY }),
  );
  // Ensure module cache syncs back to empty even when no hook is subscribed.
  derivePreferenceSuggestions(makeSettings());
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetPreferenceStorage();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetPreferenceStorage();
});

describe('inbox-preference-suggestions constants, safety, and derivation', () => {
  it('uses isolated storage key, event name, and frozen capacity/threshold constants', () => {
    expect(PREFERENCE_SIGNALS_STORAGE_KEY).toBe(
      'qwen-web-shell-inbox-preference-signals-v1',
    );
    expect(PREFERENCE_SIGNALS_STORAGE_KEY).not.toBe(ACK_STORAGE_KEY);
    expect(PREFERENCE_SIGNALS_STORAGE_KEY).not.toBe(CASE_WAKE_STORAGE_KEY);
    expect(PREFERENCE_SIGNALS_STORAGE_KEY).not.toBe(
      BRIEFING_WATERMARK_STORAGE_KEY,
    );
    expect(INBOX_PREFERENCE_SIGNALS_CHANGED_EVENT).toBe(
      'qwen:inbox-preference-signals-changed',
    );
    expect(MAX_PREFERENCE_EVENTS).toBe(200);
    expect(MAX_DISMISSED_PATTERNS).toBe(100);
    expect(MIN_PREFERENCE_APPROVALS).toBe(3);
  });

  it('requires 3 distinct (workspaceId, caseId, decisionId) approvals and deduplicates retries', () => {
    const settings = makeSettings();
    const events: Event[] = [];
    const listener = (event: Event) => events.push(event);
    window.addEventListener(INBOX_PREFERENCE_SIGNALS_CHANGED_EVENT, listener);
    try {
      expect(
        recordPreferenceApproval({
          workspaceId: 'ws-main',
          caseId: 'case-1',
          decisionId: 'dec-1',
          action: 'dispatch_playbook',
          playbookId: 'diagnose_pr_readonly',
          eventKind: 'pr_attention',
          prSignal: 'failingCi',
          approvedAt: 1_000,
        }),
      ).toBe(true);
      // Retrying the exact same decision must not inflate count or emit events.
      expect(
        recordPreferenceApproval({
          workspaceId: 'ws-main',
          caseId: 'case-1',
          decisionId: 'dec-1',
          action: 'dispatch_playbook',
          playbookId: 'diagnose_pr_readonly',
          eventKind: 'pr_attention',
          prSignal: 'failingCi',
          approvedAt: 1_500,
        }),
      ).toBe(false);
      expect(
        recordPreferenceApproval({
          workspaceId: 'ws-main',
          caseId: 'case-2',
          decisionId: 'dec-2',
          action: 'dispatch_playbook',
          playbookId: 'diagnose_pr_readonly',
          eventKind: 'pr_attention',
          prSignal: 'failingCi',
          approvedAt: 2_000,
        }),
      ).toBe(true);

      // Still below threshold (2 < 3).
      expect(derivePreferenceSuggestions(settings)).toEqual([]);
      expect(events).toHaveLength(2);

      // Third distinct approval crosses threshold.
      expect(
        recordPreferenceApproval({
          workspaceId: 'ws-main',
          caseId: 'case-3',
          decisionId: 'dec-3',
          action: 'dispatch_playbook',
          playbookId: 'diagnose_pr_readonly',
          eventKind: 'pr_attention',
          prSignal: 'failingCi',
          approvedAt: 3_000,
        }),
      ).toBe(true);
      expect(events).toHaveLength(3);

      const suggestions = derivePreferenceSuggestions(settings);
      expect(suggestions).toHaveLength(1);
      expect(suggestions[0]).toMatchObject({
        workspaceId: 'ws-main',
        eventKind: 'pr_attention',
        prSignal: 'failingCi',
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
        approvalCount: 3,
        lastApprovedAt: 3_000,
      });
    } finally {
      window.removeEventListener(
        INBOX_PREFERENCE_SIGNALS_CHANGED_EVENT,
        listener,
      );
    }
  });

  it('deduplicates manual state inputs passed directly to derivePreferenceSuggestions', () => {
    const dupState: PreferenceStoreState = {
      events: [
        {
          dedupKey: '["ws-main","case-1","dec-1"]',
          workspaceId: 'ws-main',
          caseId: 'case-1',
          decisionId: 'dec-1',
          action: 'create_session',
          eventKind: 'turn_completed',
          approvedAt: 1_000,
        },
        {
          dedupKey: '["ws-main","case-1","dec-1"]',
          workspaceId: 'ws-main',
          caseId: 'case-1',
          decisionId: 'dec-1',
          action: 'create_session',
          eventKind: 'turn_completed',
          approvedAt: 2_000,
        },
        {
          dedupKey: '["ws-main","case-1","dec-1"]',
          workspaceId: 'ws-main',
          caseId: 'case-1',
          decisionId: 'dec-1',
          action: 'create_session',
          eventKind: 'turn_completed',
          approvedAt: 3_000,
        },
      ],
      dismissed: [],
    };
    expect(derivePreferenceSuggestions(makeSettings(), dupState)).toEqual([]);
  });

  it('allows only safe non-destructive actions and rejects unsafe actions or missing playbookId', () => {
    const settings = makeSettings();
    const unsafeActions = [
      'archive_session',
      'resume_session',
      'escalate_human',
      'complete_case',
    ] as const;

    for (const action of unsafeActions) {
      for (let i = 0; i < 4; i += 1) {
        expect(
          recordPreferenceApproval({
            workspaceId: 'ws-main',
            caseId: `${action}-${i}`,
            decisionId: `d-${i}`,
            action,
            eventKind: 'turn_completed',
            approvedAt: 1_000 + i,
          }),
        ).toBe(false);
      }
    }

    // dispatch_playbook without playbookId is rejected.
    for (let i = 0; i < 4; i += 1) {
      expect(
        recordPreferenceApproval({
          workspaceId: 'ws-main',
          caseId: `missing-pb-${i}`,
          decisionId: `d-${i}`,
          action: 'dispatch_playbook',
          playbookId: i % 2 === 0 ? undefined : '   ',
          eventKind: 'pr_attention',
          approvedAt: 2_000 + i,
        }),
      ).toBe(false);
    }

    expect(derivePreferenceSuggestions(settings)).toEqual([]);
    expect(
      window.localStorage.getItem(PREFERENCE_SIGNALS_STORAGE_KEY),
    ).toBeNull();

    // All three safe actions qualify after 3 distinct approvals.
    const safePatterns = [
      {
        action: 'dispatch_playbook' as const,
        playbookId: 'diagnose_pr_readonly',
        eventKind: 'pr_attention',
      },
      {
        action: 'create_session' as const,
        eventKind: 'turn_errored',
      },
      {
        action: 'dismiss_event' as const,
        eventKind: 'pr_merged_cleanup',
      },
    ];
    for (const [idx, pattern] of safePatterns.entries()) {
      for (let i = 0; i < 3; i += 1) {
        expect(
          recordPreferenceApproval({
            workspaceId: 'ws-main',
            caseId: `safe-${idx}-${i}`,
            decisionId: `d-${idx}-${i}`,
            action: pattern.action,
            playbookId: pattern.playbookId,
            eventKind: pattern.eventKind,
            approvedAt: 10_000 + idx * 100 + i,
          }),
        ).toBe(true);
      }
    }

    const derived = derivePreferenceSuggestions(settings);
    expect(derived.map((s) => s.action).sort()).toEqual([
      'create_session',
      'dismiss_event',
      'dispatch_playbook',
    ]);
  });

  it('never counts defer, reject, or cancel choices as preference approvals', () => {
    for (let i = 0; i < 4; i += 1) {
      expect(
        recordPreferenceApproval({
          workspaceId: 'ws-main',
          caseId: `defer-${i}`,
          decisionId: `d-${i}`,
          action: 'defer',
          eventKind: 'turn_completed',
          approvedAt: 1_000 + i,
        }),
      ).toBe(false);
    }
    expect(derivePreferenceSuggestions(makeSettings())).toEqual([]);
    expect(
      window.localStorage.getItem(PREFERENCE_SIGNALS_STORAGE_KEY),
    ).toBeNull();
  });

  it('resolves approval event kinds only for an exact workspace, ID, and version match with a unique kind', () => {
    const refs = [
      { id: 'ev-1', version: 'v2' },
      { id: 'ev-2', version: 'v1' },
    ];
    const events = [
      { id: 'ev-1', version: 'v1', kind: 'turn_errored', workspaceId: 'ws' },
      { id: 'ev-1', version: 'v2', kind: 'turn_completed', workspaceId: 'ws' },
      { id: 'ev-2', version: 'v1', kind: 'turn_completed', workspaceId: 'ws' },
    ];

    // Exact id+version+workspace match resolves the current kind, not the stale version.
    expect(resolveApprovalEventKind('ws', refs, events)).toBe('turn_completed');
    // Stale snapshots and missing events never fabricate a kind.
    expect(
      resolveApprovalEventKind('ws', [{ id: 'ev-1', version: 'v3' }], events),
    ).toBeUndefined();
    // Every case ref must be backed by the snapshot; partial info is skipped.
    expect(
      resolveApprovalEventKind(
        'ws',
        [...refs, { id: 'ev-3', version: 'v1' }],
        events,
      ),
    ).toBeUndefined();
    expect(resolveApprovalEventKind('ws', refs, undefined)).toBeUndefined();
    expect(resolveApprovalEventKind('ws', refs, [])).toBeUndefined();
    // A different workspace or missing event workspace is rejected.
    expect(resolveApprovalEventKind('other', refs, events)).toBeUndefined();
    expect(
      resolveApprovalEventKind(
        'ws',
        refs,
        events.map((event) => ({ ...event, workspaceId: undefined })),
      ),
    ).toBeUndefined();
    // Ambiguous kinds across matched refs skip recommendation instead of guessing.
    const mixed = [
      ...events,
      {
        id: 'ev-2',
        version: 'v2',
        kind: 'permission_requested',
        workspaceId: 'ws',
      },
    ];
    expect(
      resolveApprovalEventKind(
        'ws',
        [...refs, { id: 'ev-2', version: 'v2' }],
        mixed,
      ),
    ).toBeUndefined();
    // Duplicate events for the same ref with different kinds are ambiguous too.
    expect(
      resolveApprovalEventKind(
        'ws',
        [{ id: 'ev-1', version: 'v2' }],
        [
          ...events,
          {
            id: 'ev-1',
            version: 'v2',
            kind: 'permission_requested',
            workspaceId: 'ws',
          },
        ],
      ),
    ).toBeUndefined();
  });

  it('suppresses unauthorized workspaces, dismissed patterns, and patterns covered by enabled policies', () => {
    for (let i = 0; i < 3; i += 1) {
      recordPreferenceApproval({
        workspaceId: 'ws-main',
        caseId: `main-${i}`,
        decisionId: `d-${i}`,
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
        eventKind: 'pr_attention',
        prSignal: 'failingCi',
        approvedAt: 1_000 + i,
      });
      recordPreferenceApproval({
        workspaceId: 'ws-unauthorized',
        caseId: `unauth-${i}`,
        decisionId: `d-${i}`,
        action: 'create_session',
        eventKind: 'turn_completed',
        approvedAt: 2_000 + i,
      });
    }

    // Undefined settings or unauthorized workspace yields no unauthorized suggestions.
    expect(derivePreferenceSuggestions(undefined)).toEqual([]);
    const baseSettings = makeSettings({ workspaceIds: ['ws-main'] });
    const initial = derivePreferenceSuggestions(baseSettings);
    expect(initial).toHaveLength(1);
    expect(initial[0]?.workspaceId).toBe('ws-main');

    // Disabled policy or mode:'off' policy does NOT suppress.
    expect(
      derivePreferenceSuggestions(
        makeSettings({
          policies: [makePolicy({ enabled: false })],
        }),
      ),
    ).toHaveLength(1);
    expect(
      derivePreferenceSuggestions(
        makeSettings({
          policies: [makePolicy({ enabled: true, mode: 'off' })],
        }),
      ),
    ).toHaveLength(1);

    // Enabled policy missing playbook or mismatched prSignal does NOT suppress.
    expect(
      derivePreferenceSuggestions(
        makeSettings({
          policies: [makePolicy({ allowedPlaybooks: ['maintain_pr'] })],
        }),
      ),
    ).toHaveLength(1);
    expect(
      derivePreferenceSuggestions(
        makeSettings({
          policies: [makePolicy({ prSignals: ['conflict'] })],
        }),
      ),
    ).toHaveLength(1);

    // Enabled policy covering exact pattern (or unfiltered prSignals) suppresses it.
    expect(
      derivePreferenceSuggestions(makeSettings({ policies: [makePolicy()] })),
    ).toEqual([]);
    expect(
      derivePreferenceSuggestions(
        makeSettings({ policies: [makePolicy({ prSignals: undefined })] }),
      ),
    ).toEqual([]);

    // Dismissing persists suppression across reloads.
    const patternKey = initial[0]!.patternKey;
    expect(dismissPreferenceSuggestion(patternKey, 5_000)).toBe(true);
    expect(derivePreferenceSuggestions(baseSettings)).toEqual([]);
  });

  it('orders suggestions by approvalCount desc, then lastApprovedAt desc', () => {
    const settings = makeSettings();
    for (let i = 0; i < 3; i += 1) {
      recordPreferenceApproval({
        workspaceId: 'ws-main',
        caseId: `a-${i}`,
        decisionId: `da-${i}`,
        action: 'dispatch_playbook',
        playbookId: 'diagnose_pr_readonly',
        eventKind: 'pr_attention',
        approvedAt: 1_000 + i,
      });
    }
    for (let i = 0; i < 4; i += 1) {
      recordPreferenceApproval({
        workspaceId: 'ws-main',
        caseId: `b-${i}`,
        decisionId: `db-${i}`,
        action: 'create_session',
        eventKind: 'turn_errored',
        approvedAt: 500 + i,
      });
    }
    for (let i = 0; i < 3; i += 1) {
      recordPreferenceApproval({
        workspaceId: 'ws-main',
        caseId: `c-${i}`,
        decisionId: `dc-${i}`,
        action: 'dismiss_event',
        eventKind: 'pr_merged_cleanup',
        approvedAt: 5_000 + i,
      });
    }

    const suggestions = derivePreferenceSuggestions(settings);
    expect(suggestions.map((s) => s.action)).toEqual([
      'create_session',
      'dismiss_event',
      'dispatch_playbook',
    ]);
  });

  it('builds safe assist/disabled draft policies with unique IDs and schema-compliant fields', () => {
    const prSuggestion: InboxPreferenceSuggestion = {
      patternKey:
        '["ws-main","pr_attention","failingCi","dispatch_playbook","investigate_pr_ci"]',
      workspaceId: 'ws-main',
      eventKind: 'pr_attention',
      prSignal: 'failingCi',
      action: 'dispatch_playbook',
      playbookId: 'investigate_pr_ci',
      approvalCount: 3,
      lastApprovedAt: 3_000,
    };

    const first = buildDraftPolicyFromSuggestion(prSuggestion, []);
    expect(first).toEqual({
      id: first.id,
      name: 'Assist: pr_attention (failingCi) -> investigate_pr_ci',
      enabled: false,
      workspaceIds: ['ws-main'],
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['dispatch_playbook'],
      allowedPlaybooks: ['investigate_pr_ci'],
    });
    expect(first.id.trim().length).toBeGreaterThan(0);

    const second = buildDraftPolicyFromSuggestion(prSuggestion, [first.id]);
    expect(second.id).toBe(`${first.id}-2`);
    expect(second.mode).toBe('assist');
    expect(second.enabled).toBe(false);

    // Non-pr_attention never includes prSignals even if supplied.
    const nonPr = buildDraftPolicyFromSuggestion(
      {
        patternKey: '["ws-main","turn_errored","","create_session",""]',
        workspaceId: 'ws-main',
        eventKind: 'turn_errored',
        prSignal: 'failingCi',
        action: 'create_session',
        approvalCount: 3,
        lastApprovedAt: 4_000,
      },
      [],
    );
    expect(nonPr.prSignals).toBeUndefined();
    expect(nonPr.allowedPlaybooks).toEqual([]);
    expect(nonPr.mode).toBe('assist');
    expect(nonPr.enabled).toBe(false);

    // Fail-closed on unsafe actions or missing playbookId.
    expect(() =>
      buildDraftPolicyFromSuggestion(
        {
          ...prSuggestion,
          action:
            'archive_session' as unknown as InboxPreferenceSuggestion['action'],
        },
        [],
      ),
    ).toThrow();
    expect(() =>
      buildDraftPolicyFromSuggestion(
        {
          ...prSuggestion,
          playbookId: undefined,
        },
        [],
      ),
    ).toThrow();
  });

  it('caps stored events at MAX_PREFERENCE_EVENTS and dismissed patterns at MAX_DISMISSED_PATTERNS', () => {
    for (let i = 0; i < MAX_PREFERENCE_EVENTS + 15; i += 1) {
      recordPreferenceApproval({
        workspaceId: 'ws-main',
        caseId: `case-${i}`,
        decisionId: `dec-${i}`,
        action: 'dismiss_event',
        eventKind: 'turn_completed',
        approvedAt: 1_000 + i,
      });
    }
    const rawAfterEvents = window.localStorage.getItem(
      PREFERENCE_SIGNALS_STORAGE_KEY,
    );
    const parsedEvents = JSON.parse(rawAfterEvents!) as {
      events: Array<{ caseId: string }>;
    };
    expect(parsedEvents.events).toHaveLength(MAX_PREFERENCE_EVENTS);
    expect(parsedEvents.events[0]?.caseId).toBe('case-15');
    expect(parsedEvents.events.at(-1)?.caseId).toBe(
      `case-${MAX_PREFERENCE_EVENTS + 14}`,
    );

    for (let i = 0; i < MAX_DISMISSED_PATTERNS + 12; i += 1) {
      dismissPreferenceSuggestion(`pattern-${i}`, 10_000 + i);
    }
    // Re-dismissing an existing pattern updates without duplicating.
    dismissPreferenceSuggestion(
      `pattern-${MAX_DISMISSED_PATTERNS + 11}`,
      99_999,
    );

    const rawAfterDismissed = window.localStorage.getItem(
      PREFERENCE_SIGNALS_STORAGE_KEY,
    );
    const parsedDismissed = JSON.parse(rawAfterDismissed!) as {
      dismissed: Array<{ patternKey: string }>;
    };
    expect(parsedDismissed.dismissed).toHaveLength(MAX_DISMISSED_PATTERNS);
    expect(parsedDismissed.dismissed[0]?.patternKey).toBe('pattern-12');
    expect(parsedDismissed.dismissed.at(-1)?.patternKey).toBe(
      `pattern-${MAX_DISMISSED_PATTERNS + 11}`,
    );
  });

  it('defends against prototype pollution, malformed storage payloads, and storage write failures', () => {
    expect(
      recordPreferenceApproval({
        workspaceId: '__proto__',
        caseId: 'c1',
        decisionId: 'd1',
        action: 'dismiss_event',
        eventKind: 'turn_completed',
      }),
    ).toBe(false);
    expect(dismissPreferenceSuggestion('constructor')).toBe(false);
    expect(dismissPreferenceSuggestion('prototype')).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(
      recordPreferenceApproval({
        workspaceId: 'alpha\u0007',
        caseId: 'c1',
        decisionId: 'd1',
        action: 'create_session',
        eventKind: 'turn_errored',
      }),
    ).toBe(false);
    expect(
      recordPreferenceApproval({
        workspaceId: 'alpha',
        caseId: 'bad\u0007case',
        decisionId: 'd1',
        action: 'create_session',
        eventKind: 'turn_errored',
      }),
    ).toBe(false);
    expect(() =>
      buildDraftPolicyFromSuggestion(
        {
          patternKey: '["alpha","turn_errored","","create_session",""]',
          workspaceId: 'alpha\u0007',
          eventKind: 'turn_errored',
          action: 'create_session',
          approvalCount: 3,
          lastApprovedAt: 1,
        },
        [],
      ),
    ).toThrow();

    window.localStorage.setItem(
      PREFERENCE_SIGNALS_STORAGE_KEY,
      '{"version":1,"__proto__":{"polluted":true},"events":[{"workspaceId":"__proto__","caseId":"c1","decisionId":"d1","action":"dismiss_event","eventKind":"turn_completed","approvedAt":1}],"dismissed":[{"patternKey":"__proto__","dismissedAt":1}]}',
    );
    expect(derivePreferenceSuggestions(makeSettings())).toEqual([]);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    // Corrupt JSON degrades to empty state cleanly.
    window.localStorage.setItem(PREFERENCE_SIGNALS_STORAGE_KEY, '{broken');
    expect(derivePreferenceSuggestions(makeSettings())).toEqual([]);

    // localStorage.setItem throwing falls back to in-memory state and recovers later.
    window.localStorage.clear();
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });

    for (let i = 0; i < 3; i += 1) {
      expect(
        recordPreferenceApproval({
          workspaceId: 'ws-main',
          caseId: `mem-${i}`,
          decisionId: `md-${i}`,
          action: 'create_session',
          eventKind: 'turn_completed',
          approvedAt: 1_000 + i,
        }),
      ).toBe(true);
    }
    expect(derivePreferenceSuggestions(makeSettings())).toHaveLength(1);

    // When storage becomes writable again, next write persists everything back.
    setItemSpy.mockRestore();
    const patternKey =
      derivePreferenceSuggestions(makeSettings())[0]!.patternKey;
    expect(dismissPreferenceSuggestion(patternKey, 9_000)).toBe(true);
    const persisted = window.localStorage.getItem(
      PREFERENCE_SIGNALS_STORAGE_KEY,
    );
    expect(persisted).not.toBeNull();
    expect(derivePreferenceSuggestions(makeSettings())).toEqual([]);
  });

  it('usePreferenceStoreState uses event-driven caching with zero localStorage.getItem on unrelated re-renders', () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');

    const disabledHook = renderHook(() => usePreferenceStoreState(false));
    expect(disabledHook.result.current.events).toEqual([]);
    expect(getItemSpy).not.toHaveBeenCalled();
    disabledHook.unmount();

    const { result, rerender } = renderHook(
      ({ count }: { count: number }) => {
        void count;
        return usePreferenceStoreState(true);
      },
      { initialProps: { count: 0 } },
    );

    const callsAfterMount = getItemSpy.mock.calls.length;
    rerender({ count: 1 });
    rerender({ count: 2 });
    rerender({ count: 3 });
    expect(getItemSpy.mock.calls.length).toBe(callsAfterMount);

    act(() => {
      recordPreferenceApproval({
        workspaceId: 'ws-main',
        caseId: 'hook-1',
        decisionId: 'hd-1',
        action: 'create_session',
        eventKind: 'turn_errored',
        approvedAt: 1_000,
      });
    });
    expect(result.current.events).toHaveLength(1);

    const callsAfterWrite = getItemSpy.mock.calls.length;
    rerender({ count: 4 });
    rerender({ count: 5 });
    expect(getItemSpy.mock.calls.length).toBe(callsAfterWrite);

    // Cross-tab storage event refreshes state cleanly.
    const externalPayload = JSON.stringify({
      version: 1,
      events: [],
      dismissed: [{ patternKey: 'ext-pattern', dismissedAt: 50_000 }],
    });
    window.localStorage.setItem(
      PREFERENCE_SIGNALS_STORAGE_KEY,
      externalPayload,
    );
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: PREFERENCE_SIGNALS_STORAGE_KEY }),
      );
    });
    expect(result.current.events).toHaveLength(0);
    expect(result.current.dismissed).toEqual([
      { patternKey: 'ext-pattern', dismissedAt: 50_000 },
    ]);
  });

  it('reloads externally written approvals when the first subscriber remounts', () => {
    const first = renderHook(() => usePreferenceStoreState(true));
    expect(first.result.current.events).toEqual([]);
    first.unmount();

    window.localStorage.setItem(
      PREFERENCE_SIGNALS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        events: [
          {
            workspaceId: 'ws-main',
            caseId: 'external-case',
            decisionId: 'external-decision',
            action: 'create_session',
            eventKind: 'turn_errored',
            approvedAt: 7_000,
          },
        ],
        dismissed: [],
      }),
    );

    const second = renderHook(() => usePreferenceStoreState(true));
    expect(second.result.current.events).toEqual([
      expect.objectContaining({
        workspaceId: 'ws-main',
        caseId: 'external-case',
        eventKind: 'turn_errored',
        action: 'create_session',
      }),
    ]);
  });

  it('keeps collision-free keys, supports non-ASCII workspace draft IDs, and degrades when localStorage getter throws', () => {
    // Distinct tuples that would collide under naive colon-joined keys remain distinct.
    expect(
      recordPreferenceApproval({
        workspaceId: 'a:b',
        caseId: 'c',
        decisionId: 'd',
        action: 'create_session',
        eventKind: 'turn_completed',
        approvedAt: 1_000,
      }),
    ).toBe(true);
    expect(
      recordPreferenceApproval({
        workspaceId: 'a',
        caseId: 'b:c',
        decisionId: 'd',
        action: 'create_session',
        eventKind: 'turn_completed',
        approvedAt: 1_001,
      }),
    ).toBe(true);

    // Non-ASCII workspace ID still yields a valid non-empty policy ID.
    const draft = buildDraftPolicyFromSuggestion(
      {
        patternKey: '["工作区","turn_completed","","dismiss_event",""]',
        workspaceId: '工作区',
        eventKind: 'turn_completed',
        action: 'dismiss_event',
        approvalCount: 3,
        lastApprovedAt: 2_000,
      },
      [],
    );
    expect(draft.id.trim().length).toBeGreaterThan(0);
    expect(draft.workspaceIds).toEqual(['工作区']);
    expect(draft.mode).toBe('assist');
    expect(draft.enabled).toBe(false);

    // If window.localStorage getter throws SecurityError, hook & store stay operational in memory.
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      window,
      'localStorage',
    );
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    try {
      const { result } = renderHook(() => usePreferenceStoreState(true));
      const beforeCount = result.current.events.length;
      act(() => {
        expect(
          recordPreferenceApproval({
            workspaceId: 'ws-main',
            caseId: 'sec-case',
            decisionId: 'sec-dec',
            action: 'dismiss_event',
            eventKind: 'turn_completed',
            approvedAt: 9_000,
          }),
        ).toBe(true);
      });
      expect(result.current.events.length).toBe(beforeCount + 1);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, 'localStorage', originalDescriptor);
      }
    }
  });

  it('isolates approvals and dismissals per daemon origin for the same workspace id', () => {
    const originA = 'https://daemon-a.example';
    const originB = 'https://daemon-b.example';
    const settings = makeSettings({ workspaceIds: ['alpha'] });
    for (const [origin, prefix] of [
      [originA, 'a'],
      [originB, 'b'],
    ] as const) {
      for (let i = 0; i < 3; i += 1) {
        expect(
          recordPreferenceApproval(
            {
              workspaceId: 'alpha',
              caseId: `${prefix}-${i}`,
              decisionId: `dec-${prefix}-${i}`,
              action: 'create_session',
              eventKind: 'turn_errored',
              approvedAt: 1_000 + i,
            },
            origin,
          ),
        ).toBe(true);
      }
    }
    expect(
      window.localStorage.getItem(PREFERENCE_SIGNALS_STORAGE_KEY),
    ).toBeNull();
    expect(preferenceStorageKey(originA)).not.toBe(
      preferenceStorageKey(originB),
    );
    const aSuggestions = derivePreferenceSuggestions(
      settings,
      undefined,
      originA,
    );
    const bSuggestions = derivePreferenceSuggestions(
      settings,
      undefined,
      originB,
    );
    expect(aSuggestions).toHaveLength(1);
    expect(bSuggestions).toHaveLength(1);

    expect(
      dismissPreferenceSuggestion(aSuggestions[0]!.patternKey, 5_000, originA),
    ).toBe(true);
    expect(derivePreferenceSuggestions(settings, undefined, originA)).toEqual(
      [],
    );
    expect(
      derivePreferenceSuggestions(settings, undefined, originB),
    ).toHaveLength(1);

    expect(
      dismissPreferenceSuggestion(bSuggestions[0]!.patternKey, 6_000, originB),
    ).toBe(true);
    expect(derivePreferenceSuggestions(settings, undefined, originB)).toEqual(
      [],
    );
  });

  it('isolates hook store subscriptions per daemon origin', () => {
    const originA = 'https://hook-a.example';
    const originB = 'https://hook-b.example';
    const first = renderHook(() => usePreferenceStoreState(true, originA));
    const second = renderHook(() => usePreferenceStoreState(true, originB));
    act(() => {
      recordPreferenceApproval(
        {
          workspaceId: 'alpha',
          caseId: 'hook-a',
          decisionId: 'dec-a',
          action: 'create_session',
          eventKind: 'turn_errored',
          approvedAt: 1_000,
        },
        originA,
      );
    });
    expect(first.result.current.events).toHaveLength(1);
    expect(second.result.current.events).toEqual([]);
    expect(
      window.localStorage.getItem(preferenceStorageKey(originB)),
    ).toBeNull();
  });
});
