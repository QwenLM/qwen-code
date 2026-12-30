/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_EXTENSION_RECORD_BODIES,
  MANAGED_TASK_KINDS,
} from './managed-extension-projection.js';
import {
  CHILD_AGENT_STOP_REASONS,
  CHILD_RUN_STOP_REASONS,
  SESSION_DELEGATION_STOP_REASONS,
  isChildSessionRun,
  parseChildRun,
  parseChildShellRun,
  returnsAcceptedResult,
  type AnyChildRun,
} from './managed-child-run-record.js';
import {
  CHILD_NOTIFICATION_SOURCES,
  MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS,
  MANAGED_SESSION_ENABLED_DOMAINS,
  assertManagedSessionChildRunKindEnabled,
  isChildNotificationSource,
} from './managed-session-records.js';

interface Fixture {
  id: string;
  domain: 'child_run';
  /** The fixture template the case merges onto; the domain's own by default. */
  template?: string;
  patch: Record<string, unknown>;
  valid: boolean;
  start: boolean;
  /** The clause substring both validators must report on an invalid case. */
  error?: string;
}
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-child-run-record-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  keys: readonly string[];
  fixedKeys: readonly string[];
  stopReasons: Record<string, readonly string[]>;
  childAgentKeys: readonly string[];
  childAgentFixedKeys: readonly string[];
  childAgentStopReasons: Record<string, readonly string[]>;
  sessionDelegationKeys: readonly string[];
  sessionDelegationFixedKeys: readonly string[];
  sessionDelegationStopReasons: Record<string, readonly string[]>;
  templates: Record<string, Record<string, unknown>>;
  cases: Fixture[];
  successors: Array<
    Omit<Fixture, 'patch' | 'start'> & {
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }
  >;
};

function merge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const value = structuredClone(base ?? {});
  for (const [key, replacement] of Object.entries(patch)) {
    value[key] =
      replacement !== null &&
      typeof replacement === 'object' &&
      !Array.isArray(replacement)
        ? merge(
            value[key] as Record<string, unknown>,
            replacement as Record<string, unknown>,
          )
        : replacement;
  }
  return value;
}

/** Resolves a fixture's template, or fails loudly: a silent miss degenerates. */
function templateOf(fixture: {
  id: string;
  domain: string;
  template?: string;
}) {
  const name = fixture.template ?? fixture.domain;
  const template = fixtures.templates[name];
  if (template === undefined) {
    throw new Error(`fixture ${fixture.id} names an unknown template`);
  }
  return template;
}

