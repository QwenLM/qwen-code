/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { readManagedRuntimeTarget } from './managed-runtime-target.js';

describe('readManagedRuntimeTarget', () => {
  const sha256 = 'a'.repeat(64);

  it('reads the pinned runtime version and checksum', () => {
    expect(
      readManagedRuntimeTarget(
        {
          managedRuntimeVersion: '0.34.0',
          managedRuntimeServerSha256: sha256,
        },
        '0.34.1',
      ),
    ).toEqual({ runtimeVersion: '0.34.0', serverSha256: sha256 });
  });

  it('falls back to the CLI version for packages without runtime pins', () => {
    expect(readManagedRuntimeTarget({}, '0.34.1')).toEqual({
      runtimeVersion: '0.34.1',
    });
    expect(readManagedRuntimeTarget(undefined, '0.34.1')).toEqual({
      runtimeVersion: '0.34.1',
    });
  });

  it.each([
    { managedRuntimeVersion: 'not-a-version' },
    { managedRuntimeVersion: 'v0.34.0' },
    { managedRuntimeVersion: 34 },
    { managedRuntimeServerSha256: sha256 },
    { managedRuntimeServerSha256: 'abc' },
    { managedRuntimeServerSha256: 'A'.repeat(64) },
  ])('rejects malformed target runtime metadata: %j', (manifest) => {
    expect(() => readManagedRuntimeTarget(manifest, '0.34.1')).toThrow(
      'Target CLI has an invalid managed runtime',
    );
  });
});
