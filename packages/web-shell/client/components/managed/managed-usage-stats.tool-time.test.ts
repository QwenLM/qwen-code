/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  ManagedDiagnosticActivityStats,
  ManagedDiagnosticStats,
} from './managed-agent-provider';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import { managedDiagnosticStatsToPanelSnapshot } from './managed-usage-stats';

type ActivityMetrics = NonNullable<
  ManagedDiagnosticActivityStats['statistics']
>['tools'];

function makeMetrics(
  overrides: Partial<ActivityMetrics> = {},
): ActivityMetrics {
  return {
    requested: 0,
    admission: { allowed: 0, denied: 0, invalid: 0, unknown: 0 },
    execution: {
      not_started: 0,
      running: 0,
      success: 0,
      error: 0,
      cancelled: 0,
      unknown: 0,
    },
    delivery: {
      pending: 0,
      complete: 0,
      partial: 0,
      unavailable: 0,
      unknown: 0,
    },
    ...overrides,
  };
}

function makeTimedMetrics(
  count: number,
  durationMs: string,
  options: {
    samples?: string;
    attributedMs?: string;
    overlapMs?: string;
    error?: number;
    cancelled?: number;
    denied?: number;
    notStarted?: number;
  } = {},
): ActivityMetrics {
  const err = options.error ?? 0;
  const cancelled = options.cancelled ?? 0;
  const denied = options.denied ?? 0;
  const notStarted = options.notStarted ?? denied;
  const success = Math.max(0, count - err - cancelled - notStarted);
  return makeMetrics({
    requested: count,
    admission: {
      allowed: Math.max(0, count - denied),
      denied,
      invalid: 0,
      unknown: 0,
    },
    execution: {
      not_started: notStarted,
      running: 0,
      success,
      error: err,
      cancelled,
      unknown: 0,
    },
    timing: {
      executionDurationMs: durationMs,
      executionDurationSamples: options.samples ?? String(count - notStarted),
      attributedMs: options.attributedMs ?? durationMs,
      overlapMs: options.overlapMs ?? '0',
    },
  });
}

function makeActivity(
  overrides: Partial<ManagedDiagnosticActivityStats> = {},
): ManagedDiagnosticActivityStats {
  const zero = makeMetrics();
  const read = makeTimedMetrics(2, '450');
  return {
    schemaVersion: 1,
    sessionId: 's1',
    scope: 'self',
    readRevision: '12',
    coverageStartSequence: '1',
    coveredThroughSequence: '20',
    startedAt: 1_700_000_000_000,
    availability: 'available',
    coverageReasons: [],
    statistics: {
      tools: read,
      files: zero,
      fileOperations: { read: zero, write: zero, edit: zero },
      skills: zero,
      skillLoads: zero,
      extensionCommands: zero,
      toolBuckets: [
        { key: 'builtin:read_file', name: 'builtin: read_file', metrics: read },
      ],
      skillBuckets: [],
      otherTools: zero,
      otherSkills: zero,
    },
    ...overrides,
  };
}

const labels = {
  aggregate: 'All models',
  overflow: 'Other models',
  otherTools: 'Other tools',
};

