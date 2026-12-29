/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  parseManagedPermissionRules,
  nonEmptyManagedPermissionRules,
  type ManagedPermissionRules,
} from './managed-permission-rules.js';

interface AcceptedFixture {
  readonly id: string;
  readonly nonEmpty: boolean;
  readonly compactJsonUtf8Bytes: number;
  readonly rules: ManagedPermissionRules;
}

interface RejectedFixture {
  readonly id: string;
  readonly openApiValid: boolean;
  readonly rules: unknown;
}

interface FixtureSuite {
  readonly contract: string;
  readonly limits: {
    readonly allowMaxItems: number;
    readonly askMaxItems: number;
    readonly denyMaxItems: number;
    readonly totalMaxItems: number;
    readonly ruleMaxUtf8Bytes: number;
    readonly compactJsonMaxUtf8Bytes: number;
  };
  readonly accepted: readonly AcceptedFixture[];
  readonly rejected: readonly RejectedFixture[];
}

const fixtures: FixtureSuite = JSON.parse(
  fs.readFileSync(
    new URL(
      './contracts/managed-permission-rules-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
const encoder = new TextEncoder();

describe('portable Managed permission rules', () => {
  it('pins the shared permission-rules/1 contract limits', () => {
    expect(fixtures.contract).toBe('permission-rules/1');
    expect(fixtures.limits).toEqual({
      allowMaxItems: 64,
      askMaxItems: 32,
      denyMaxItems: 32,
      totalMaxItems: 64,
      ruleMaxUtf8Bytes: 512,
      compactJsonMaxUtf8Bytes: 8192,
    });
  });

  it.each(fixtures.accepted)(
    'accepts and snapshots shared fixture $id',
    ({ nonEmpty, compactJsonUtf8Bytes, rules }) => {
      const input = {
        allow: [...rules.allow],
        ask: [...rules.ask],
        deny: [...rules.deny],
      };
      const parsed = parseManagedPermissionRules(input);
      expect(parsed).toEqual(rules);
      expect(encoder.encode(JSON.stringify(parsed)).length).toBe(
        compactJsonUtf8Bytes,
      );
      input.allow.push('MutatedTool');
      expect(parsed.allow).toEqual(rules.allow);
      if (nonEmpty) {
        expect(nonEmptyManagedPermissionRules(parsed)).toEqual(parsed);
      } else {
        expect(nonEmptyManagedPermissionRules(parsed)).toBeUndefined();
      }
    },
  );

  it.each(fixtures.rejected)('rejects shared fixture $id', ({ rules }) => {
    expect(() => parseManagedPermissionRules(rules)).toThrow(
      'Invalid portable',
    );
  });

  it.each([null, [], {}])('rejects non-object policy %j', (value) => {
    expect(() => parseManagedPermissionRules(value)).toThrow(
      'Invalid portable',
    );
  });
});