describe('managed-child-run-record/1 shared contract', () => {
  it('projects per-kind tasks behind a per-kind enablement gate', () => {
    // H4b admitted the child_agent kind, H3's enablement (#13856) admitted
    // shell and the workflow runtime slice (#13803) admits the workflow
    // kind with its runtime in place; the domain itself still stays off the
    // plain enabled list.
    const body = MANAGED_EXTENSION_RECORD_BODIES.child_run!;
    expect(
      body.taskKindOf(parseChildRun(fixtures.templates['child_run'])),
    ).toBe('background_shell');
    expect(
      body.taskKindOf(parseChildRun(fixtures.templates['child_agent'])),
    ).toBe('child_agent');
    expect(body.taskKindOf(parseChildRun(fixtures.templates['workflow']))).toBe(
      'workflow',
    );
    expect(MANAGED_TASK_KINDS).toContain('background_shell');
    expect(MANAGED_TASK_KINDS).toContain('child_agent');
    expect(MANAGED_TASK_KINDS).toContain('workflow');
    expect(MANAGED_SESSION_ENABLED_DOMAINS).not.toContain('child_run');
    expect(MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS).toEqual([
      'child_agent',
      'shell',
      'workflow',
    ]);
    expect(() =>
      assertManagedSessionChildRunKindEnabled('child_agent'),
    ).not.toThrow();
    expect(() =>
      assertManagedSessionChildRunKindEnabled('shell'),
    ).not.toThrow();
    expect(() =>
      assertManagedSessionChildRunKindEnabled('workflow'),
    ).not.toThrow();
    expect(() => assertManagedSessionChildRunKindEnabled('unknown')).toThrow(
      'domain child_run kind unknown is registered but not enabled for submission.',
    );
    // Only child Sessions post acceptance notifications: an enabled
    // background shell run never rides the child wake predicates.
    expect(CHILD_NOTIFICATION_SOURCES).toEqual([
      'child_agent',
      'workflow',
      'session_delegation',
    ]);
    expect(isChildNotificationSource('shell')).toBe(false);
  });

  it('projects a delegation that no Harness may submit yet', () => {
    const delegation = parseChildRun(fixtures.templates['session_delegation']);
    expect(
      MANAGED_EXTENSION_RECORD_BODIES.child_run!.taskKindOf(delegation),
    ).toBe('session_delegation');
    expect(() =>
      assertManagedSessionChildRunKindEnabled('session_delegation'),
    ).toThrow(
      'domain child_run kind session_delegation is registered but not enabled for submission.',
    );
  });

  it('pins the closed keys and the closed stop-reason vocabulary', () => {
    expect([...fixtures.keys].sort()).toEqual(
      [
        'commandRef',
        'exitCode',
        'exitSignal',
        'kind',
        'outputRef',
        'ownerScopeId',
        'run',
        'shellId',
        'startReceiptRef',
        'stopReason',
        'stopRequested',
      ].sort(),
    );
    expect([...fixtures.fixedKeys].sort()).toEqual(
      ['commandRef', 'kind', 'ownerScopeId', 'shellId'].sort(),
    );
    expect(fixtures.stopReasons).toEqual({
      settled: [...CHILD_RUN_STOP_REASONS.settled],
      failed: [...CHILD_RUN_STOP_REASONS.failed],
      cancelled: [...CHILD_RUN_STOP_REASONS.cancelled],
    });
    expect(fixtures.childAgentKeys).toEqual(
      [
        'childRunId',
        'childSessionId',
        'completion',
        'depth',
        'inputRef',
        'kind',
        'ownerScopeId',
        'predecessorChildRunId',
        'resultRef',
        'resultVersion',
        'rootSessionId',
        'run',
        'stopReason',
        'stopRequested',
        'terminalReceiptRef',
        'workspaceMode',
        'workingDirectory',
      ].sort(),
    );
    expect(fixtures.childAgentFixedKeys).toEqual(
      [
        'childRunId',
        'completion',
        'depth',
        'inputRef',
        'kind',
        'ownerScopeId',
        'predecessorChildRunId',
        'rootSessionId',
        'workspaceMode',
        'workingDirectory',
      ].sort(),
    );
    expect(fixtures.childAgentStopReasons).toEqual({
      settled: [...CHILD_AGENT_STOP_REASONS.settled],
      failed: [...CHILD_AGENT_STOP_REASONS.failed],
      cancelled: [...CHILD_AGENT_STOP_REASONS.cancelled],
    });
    expect(fixtures.sessionDelegationKeys).toEqual(
      Object.keys(fixtures.templates['session_delegation']!).sort(),
    );
    expect(fixtures.sessionDelegationFixedKeys).toEqual([
      'childRunId',
      'completion',
      'inputRef',
      'kind',
      'ownerScopeId',
      'targetWorkspaceId',
    ]);
    expect(fixtures.sessionDelegationStopReasons).toEqual({
      settled: [...SESSION_DELEGATION_STOP_REASONS.settled],
      failed: [...SESSION_DELEGATION_STOP_REASONS.failed],
      cancelled: [...SESSION_DELEGATION_STOP_REASONS.cancelled],
    });
  });

  it.each(fixtures.cases)('$id', (fixture) => {
    const body = MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!;
    const record = merge(templateOf(fixture), fixture.patch);
    if (fixture.valid) {
      const parsed = body.parse(record);
      // The committed body round-trips the input and is deeply frozen.
      expect(parsed.record).toEqual(record);
      expect(Object.isFrozen(parsed.record)).toBe(true);
      for (const value of Object.values(
        parsed.record as Record<string, unknown>,
      )) {
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value)
        ) {
          expect(Object.isFrozen(value)).toBe(true);
        }
      }
    } else {
      // Every invalid case names the clause that must refuse it, so a
      // masked guard can never slip a fixture green.
      expect(() => body.parse(record)).toThrow(fixture.error as string);
    }
    expect(body.isStart(record)).toBe(fixture.start);
  });

  it.each(fixtures.successors)('$id', (fixture) => {
    const template = templateOf(fixture);
    expect(
      MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!.isSuccessor(
        merge(template, fixture.before),
        merge(template, fixture.after),
      ),
    ).toBe(fixture.valid);
  });

  it('classifies each child Session kind by name', () => {
    expect(
      isChildSessionRun(parseChildRun(fixtures.templates['child_agent'])),
    ).toBe(true);
    expect(
      isChildSessionRun(parseChildRun(fixtures.templates['workflow'])),
    ).toBe(true);
    expect(
      isChildSessionRun(parseChildRun(fixtures.templates['child_run'])),
    ).toBe(false);
    // A delegation's target is no child Session, but its result comes back
    // through the same acceptance.
    const delegation = parseChildRun(fixtures.templates['session_delegation']);
    expect(isChildSessionRun(delegation)).toBe(false);
    expect(returnsAcceptedResult(delegation)).toBe(true);
    expect(
      returnsAcceptedResult(parseChildRun(fixtures.templates['child_agent'])),
    ).toBe(true);
    expect(
      returnsAcceptedResult(parseChildRun(fixtures.templates['child_run'])),
    ).toBe(false);
    // The parse refuses any other kind before this runs; past it, an
    // unlisted kind still joins no child Session rule by default.
    expect(
      isChildSessionRun({
        ...parseChildRun(fixtures.templates['child_agent']),
        kind: 'unregistered',
      } as unknown as AnyChildRun),
    ).toBe(false);
  });

  it('refuses a child Session body at the shell-only entry point', () => {
    expect(() => parseChildShellRun(fixtures.templates['child_agent'])).toThrow(
      "Child run kind must be 'shell' for this consumer, got child_agent.",
    );
    expect(() => parseChildShellRun(fixtures.templates['workflow'])).toThrow(
      "Child run kind must be 'shell' for this consumer, got workflow.",
    );
    expect(parseChildShellRun(fixtures.templates['child_run']).kind).toBe(
      'shell',
    );
  });
});