describe('managedDiagnosticStatsToPanelSnapshot — activity tool timing', () => {
  it('strips hosted:/builtin:/mcp: prefixes, disambiguates duplicate names, and isolates MCP wrapper names', () => {
    const read = makeTimedMetrics(2, '400');
    const shell = makeTimedMetrics(1, '900', { error: 1 });
    const mcpQuery1 = makeTimedMetrics(1, '120');
    const mcpQuery2 = makeTimedMetrics(2, '80');
    const mcpAgent = makeTimedMetrics(1, '200');
    const other = makeTimedMetrics(1, '50');
    const activity = makeActivity({
      statistics: {
        ...makeActivity().statistics!,
        tools: makeTimedMetrics(8, '1750', { error: 1 }),
        toolBuckets: [
          {
            key: 'builtin:read_file',
            name: 'builtin: read_file',
            metrics: read,
          },
          {
            key: 'hosted:run_shell_command',
            name: 'hosted: run_shell_command',
            metrics: shell,
          },
          { key: 'mcp:s1:query', name: 'mcp: query', metrics: mcpQuery1 },
          { key: 'mcp:s2:query', name: 'mcp: query', metrics: mcpQuery2 },
          { key: 'mcp:s1:agent', name: 'mcp: agent', metrics: mcpAgent },
        ],
        otherTools: other,
      },
    });
    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      diagnosticStats,
      labels,
      { activityStats: activity },
    );
    expect(snapshot.toolTimingScope).toBe('execution_only');
    expect(snapshot.toolTimingPartial).toBeUndefined();
    expect(snapshot.tools?.totalCalls).toBe(8);
    expect(snapshot.tools?.totalFail).toBe(1);
    expect(snapshot.tools?.totalDurationMs).toBe(1_750);
    expect(snapshot.tools?.byName).toEqual({
      read_file: {
        count: 2,
        success: 2,
        fail: 0,
        durationMs: 400,
        timing: { attributedMs: 400, overlapMs: 0 },
      },
      run_shell_command: {
        count: 1,
        success: 0,
        fail: 1,
        durationMs: 900,
        timing: { attributedMs: 900, overlapMs: 0 },
      },
      'mcp:s1:query': {
        count: 1,
        success: 1,
        fail: 0,
        durationMs: 120,
        label: 'query',
        timing: { attributedMs: 120, overlapMs: 0 },
      },
      'mcp:s2:query': {
        count: 2,
        success: 2,
        fail: 0,
        durationMs: 80,
        label: 'query',
        timing: { attributedMs: 80, overlapMs: 0 },
      },
      'mcp:s1:agent': {
        count: 1,
        success: 1,
        fail: 0,
        durationMs: 200,
        label: 'agent',
        timing: { attributedMs: 200, overlapMs: 0 },
      },
      other: {
        count: 1,
        success: 1,
        fail: 0,
        durationMs: 50,
        label: 'Other tools',
        timing: { attributedMs: 50, overlapMs: 0 },
      },
    });
  });

  it('keeps hosted: agent on the canonical wrapper key even alongside mcp: agent', () => {
    const hostedAgent = makeTimedMetrics(1, '800', {
      attributedMs: '200',
      overlapMs: '600',
    });
    const mcpAgent = makeTimedMetrics(1, '150');
    const activity = makeActivity({
      statistics: {
        ...makeActivity().statistics!,
        tools: makeTimedMetrics(2, '950'),
        toolBuckets: [
          {
            key: 'hosted:agent',
            name: 'hosted: agent',
            metrics: hostedAgent,
          },
          {
            key: 'mcp:srv:agent',
            name: 'mcp: agent',
            metrics: mcpAgent,
          },
        ],
      },
    });
    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      diagnosticStats,
      labels,
      { activityStats: activity },
    );
    expect(snapshot.tools?.byName?.agent).toEqual({
      count: 1,
      success: 1,
      fail: 0,
      durationMs: 800,
      timing: { attributedMs: 200, overlapMs: 600 },
    });
    expect(snapshot.tools?.byName?.['mcp:srv:agent']).toEqual({
      count: 1,
      success: 1,
      fail: 0,
      durationMs: 150,
      label: 'agent',
      timing: { attributedMs: 150, overlapMs: 0 },
    });
  });

  it('guards unsafe prototype property names when building byName', () => {
    const bucket = makeTimedMetrics(1, '10');
    const activity = makeActivity({
      statistics: {
        ...makeActivity().statistics!,
        tools: bucket,
        toolBuckets: [
          { key: '__proto__', name: 'mcp: __proto__', metrics: bucket },
        ],
      },
    });
    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      diagnosticStats,
      labels,
      { activityStats: activity },
    );
    expect(
      Object.prototype.hasOwnProperty.call(
        snapshot.tools!.byName!,
        'tool:__proto__',
      ),
    ).toBe(true);
    expect(snapshot.tools!.byName!['tool:__proto__']!.label).toBe('__proto__');
  });

  it('does not falsely flag partial when denied calls were never started', () => {
    const read = makeTimedMetrics(1, '120');
    const deniedEdit = makeMetrics({
      requested: 1,
      admission: { allowed: 0, denied: 1, invalid: 0, unknown: 0 },
      execution: {
        not_started: 1,
        running: 0,
        success: 0,
        error: 0,
        cancelled: 0,
        unknown: 0,
      },
    });
    const activity = makeActivity({
      statistics: {
        ...makeActivity().statistics!,
        tools: makeMetrics({ requested: 2 }),
        toolBuckets: [
          {
            key: 'builtin:read_file',
            name: 'builtin: read_file',
            metrics: read,
          },
          { key: 'builtin:edit', name: 'builtin: edit', metrics: deniedEdit },
        ],
      },
    });
    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      diagnosticStats,
      labels,
      { activityStats: activity },
    );
    expect(snapshot.toolTimingPartial).toBeUndefined();
    expect(snapshot.tools?.totalCalls).toBe(2);
    expect(snapshot.tools?.totalFail).toBe(1);
  });

  it('fails closed to tools: undefined on foreign session, bad schema, unavailable status, or zero measured samples', () => {
    const unmeasured = makeActivity({
      statistics: {
        ...makeActivity().statistics!,
        toolBuckets: [
          {
            key: 'builtin:read_file',
            name: 'builtin: read_file',
            metrics: makeMetrics({
              requested: 3,
              execution: {
                not_started: 0,
                running: 0,
                success: 3,
                error: 0,
                cancelled: 0,
                unknown: 0,
              },
            }),
          },
        ],
      },
    });
    for (const bad of [
      null,
      undefined,
      makeActivity({ sessionId: 'foreign-session' }),
      makeActivity({ schemaVersion: 2 as unknown as 1 }),
      makeActivity({ availability: 'unsupported' }),
      makeActivity({ availability: 'not_recorded' }),
      makeActivity({ availability: 'unsupported', statistics: null }),
      makeActivity({ availability: 'not_recorded', statistics: null }),
      unmeasured,
    ]) {
      const snapshot = managedDiagnosticStatsToPanelSnapshot(
        diagnosticStats,
        labels,
        { activityStats: bad },
      );
      expect(snapshot.tools).toBeUndefined();
      expect(snapshot.toolTimingScope).toBeUndefined();
      expect(snapshot.toolTimingPartial).toBeUndefined();
      expect(snapshot.unavailable).toBeUndefined();
    }
  });

  it('saturates BigInt counters exceeding MAX_SAFE_INTEGER and rejects malformed strings without NaN', () => {
    const huge = makeTimedMetrics(2, '9999999999999999999999999', {
      samples: '2',
      attributedMs: '9999999999999999999999999',
      overlapMs: '0',
    });
    const secondHuge = makeTimedMetrics(1, '9007199254740991', {
      samples: '1',
      attributedMs: '9007199254740991',
      overlapMs: '0',
    });
    const malformed = makeTimedMetrics(1, '-10', {
      samples: 'NaN',
      attributedMs: '1.5',
      overlapMs: 'abc',
    });
    const corruptedOverlap = makeTimedMetrics(1, '100', {
      samples: '1',
      attributedMs: '90',
      overlapMs: '500',
    });
    const activity = makeActivity({
      statistics: {
        ...makeActivity().statistics!,
        tools: makeMetrics({ requested: 5 }),
        toolBuckets: [
          { key: 'a', name: 'builtin: a', metrics: huge },
          { key: 'b', name: 'builtin: b', metrics: secondHuge },
          { key: 'c', name: 'builtin: c', metrics: malformed },
          { key: 'd', name: 'builtin: d', metrics: corruptedOverlap },
        ],
      },
    });
    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      diagnosticStats,
      labels,
      { activityStats: activity },
    );
    expect(snapshot.toolTimingPartial).toBe(true);
    expect(snapshot.tools?.totalDurationMs).toBe(Number.MAX_SAFE_INTEGER);
    expect(snapshot.tools?.byName?.a?.durationMs).toBe(Number.MAX_SAFE_INTEGER);
    expect(snapshot.tools?.byName?.c?.durationMs).toBe(0);
    expect(Number.isNaN(snapshot.tools?.byName?.c?.durationMs)).toBe(false);
    expect(snapshot.tools?.byName?.d?.timing).toEqual({
      attributedMs: 0,
      overlapMs: 100,
    });
  });

  it('projects subtree rollup attributedMs/overlapMs and stats rollup sources only when includeChildren is enabled', () => {
    const statsWithRollup: ManagedDiagnosticStats = {
      ...diagnosticStats,
      rollup: {
        scope: 'subtree',
        availability: 'available',
        childSessionsIncluded: 1,
        childSessionsOmitted: 0,
        truncated: false,
        coverageReasons: [],
        sources: [
          {
            id: 'child-1',
            taskId: 'task-1',
            sessionId: 'child-1',
            name: 'agent · task-1',
            type: 'child_agent',
            depth: 1,
            availability: 'available',
            tokens: {
              prompt: 50,
              candidates: 5,
              total: 55,
              cached: 10,
              thoughts: 0,
            },
            usageKnown: {
              prompt: 1,
              candidates: 1,
              total: 1,
              cached: 1,
              thoughts: 0,
            },
            latencyMs: 500,
          },
          {
            id: 'child-unrecorded',
            taskId: 'task-2',
            sessionId: 'child-unrecorded',
            name: 'agent · task-2',
            type: 'child_agent',
            depth: 1,
            availability: 'not_recorded',
            tokens: {
              prompt: 0,
              candidates: 0,
              total: 0,
              cached: 0,
              thoughts: 0,
            },
            usageKnown: {
              prompt: 0,
              candidates: 0,
              total: 0,
              cached: 0,
              thoughts: 0,
            },
            latencyMs: 0,
          },
        ],
        statistics: diagnosticStats.statistics!,
      },
    };
    const activityWithRollup = makeActivity({
      rollup: {
        scope: 'subtree',
        availability: 'available',
        childSessionsIncluded: 1,
        childSessionsOmitted: 0,
        truncated: false,
        coverageReasons: [],
        totalCalls: '2',
        totalSuccess: '2',
        totalFail: '0',
        totalDurationMs: '2000',
        totalAttributedMs: '800',
        totalOverlapMs: '1200',
        tools: [
          {
            key: 'hosted:agent',
            name: 'agent',
            count: '1',
            success: '1',
            fail: '0',
            durationMs: '1500',
            measuredCount: '1',
            attributedMs: '300',
            overlapMs: '1200',
            timingComplete: true,
          },
          {
            key: 'builtin:read_file',
            name: 'read_file',
            count: '1',
            success: '1',
            fail: '0',
            durationMs: '500',
            measuredCount: '1',
            attributedMs: '500',
            overlapMs: '0',
            timingComplete: true,
          },
        ],
      },
    });

    const selfOnly = managedDiagnosticStatsToPanelSnapshot(
      statsWithRollup,
      labels,
      { activityStats: activityWithRollup, includeChildren: false },
    );
    expect(selfOnly.sources).toBeUndefined();
    expect(selfOnly.tools?.byName?.agent).toBeUndefined();
    expect(selfOnly.tools?.byName?.read_file?.durationMs).toBe(450);

    const subtree = managedDiagnosticStatsToPanelSnapshot(
      statsWithRollup,
      labels,
      { activityStats: activityWithRollup, includeChildren: true },
    );
    expect(subtree.sources).toHaveLength(1);
    expect(subtree.sources?.[0]?.id).toBe('child-1');
    expect(subtree.toolTimingScope).toBe('execution_only');
    expect(subtree.toolTimingPartial).toBeUndefined();
    expect(subtree.tools?.byName?.agent).toEqual({
      count: 1,
      success: 1,
      fail: 0,
      durationMs: 1_500,
      timing: { attributedMs: 300, overlapMs: 1_200 },
    });
    expect(subtree.tools?.byName?.read_file?.durationMs).toBe(500);

    // Falling back to self-scope activity when model rollup has children marks
    // tool timing partial so descendant gaps are never hidden.
    const selfFallback = managedDiagnosticStatsToPanelSnapshot(
      statsWithRollup,
      labels,
      { activityStats: makeActivity(), includeChildren: true },
    );
    expect(selfFallback.tools?.byName?.read_file?.durationMs).toBe(450);
    expect(selfFallback.toolTimingPartial).toBe(true);
  });

  it('marks rollup tool timing partial when timingComplete is false, truncated, or child sessions omitted', () => {
    const baseRollup = {
      scope: 'subtree' as const,
      availability: 'available' as const,
      childSessionsIncluded: 1,
      childSessionsOmitted: 0,
      truncated: false,
      coverageReasons: [] as string[],
      totalCalls: '1',
      totalSuccess: '1',
      totalFail: '0',
      totalDurationMs: '500',
      totalAttributedMs: '500',
      totalOverlapMs: '0',
      tools: [
        {
          key: 'builtin:read_file',
          name: 'read_file',
          count: '1',
          success: '1',
          fail: '0',
          durationMs: '500',
          measuredCount: '1',
          attributedMs: '500',
          overlapMs: '0',
          timingComplete: true,
        },
      ],
    };
    for (const partialRollup of [
      { ...baseRollup, truncated: true },
      { ...baseRollup, childSessionsOmitted: 1 },
      { ...baseRollup, coverageReasons: ['tool_timing_incomplete'] },
      {
        ...baseRollup,
        tools: [{ ...baseRollup.tools[0]!, timingComplete: false }],
      },
    ]) {
      const snapshot = managedDiagnosticStatsToPanelSnapshot(
        diagnosticStats,
        labels,
        {
          activityStats: makeActivity({ rollup: partialRollup }),
          includeChildren: true,
        },
      );
      expect(snapshot.toolTimingPartial).toBe(true);
    }
  });

  it('marks self-scope tool fallback partial when the model rollup is partial or has coverage gaps', () => {
    for (const rollupGap of [
      { availability: 'partial' as const, coverageReasons: [] as string[] },
      {
        availability: 'available' as const,
        coverageReasons: ['child_session_unreadable'],
      },
    ]) {
      const statsWithGap: ManagedDiagnosticStats = {
        ...diagnosticStats,
        rollup: {
          scope: 'subtree',
          childSessionsIncluded: 0,
          childSessionsOmitted: 0,
          truncated: false,
          sources: [],
          statistics: diagnosticStats.statistics!,
          ...rollupGap,
        },
      };
      const snapshot = managedDiagnosticStatsToPanelSnapshot(
        statsWithGap,
        labels,
        { activityStats: makeActivity(), includeChildren: true },
      );
      expect(snapshot.toolTimingPartial).toBe(true);
    }
  });

  it('marks self-scope tool timing partial when activityStats is partial or has coverageReasons', () => {
    for (const selfGap of [
      { availability: 'partial' as const, coverageReasons: [] as string[] },
      {
        availability: 'available' as const,
        coverageReasons: ['activity_projection_rebuilding'],
      },
    ]) {
      const snapshot = managedDiagnosticStatsToPanelSnapshot(
        diagnosticStats,
        labels,
        { activityStats: makeActivity(selfGap) },
      );
      expect(snapshot.tools?.totalCalls).toBe(2);
      expect(snapshot.toolTimingPartial).toBe(true);
    }
  });

  it('preserves canonical agent/workflow keys for real hosted 64-hex wrapper buckets while isolating colliding MCP 64-hex keys', () => {
    const hostedAgentShaKey =
      '97cb5adb62b75f31553cba3e064ea13b130bc333d53a60f5d9eefd05cb62ae73';
    const mcpAgentShaKey = 'f'.repeat(64);

    // Genuine hosted agent bucket alone keeps canonical `agent` key.
    const hostedOnly = managedDiagnosticStatsToPanelSnapshot(
      diagnosticStats,
      labels,
      {
        activityStats: makeActivity({
          rollup: {
            scope: 'subtree',
            availability: 'available',
            childSessionsIncluded: 1,
            childSessionsOmitted: 0,
            truncated: false,
            coverageReasons: [],
            totalCalls: '1',
            totalSuccess: '1',
            totalFail: '0',
            totalDurationMs: '800',
            totalAttributedMs: '200',
            totalOverlapMs: '600',
            tools: [
              {
                key: hostedAgentShaKey,
                name: 'agent',
                count: '1',
                success: '1',
                fail: '0',
                durationMs: '800',
                measuredCount: '1',
                attributedMs: '200',
                overlapMs: '600',
                timingComplete: true,
              },
            ],
          },
        }),
        includeChildren: true,
      },
    );
    expect(hostedOnly.tools?.byName?.agent).toEqual({
      count: 1,
      success: 1,
      fail: 0,
      durationMs: 800,
      timing: { attributedMs: 200, overlapMs: 600 },
    });

    // Untrusted/MCP 64-hex row named `agent` never lands on canonical `agent`.
    const mcpOnly = managedDiagnosticStatsToPanelSnapshot(
      diagnosticStats,
      labels,
      {
        activityStats: makeActivity({
          rollup: {
            scope: 'subtree',
            availability: 'available',
            childSessionsIncluded: 0,
            childSessionsOmitted: 0,
            truncated: false,
            coverageReasons: [],
            totalCalls: '1',
            totalSuccess: '1',
            totalFail: '0',
            totalDurationMs: '400',
            totalAttributedMs: '400',
            totalOverlapMs: '0',
            tools: [
              {
                key: mcpAgentShaKey,
                name: 'agent',
                count: '1',
                success: '1',
                fail: '0',
                durationMs: '400',
                measuredCount: '1',
                attributedMs: '400',
                overlapMs: '0',
                timingComplete: true,
              },
            ],
          },
        }),
        includeChildren: true,
      },
    );
    expect(mcpOnly.tools?.byName?.agent).toBeUndefined();
    expect(mcpOnly.tools?.byName?.[mcpAgentShaKey]).toEqual({
      count: 1,
      success: 1,
      fail: 0,
      durationMs: 400,
      timing: { attributedMs: 400, overlapMs: 0 },
      label: 'agent',
    });

    // When both hosted 64-hex `agent` and MCP 64-hex `agent` appear together,
    // hosted keeps canonical `agent` and MCP stays isolated under its raw key.
    const coexisting = managedDiagnosticStatsToPanelSnapshot(
      diagnosticStats,
      labels,
      {
        activityStats: makeActivity({
          rollup: {
            scope: 'subtree',
            availability: 'available',
            childSessionsIncluded: 1,
            childSessionsOmitted: 0,
            truncated: false,
            coverageReasons: [],
            totalCalls: '2',
            totalSuccess: '2',
            totalFail: '0',
            totalDurationMs: '1200',
            totalAttributedMs: '600',
            totalOverlapMs: '600',
            tools: [
              {
                key: hostedAgentShaKey,
                name: 'agent',
                count: '1',
                success: '1',
                fail: '0',
                durationMs: '800',
                measuredCount: '1',
                attributedMs: '200',
                overlapMs: '600',
                timingComplete: true,
              },
              {
                key: mcpAgentShaKey,
                name: 'agent',
                count: '1',
                success: '1',
                fail: '0',
                durationMs: '400',
                measuredCount: '1',
                attributedMs: '400',
                overlapMs: '0',
                timingComplete: true,
              },
            ],
          },
        }),
        includeChildren: true,
      },
    );
    expect(coexisting.tools?.byName?.agent?.timing).toEqual({
      attributedMs: 200,
      overlapMs: 600,
    });
    expect(coexisting.tools?.byName?.[mcpAgentShaKey]).toEqual({
      count: 1,
      success: 1,
      fail: 0,
      durationMs: 400,
      timing: { attributedMs: 400, overlapMs: 0 },
      label: 'agent',
    });
  });
});
