/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  compareSemver,
  detectClientVersionMismatch,
  formatVersionBadge,
  normalizeVersionString,
  type ClientVersionMismatchInput,
} from './client-version-mismatch';

function baseInput(
  overrides: Partial<ClientVersionMismatchInput> = {},
): ClientVersionMismatchInput {
  return {
    standaloneShell: true,
    desktopShell: false,
    managedMode: false,
    sameOriginDaemon: true,
    developmentMode: false,
    daemonVersion: '0.30.3',
    baselineDaemonVersion: '0.30.3',
    clientVersion: '0.30.3',
    ...overrides,
  };
}

describe('normalizeVersionString', () => {
  it('trims, strips leading v before digits, and ignores placeholders', () => {
    expect(normalizeVersionString('  v0.30.3  ')).toBe('0.30.3');
    expect(normalizeVersionString('V1.2.3-nightly.1')).toBe('1.2.3-nightly.1');
    expect(normalizeVersionString('0.30.3')).toBe('0.30.3');
    expect(normalizeVersionString('')).toBeUndefined();
    expect(normalizeVersionString('   ')).toBeUndefined();
    expect(normalizeVersionString('unknown')).toBeUndefined();
    expect(normalizeVersionString('UNKNOWN')).toBeUndefined();
    expect(normalizeVersionString('dev')).toBeUndefined();
    expect(normalizeVersionString('test')).toBeUndefined();
  });
});

describe('formatVersionBadge', () => {
  it('prefixes numeric versions with v and preserves non-numeric labels', () => {
    expect(formatVersionBadge('0.30.3')).toBe('v0.30.3');
    expect(formatVersionBadge('0.30.3-nightly.20261216')).toBe(
      'v0.30.3-nightly.20261216',
    );
    expect(formatVersionBadge('custom-build')).toBe('custom-build');
  });
});

describe('compareSemver', () => {
  it('orders major, minor, patch, and prerelease segments per SemVer 2.0.0', () => {
    expect(compareSemver('0.30.3', '0.30.2')).toBe(1);
    expect(compareSemver('0.30.2', '0.30.3')).toBe(-1);
    expect(compareSemver('0.30.3', '0.30.3')).toBe(0);
    expect(compareSemver('0.30.3+build.1', '0.30.3+build.2')).toBe(0);
    expect(compareSemver('0.30.3', '0.30.3-nightly.20261216.abc')).toBe(1);
    expect(compareSemver('0.30.3-nightly.20261216.abc', '0.30.3')).toBe(-1);
    expect(
      compareSemver(
        '0.30.3-nightly.20261217.abc',
        '0.30.3-nightly.20261216.zzz',
      ),
    ).toBe(1);
    expect(compareSemver('0.30.3-alpha.10', '0.30.3-alpha.2')).toBe(1);
    expect(compareSemver('0.35.1-01', '0.35.1-1')).toBe(0);
    expect(compareSemver('0.35.1-1', '0.35.1-01')).toBe(0);
    expect(compareSemver('0.0.0-e2e', '0.30.3')).toBe(-1);
    expect(compareSemver('0.24.4', '0.30.3')).toBe(-1);
    expect(compareSemver('not-a-version', '0.30.3')).toBeUndefined();
  });
});

describe('detectClientVersionMismatch', () => {
  it('returns undefined when versions match', () => {
    expect(detectClientVersionMismatch(baseInput())).toBeUndefined();
  });

  it('detects runtime drift when daemon upgrades while tab stays open', () => {
    expect(
      detectClientVersionMismatch(
        baseInput({
          baselineDaemonVersion: '0.30.2',
          daemonVersion: '0.30.3',
          clientVersion: '0.30.2',
        }),
      ),
    ).toEqual({
      daemonVersion: '0.30.3',
      pageVersion: '0.30.2',
      reason: 'runtime_drift',
    });
  });

  it('detects runtime drift on rollback and falls back to baseline when clientVersion is absent', () => {
    expect(
      detectClientVersionMismatch(
        baseInput({
          baselineDaemonVersion: '0.30.3',
          daemonVersion: '0.30.2',
          clientVersion: undefined,
        }),
      ),
    ).toEqual({
      daemonVersion: '0.30.2',
      pageVersion: '0.30.3',
      reason: 'runtime_drift',
    });
  });

  it('suppresses runtime drift once the daemon matches the baked client version', () => {
    expect(
      detectClientVersionMismatch(
        baseInput({
          baselineDaemonVersion: '0.30.2',
          daemonVersion: '0.30.3',
          clientVersion: '0.30.3',
        }),
      ),
    ).toBeUndefined();
  });

  it('detects a stale production bundle even on first load against a newer daemon', () => {
    expect(
      detectClientVersionMismatch(
        baseInput({
          baselineDaemonVersion: '0.30.3',
          daemonVersion: '0.30.3',
          clientVersion: '0.30.2',
        }),
      ),
    ).toEqual({
      daemonVersion: '0.30.3',
      pageVersion: '0.30.2',
      reason: 'stale_bundle',
    });
  });

  it('does not false-fire on older E2E/mock daemon versions against a newer bundle', () => {
    for (const fixtureVersion of [
      '0.0.0-e2e',
      '0.24.4',
      '0.24.6-nightly.20260926.a1b2c3d',
      '0.29.8',
      '0.29.9',
    ]) {
      expect(
        detectClientVersionMismatch(
          baseInput({
            baselineDaemonVersion: fixtureVersion,
            daemonVersion: fixtureVersion,
            clientVersion: '0.30.3',
          }),
        ),
      ).toBeUndefined();
    }
  });

  it('suppresses mismatches when any eligibility gate fails', () => {
    const mismatchArgs = {
      baselineDaemonVersion: '0.30.2',
      daemonVersion: '0.30.3',
      clientVersion: '0.30.2',
    };
    expect(
      detectClientVersionMismatch(
        baseInput({ ...mismatchArgs, standaloneShell: false }),
      ),
    ).toBeUndefined();
    expect(
      detectClientVersionMismatch(
        baseInput({ ...mismatchArgs, desktopShell: true }),
      ),
    ).toBeUndefined();
    expect(
      detectClientVersionMismatch(
        baseInput({ ...mismatchArgs, managedMode: true }),
      ),
    ).toBeUndefined();
    expect(
      detectClientVersionMismatch(
        baseInput({ ...mismatchArgs, sameOriginDaemon: false }),
      ),
    ).toBeUndefined();
    expect(
      detectClientVersionMismatch(
        baseInput({ ...mismatchArgs, developmentMode: true }),
      ),
    ).toBeUndefined();
    expect(
      detectClientVersionMismatch(
        baseInput({
          ...mismatchArgs,
          clientVersion: '0.30.3',
          daemonVersion: '0.30.4',
          baselineDaemonVersion: '0.30.4',
          developmentMode: true,
        }),
      ),
    ).toBeUndefined();
    expect(
      detectClientVersionMismatch(
        baseInput({ ...mismatchArgs, daemonVersion: 'unknown' }),
      ),
    ).toBeUndefined();
  });
});
