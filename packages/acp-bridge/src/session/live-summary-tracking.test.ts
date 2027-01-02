/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CountTrackedMap,
  createLiveSummaryVersionTracker,
  LIVE_SUMMARY_ENTRY_KEYS,
  NotifyingMap,
  NotifyingSet,
} from './live-summary-tracking.js';

describe('live-summary-tracking primitives', () => {
  it('CountTrackedMap notifies only on size changes', () => {
    let changes = 0;
    const map = new CountTrackedMap<string, number>(() => {
      changes += 1;
    });
    map.set('a', 1);
    expect(changes).toBe(1);
    map.set('a', 2);
    expect(changes).toBe(1);
    expect(map.delete('missing')).toBe(false);
    expect(changes).toBe(1);
    expect(map.delete('a')).toBe(true);
    expect(changes).toBe(2);
    map.clear();
    expect(changes).toBe(2);
    map.set('b', 1);
    expect(changes).toBe(3);
    map.clear();
    expect(changes).toBe(4);
  });

  it('NotifyingMap notifies on membership or value changes', () => {
    let changes = 0;
    const map = new NotifyingMap<string, object>(() => {
      changes += 1;
    });
    const first = { id: 1 };
    const second = { id: 2 };
    map.set('a', first);
    expect(changes).toBe(1);
    map.set('a', first);
    expect(changes).toBe(1);
    map.set('a', second);
    expect(changes).toBe(2);
    expect(map.delete('a')).toBe(true);
    expect(changes).toBe(3);
    map.clear();
    expect(changes).toBe(3);
  });

  it('NotifyingSet notifies only on actual additions, deletions, and non-empty clears', () => {
    let changes = 0;
    const set = new NotifyingSet<string>(() => {
      changes += 1;
    });
    set.add('s1');
    expect(changes).toBe(1);
    set.add('s1');
    expect(changes).toBe(1);
    expect(set.delete('absent')).toBe(false);
    expect(changes).toBe(1);
    expect(set.delete('s1')).toBe(true);
    expect(changes).toBe(2);
    set.clear();
    expect(changes).toBe(2);
    set.add('s2');
    set.clear();
    expect(changes).toBe(4);
  });

  it('tracker.trackEntry notifies only on tracked property mutations and deletes', () => {
    type SampleEntry = {
      workspaceCwd: string;
      childHoldsAt: number | null;
      displayName?: string;
      promptActive: boolean;
      lastSeenAt: number;
    };
    const tracker = createLiveSummaryVersionTracker<SampleEntry>({
      generation: 'gen-prop',
      boundWorkspace: '/ws',
      canonicalizeWorkspace: (p) => p,
      getEntries: () => [],
      getActiveWorkIntervalMs: () => undefined,
      staleIntervals: 3,
    });
    const obj = tracker.trackEntry({
      workspaceCwd: '/ws',
      childHoldsAt: null,
      promptActive: false,
      lastSeenAt: 0,
    });
    const rev = () => tracker.getVersion('/ws').revision;

    obj.lastSeenAt = 123;
    expect(rev()).toBe(0);
    obj.promptActive = false;
    expect(rev()).toBe(0);
    obj.promptActive = true;
    expect(rev()).toBe(1);
    obj.displayName = 'Title A';
    expect(rev()).toBe(2);
    obj.displayName = 'Title A';
    expect(rev()).toBe(2);
    delete obj.displayName;
    expect(rev()).toBe(3);
    delete obj.displayName;
    expect(rev()).toBe(3);
  });

  it('keeps LIVE_SUMMARY_ENTRY_KEYS aligned with every SessionEntry property read by toSessionSummary and its helpers', async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const targets: Array<{ file: string; fns: string[] }> = [
      {
        file: path.join(dir, 'session-control-plane.ts'),
        fns: [
          'toSessionSummary',
          'entryActiveWorkState',
          'entryHasLocalWork',
          'childReportsHeldWork',
          'childWorkIsUnknown',
          'childHoldsAreFresh',
          'channelInfoForEntry',
        ],
      },
      {
        file: path.join(dir, 'idle-session-eviction.ts'),
        fns: ['hasInFlightPromptActivity'],
      },
      {
        file: path.join(dir, 'sub-session-parent-lifecycle.ts'),
        fns: ['entryHasReportedHeldWork'],
      },
    ];

    const auditedHelpers = new Set(targets.flatMap((target) => target.fns));
    const observedKeys = new Set<string>();
    const forbiddenAccesses: string[] = [];

    for (const { file, fns } of targets) {
      const source = await fs.readFile(file, 'utf8');
      const sf = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
      );
      const found = new Set<string>();

      const inspectFnBody = (fnName: string, body: ts.Node) => {
        const visit = (node: ts.Node) => {
          if (
            ts.isPropertyAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'entry'
          ) {
            observedKeys.add(node.name.text);
          } else if (
            ts.isElementAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'entry'
          ) {
            forbiddenAccesses.push(`${fnName}: ${node.getText(sf)}`);
          } else if (
            ts.isCallExpression(node) &&
            node.arguments.some(
              (arg) => ts.isIdentifier(arg) && arg.text === 'entry',
            )
          ) {
            const callee = ts.isIdentifier(node.expression)
              ? node.expression.text
              : node.expression.getText(sf);
            if (!auditedHelpers.has(callee)) {
              forbiddenAccesses.push(`${fnName}: unaudited helper ${callee}`);
            }
          } else if (
            ts.isVariableDeclaration(node) &&
            node.initializer &&
            ts.isIdentifier(node.initializer) &&
            node.initializer.text === 'entry' &&
            ts.isObjectBindingPattern(node.name)
          ) {
            for (const el of node.name.elements) {
              if (el.dotDotDotToken) {
                forbiddenAccesses.push(`${fnName}: ${el.getText(sf)}`);
              } else if (el.propertyName && ts.isIdentifier(el.propertyName)) {
                observedKeys.add(el.propertyName.text);
              } else if (ts.isIdentifier(el.name)) {
                observedKeys.add(el.name.text);
              } else {
                forbiddenAccesses.push(`${fnName}: ${el.getText(sf)}`);
              }
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(body);
      };

      const findFunctions = (node: ts.Node) => {
        if (
          ts.isFunctionDeclaration(node) &&
          node.name &&
          fns.includes(node.name.text) &&
          node.body
        ) {
          found.add(node.name.text);
          inspectFnBody(node.name.text, node.body);
        } else if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          fns.includes(node.name.text) &&
          node.initializer &&
          (ts.isArrowFunction(node.initializer) ||
            ts.isFunctionExpression(node.initializer))
        ) {
          found.add(node.name.text);
          inspectFnBody(node.name.text, node.initializer.body);
        }
        ts.forEachChild(node, findFunctions);
      };
      findFunctions(sf);

      expect([...found].sort()).toEqual([...fns].sort());
    }

    expect(forbiddenAccesses).toEqual([]);
    expect(observedKeys.size).toBeGreaterThanOrEqual(25);
    const untracked = [...observedKeys].filter(
      (key) => !LIVE_SUMMARY_ENTRY_KEYS.has(key),
    );
    expect(untracked).toEqual([]);
  });

  describe('createLiveSummaryVersionTracker heartbeat renewal & multi-session expiry', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('renews fresh idle heartbeats without bumping revision, detects silent peer expiry, and catches hold flips and NTP regressions', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = 1_700_000_000_000;
      vi.setSystemTime(t0);

      type FakeEntry = {
        workspaceCwd: string;
        childHolds: Map<string, string> | null;
        childHoldsAt: number | null;
      };
      const entries = new Set<FakeEntry>();
      const tracker = createLiveSummaryVersionTracker<FakeEntry>({
        generation: 'gen-hb',
        boundWorkspace: '/ws',
        canonicalizeWorkspace: (p) => p,
        getEntries: () => entries,
        getActiveWorkIntervalMs: () => 15_000,
        staleIntervals: 3,
      });

      const s1 = tracker.trackEntry({
        workspaceCwd: '/ws',
        childHolds: new Map(),
        childHoldsAt: t0,
      });
      const s2 = tracker.trackEntry({
        workspaceCwd: '/ws',
        childHolds: new Map(),
        childHoldsAt: t0,
      });
      entries.add(s1);
      entries.add(s2);
      tracker.markChanged();

      const rev0 = tracker.getVersion('/ws').revision;

      // Steady-state idle renewals on s1 & s2 keep revision unchanged while extending expiry.
      vi.setSystemTime(t0 + 15_000);
      s1.childHolds = new Map();
      s1.childHoldsAt = t0 + 15_000;
      s2.childHolds = new Map();
      s2.childHoldsAt = t0 + 15_000;
      expect(tracker.getVersion('/ws').revision).toBe(rev0);

      // Now only s1 keeps renewing while s2 goes silent (s2 expires at t0 + 60_000).
      vi.setSystemTime(t0 + 30_000);
      s1.childHolds = new Map();
      s1.childHoldsAt = t0 + 30_000;
      expect(tracker.getVersion('/ws').revision).toBe(rev0);

      vi.setSystemTime(t0 + 60_000);
      s1.childHolds = new Map();
      s1.childHoldsAt = t0 + 60_000;
      expect(tracker.getVersion('/ws').revision).toBe(rev0);

      // 1ms past s2's expiry: even though s1 renewed, s2 became stale -> revision MUST bump.
      vi.setSystemTime(t0 + 60_001);
      const revS2Expired = tracker.getVersion('/ws').revision;
      expect(revS2Expired).toBeGreaterThan(rev0);

      // NTP clock jump backwards + heartbeat on stale s2 MUST bump revision (recovering from observed stale).
      vi.setSystemTime(t0 + 55_000);
      s2.childHolds = new Map();
      s2.childHoldsAt = t0 + 55_000;
      const revRecovered = tracker.getVersion('/ws').revision;
      expect(revRecovered).toBeGreaterThan(revS2Expired);

      // Hold presence transition empty -> held -> empty bumps immediately,
      // while steady held -> held renewal does not bump.
      vi.setSystemTime(t0 + 65_000);
      s1.childHolds = new Map([['h1', 'shell']]);
      s1.childHoldsAt = t0 + 65_000;
      const revHeld = tracker.getVersion('/ws').revision;
      expect(revHeld).toBeGreaterThan(revRecovered);

      vi.setSystemTime(t0 + 80_000);
      s1.childHolds = new Map([['h1', 'shell']]);
      s1.childHoldsAt = t0 + 80_000;
      expect(tracker.getVersion('/ws').revision).toBe(revHeld);

      vi.setSystemTime(t0 + 85_000);
      s1.childHolds = new Map();
      s1.childHoldsAt = t0 + 85_000;
      expect(tracker.getVersion('/ws').revision).toBeGreaterThan(revHeld);
    });

    it('invalidates at the shortened expiry when a backward clock jump precedes a heartbeat renewal', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = 1_700_000_000_000;
      vi.setSystemTime(t0);

      type FakeEntry = {
        workspaceCwd: string;
        childHolds: Map<string, string> | null;
        childHoldsAt: number | null;
      };
      const entries = new Set<FakeEntry>();
      const tracker = createLiveSummaryVersionTracker<FakeEntry>({
        generation: 'gen-clk',
        boundWorkspace: '/ws',
        canonicalizeWorkspace: (p) => p,
        getEntries: () => entries,
        getActiveWorkIntervalMs: () => 15_000,
        staleIntervals: 3,
      });
      const entry = tracker.trackEntry({
        workspaceCwd: '/ws',
        childHolds: new Map(),
        childHoldsAt: t0,
      });
      entries.add(entry);
      tracker.markChanged();

      // Cache the expiry horizon at t0 + 45s.
      const rev0 = tracker.getVersion('/ws').revision;

      // Clock jumps backwards, then a steady heartbeat renewal SHORTENS the
      // real expiry to t0 + 35s while staying inside the cached t0 + 45s
      // horizon. No read happens in between, so only the renewal's dirty mark
      // can make the next read rescan instead of trusting the old horizon.
      vi.setSystemTime(t0 - 10_000);
      entry.childHolds = new Map();
      entry.childHoldsAt = t0 - 10_000;

      // 1ms past the shortened expiry, still before the old cached horizon:
      // the entry is genuinely stale, so revision MUST advance.
      vi.setSystemTime(t0 + 35_001);
      expect(tracker.getVersion('/ws').revision).toBeGreaterThan(rev0);
    });
  });
});
