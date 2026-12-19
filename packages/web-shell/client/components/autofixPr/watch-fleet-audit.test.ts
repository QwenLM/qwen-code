/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  canonicalizeAuditPrKey,
  derivePrNumberFromAuditKey,
  derivePrUrlFromAuditKey,
  formatAuditModelEffortLabel,
  getApplicableAuditEntry,
  indexAuditEntriesByPrKey,
  indexCollisionGroupsByPrKey,
  isAuditActivePhase,
  isAuditApplicableToHead,
  isAuditBlockingReadyToMerge,
  parseAutofixFleetAuditEntry,
  parseAutofixFleetAuditExtensions,
  parseAutofixFleetCollisionGroup,
  resolveAuditBadgeView,
  type AutofixFleetAuditEntry,
} from './watch-fleet-audit';

function makeEntry(
  over: Partial<AutofixFleetAuditEntry> = {},
): AutofixFleetAuditEntry {
  return {
    prKey: 'github.com/acme/widgets#42',
    prNumber: 42,
    prUrl: 'https://github.com/acme/widgets/pull/42',
    sessionId: 'sess-42',
    workspaceCwd: '/repo/a',
    phase: 'open_ended',
    targetHeadSha: 'aaaa1111',
    openEndedCleanRounds: 1,
    requiredCleanRounds: 2,
    totalRounds: 2,
    maxAuditRounds: 6,
    adversarialPassed: false,
    auditSessionId: 'audit-sess-42',
    modelServiceId: 'deepseek-v4.1-flash-1217',
    reasoningEffort: 'max',
    updatedAt: '2026-12-15T01:00:00Z',
    ...over,
  };
}

