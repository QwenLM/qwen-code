/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  CountTrackedMap,
  NotifyingMap,
  NotifyingSet,
  trackObjectProperties,
} from './live-summary-tracking.js';
import { LIVE_SUMMARY_ENTRY_KEYS } from './session-control-plane.js';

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

  it('trackObjectProperties notifies only on tracked property mutations and deletes', () => {
    let changes = 0;
    const tracked = new Set<PropertyKey>(['displayName', 'promptActive']);
    const obj = trackObjectProperties<{
      displayName?: string;
      promptActive: boolean;
      lastSeenAt: number;
    }>({ promptActive: false, lastSeenAt: 0 }, tracked, () => {
      changes += 1;
    });

    obj.lastSeenAt = 123;
    expect(changes).toBe(0);
    obj.promptActive = false;
    expect(changes).toBe(0);
    obj.promptActive = true;
    expect(changes).toBe(1);
    obj.displayName = 'Title A';
    expect(changes).toBe(2);
    obj.displayName = 'Title A';
    expect(changes).toBe(2);
    delete obj.displayName;
    expect(changes).toBe(3);
    delete obj.displayName;
    expect(changes).toBe(3);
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
});
