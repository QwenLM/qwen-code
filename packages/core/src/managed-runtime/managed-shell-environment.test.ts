/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { INTERNAL_SECRET_ENV_VARS } from '../utils/sanitize-child-env.js';
import {
  INHERITED_LOADER_ENV_KEYS,
  UNTRUSTED_SUBPROCESS_ENV_KEYS,
} from '../utils/untrusted-env-keys.js';
import {
  isManagedShellEnvironmentKey,
  parseManagedShellEnvironment,
} from './managed-shell-environment.js';

const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-shell-environment-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  contract: string;
  acceptedKeys: string[];
  refusedKeys: string[];
  accepted: unknown[];
  refused: unknown[];
};

describe('managed-shell-environment/1 shared contract', () => {
  it('admits and refuses the shared names', () => {
    expect(fixtures.contract).toBe('managed-shell-environment/1');
    expect(
      fixtures.acceptedKeys.filter((key) => !isManagedShellEnvironmentKey(key)),
    ).toEqual([]);
    expect(fixtures.refusedKeys.filter(isManagedShellEnvironmentKey)).toEqual(
      [],
    );
  });

  it.each(fixtures.accepted.map((value, index) => [index, value]))(
    'accepts environment %i',
    (_index, value) => {
      expect(parseManagedShellEnvironment(value)).toEqual(value);
    },
  );

  it.each(fixtures.refused.map((value, index) => [index, value]))(
    'refuses environment %i',
    (_index, value) => {
      expect(() => parseManagedShellEnvironment(value)).toThrow(
        /^Managed Shell environment/,
      );
    },
  );

  it('names the variable but never its value in an error', () => {
    expect(() =>
      parseManagedShellEnvironment({ PROJECT_ID: 'visible\nvalue' }),
    ).toThrow(/^Managed Shell environment value of PROJECT_ID is invalid\.$/);
  });

  it('refuses and pins every shared untrusted subprocess and internal secret key', () => {
    const validIdentifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
    const pinnedRefused = new Set(
      fixtures.refusedKeys.map((key) => key.toUpperCase()),
    );
    const sharedKeys = [
      ...INHERITED_LOADER_ENV_KEYS,
      ...UNTRUSTED_SUBPROCESS_ENV_KEYS,
      ...INTERNAL_SECRET_ENV_VARS,
    ].filter((key) => validIdentifier.test(key));

    expect(sharedKeys.filter(isManagedShellEnvironmentKey)).toEqual([]);
    expect(
      sharedKeys.filter((key) => !pinnedRefused.has(key.toUpperCase())),
    ).toEqual([]);
  });
});