describe('watch-fleet-audit', () => {
  it('canonicalizes PR keys and derives PR URL / number', () => {
    expect(canonicalizeAuditPrKey('GitHub.com/Acme/Widgets#42')).toBe(
      'github.com/acme/widgets#42',
    );
    expect(canonicalizeAuditPrKey('Acme/Widgets#42')).toBe(
      'github.com/acme/widgets#42',
    );
    expect(
      canonicalizeAuditPrKey(
        undefined,
        'https://github.com/Acme/Widgets/pull/42/files',
      ),
    ).toBe('github.com/acme/widgets#42');
    expect(derivePrUrlFromAuditKey('github.com/acme/widgets#42')).toBe(
      'https://github.com/acme/widgets/pull/42',
    );
    expect(derivePrNumberFromAuditKey('github.com/acme/widgets#42')).toBe(42);
  });

  it('parses valid audit entries and rejects malformed or unknown-phase entries', () => {
    const parsed = parseAutofixFleetAuditEntry({
      prKey: 'GitHub.com/Acme/Widgets#42',
      prUrl: 'https://github.com/Acme/Widgets/pull/42',
      sessionId: 'sess-42',
      workspaceCwd: '/repo/a',
      phase: 'open_ended',
      targetHeadSha: 'aaaa1111',
      openEndedCleanRounds: 1,
      requiredCleanRounds: 2,
      totalRounds: 2,
      maxAuditRounds: 6,
      adversarialPassed: false,
      auditSessionId: 'audit-sess-42',
      modelServiceId: 'deepseek-v4.1-flash-1217',
      reasoningEffort: 'MAX',
      lastVerdict: 'clean',
      updatedAt: '2026-12-15T01:00:00Z',
    });
    expect(parsed).toEqual({
      prKey: 'github.com/acme/widgets#42',
      prNumber: 42,
      prUrl: 'https://github.com/Acme/Widgets/pull/42',
      sessionId: 'sess-42',
      workspaceCwd: '/repo/a',
      phase: 'open_ended',
      targetHeadSha: 'aaaa1111',
      openEndedCleanRounds: 1,
      requiredCleanRounds: 2,
      totalRounds: 2,
      maxAuditRounds: 6,
      adversarialPassed: false,
      auditSessionId: 'audit-sess-42',
      modelServiceId: 'deepseek-v4.1-flash-1217',
      reasoningEffort: 'max',
      lastVerdict: 'clean',
      updatedAt: '2026-12-15T01:00:00Z',
    });

    expect(
      parseAutofixFleetAuditEntry({
        prKey: 'github.com/acme/widgets#42',
        sessionId: 'sess-42',
        phase: 'unknown_phase',
      }),
    ).toBeNull();
    expect(
      parseAutofixFleetAuditEntry({
        prKey: 'github.com/acme/widgets#42',
        phase: 'clean',
      }),
    ).toBeNull();
    expect(parseAutofixFleetAuditEntry(null)).toBeNull();
  });

  it('parses collision groups and returns empty extensions for legacy daemon payloads', () => {
    expect(
      parseAutofixFleetAuditExtensions({
        v: 1,
        paused: false,
        running: [],
        queued: [],
      }),
    ).toEqual({});

    const parsedGroup = parseAutofixFleetCollisionGroup({
      groupKey: 'g1',
      prKeys: [
        'Acme/Widgets#10',
        'github.com/acme/widgets#10',
        'Acme/Widgets#11',
      ],
      sharedFiles: ['src/a.ts', 'src/a.ts', 'src/b.ts'],
      activePrKey: 'Acme/Widgets#10',
    });
    expect(parsedGroup).toEqual({
      groupKey: 'g1',
      prKeys: ['github.com/acme/widgets#10', 'github.com/acme/widgets#11'],
      sharedFiles: ['src/a.ts', 'src/b.ts'],
      activePrKey: 'github.com/acme/widgets#10',
    });
    expect(
      parseAutofixFleetCollisionGroup({ groupKey: 'g1', prKeys: [] }),
    ).toBeNull();
  });

  it('indexes audit entries and collision groups by canonical PR key with latest precedence', () => {
    const older = makeEntry({
      phase: 'queued',
      updatedAt: '2026-12-15T01:00:00Z',
    });
    const newer = makeEntry({
      phase: 'open_ended',
      updatedAt: '2026-12-15T01:05:00Z',
    });
    const auditMap = indexAuditEntriesByPrKey({
      auditStates: { 'GitHub.com/Acme/Widgets#42': older },
      auditing: [newer],
    });
    expect(auditMap.get('github.com/acme/widgets#42')?.phase).toBe(
      'open_ended',
    );

    const collisionMap = indexCollisionGroupsByPrKey({
      collisionGroups: [
        {
          groupKey: 'g1',
          prKeys: ['Acme/Widgets#42', 'Acme/Widgets#43'],
          sharedFiles: ['src/shared.ts'],
          activePrKey: 'Acme/Widgets#42',
        },
      ],
    });
    expect(collisionMap.get('github.com/acme/widgets#42')?.groupKey).toBe('g1');
    expect(collisionMap.get('github.com/acme/widgets#43')?.groupKey).toBe('g1');
  });

  it('guards ready_to_merge conservatively against current-head findings, needs_human, and active audits', () => {
    expect(isAuditActivePhase('queued')).toBe(true);
    expect(isAuditActivePhase('open_ended')).toBe(true);
    expect(isAuditActivePhase('adversarial')).toBe(true);
    expect(isAuditActivePhase('clean')).toBe(false);
    expect(isAuditActivePhase('findings_dispatched')).toBe(false);

    const findings = makeEntry({
      phase: 'findings_dispatched',
      targetHeadSha: 'AAAA1111',
    });
    expect(isAuditApplicableToHead(findings, 'aaaa1111')).toBe(true);
    expect(isAuditBlockingReadyToMerge(findings, 'aaaa1111')).toBe(true);
    expect(isAuditBlockingReadyToMerge(findings, undefined)).toBe(true);
    expect(isAuditApplicableToHead(findings, 'bbbb2222')).toBe(false);
    expect(isAuditBlockingReadyToMerge(findings, 'bbbb2222')).toBe(false);

    const needsHuman = makeEntry({
      phase: 'needs_human',
      targetHeadSha: 'aaaa1111',
    });
    expect(isAuditBlockingReadyToMerge(needsHuman, 'aaaa1111')).toBe(true);

    const clean = makeEntry({
      phase: 'clean',
      auditedHeadSha: 'aaaa1111',
      targetHeadSha: 'aaaa1111',
    });
    expect(isAuditBlockingReadyToMerge(clean, 'aaaa1111')).toBe(false);
    expect(getApplicableAuditEntry(clean, 'bbbb2222')).toBeNull();

    const cleanWithoutSha = makeEntry({
      phase: 'clean',
      auditedHeadSha: undefined,
      targetHeadSha: undefined,
    });
    expect(isAuditApplicableToHead(cleanWithoutSha, 'aaaa1111')).toBe(false);
    expect(isAuditBlockingReadyToMerge(cleanWithoutSha, 'aaaa1111')).toBe(
      false,
    );
    expect(resolveAuditBadgeView(cleanWithoutSha, 'aaaa1111')).toBeNull();
  });

  it('keeps auditStates prototype-safe for __proto__ and constructor keys', () => {
    const rawStates = JSON.parse(
      JSON.stringify({
        ['__proto__']: {
          sessionId: 'sess-proto',
          workspaceCwd: '/repo/a',
          phase: 'open_ended',
          openEndedCleanRounds: 0,
          requiredCleanRounds: 2,
          totalRounds: 1,
          maxAuditRounds: 5,
          adversarialPassed: false,
          updatedAt: '2026-12-15T01:00:00Z',
        },
        constructor: {
          sessionId: 'sess-ctor',
          workspaceCwd: '/repo/a',
          phase: 'queued',
          openEndedCleanRounds: 0,
          requiredCleanRounds: 2,
          totalRounds: 0,
          maxAuditRounds: 5,
          adversarialPassed: false,
          updatedAt: '2026-12-15T01:00:00Z',
        },
      }),
    );
    const extensions = parseAutofixFleetAuditExtensions({
      auditStates: rawStates,
    });
    expect(extensions.auditStates).toBeDefined();
    expect(Object.getPrototypeOf(extensions.auditStates)).toBeNull();
    expect(
      Object.prototype.hasOwnProperty.call(extensions.auditStates, '__proto__'),
    ).toBe(true);
    expect(
      Object.prototype.hasOwnProperty.call(
        extensions.auditStates,
        'constructor',
      ),
    ).toBe(true);
    expect(({} as Record<string, unknown>)['sess-proto']).toBeUndefined();
  });

  it('formats compact model/effort labels and resolves badge views', () => {
    expect(
      formatAuditModelEffortLabel({
        modelServiceId: 'deepseek-v4.1-flash-1217',
        reasoningEffort: 'max',
      }),
    ).toBe('deepseek-v4.1-flash-1217 · max');
    expect(
      formatAuditModelEffortLabel({ modelServiceId: 'qwen3.6-plus' }),
    ).toBe('qwen3.6-plus');
    expect(formatAuditModelEffortLabel({ reasoningEffort: 'high' })).toBe(
      'high',
    );
    expect(formatAuditModelEffortLabel({})).toBeNull();

    expect(resolveAuditBadgeView(makeEntry({ phase: 'idle' }))).toBeNull();
    expect(
      resolveAuditBadgeView(
        makeEntry({ phase: 'clean', auditedHeadSha: 'aaaa1111' }),
        'bbbb2222',
      ),
    ).toBeNull();

    const view = resolveAuditBadgeView(
      makeEntry({
        phase: 'adversarial',
        targetHeadSha: 'aaaa1111',
        lastFindingsSummary: 'Check edge case',
      }),
      'aaaa1111',
    );
    expect(view).toMatchObject({
      phase: 'adversarial',
      tone: 'active',
      modelEffortLabel: 'deepseek-v4.1-flash-1217 · max',
      auditSessionId: 'audit-sess-42',
    });
  });
});
