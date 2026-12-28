/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  inspectSessionScannerHealth,
  recordSessionScannerOutcome,
  resetSessionScannerCacheForTesting,
  sessionScannerPath,
} from './session-scanner.js';

const nativeHealthRoot = vi.hoisted(
  () =>
    `${process.env['RUNNER_TEMP'] || process.env['TMPDIR'] || '/tmp'}/qwen-scanner-health-${process.pid}-${Math.random().toString(16).slice(2)}`,
);

vi.mock('../utils/bundlePaths.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/bundlePaths.js')>();
  return {
    ...actual,
    resolveBundleDir: (url: string) =>
      /\/services\/session-scanner\.[jt]s$/.test(url)
        ? `${nativeHealthRoot}/node_modules/@qwen-code/qwen-code`
        : actual.resolveBundleDir(url),
  };
});

afterAll(() => {
  fs.rmSync(nativeHealthRoot, { recursive: true, force: true });
});

describe('session-scanner health diagnostics', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
  });

  it('reports native session-scan health for available, missing, disabled, and unsupported states', () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '/nonexistent/qwen-session-scan');
    const missing = inspectSessionScannerHealth();
    expect(missing.available).toBe(false);
    expect(missing.disabled).toBe(false);
    expect(missing.expectedPath).toBe('/nonexistent/qwen-session-scan');
    expect(missing.unavailableReason).toBe('env_override');

    vi.stubEnv('QWEN_SESSION_SCAN_BIN', 'relative/qwen-session-scan');
    const relativeOverride = inspectSessionScannerHealth();
    expect(relativeOverride.available).toBe(false);
    expect(relativeOverride.unavailableReason).toBe('env_override');

    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '/nonexistent/qwen-session-scan');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
    const disabled = inspectSessionScannerHealth();
    expect(disabled.available).toBe(false);
    expect(disabled.disabled).toBe(true);
    // The opt-out returns before resolving the install layout, so it reports
    // only an explicit override, never a probed default path.
    expect(disabled.expectedPath).toBe('/nonexistent/qwen-session-scan');
    expect(disabled.resolvedPath).toBeUndefined();
    expect(disabled.unavailableReason).toBeUndefined();
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '');
    expect(inspectSessionScannerHealth().expectedPath).toBeUndefined();

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '');
    const unsupported = inspectSessionScannerHealth('freebsd', 'x64');
    expect(unsupported).toEqual({
      available: false,
      disabled: false,
      sessionScanShipped: false,
    });
    for (const [plat, arch, pkg] of [
      ['win32', 'x64', '@qwen-code/native-win32-x64'],
      ['darwin', 'x64', '@qwen-code/native-darwin-x64'],
    ] as const) {
      const shipped = inspectSessionScannerHealth(plat, arch);
      expect(shipped).toMatchObject({
        disabled: false,
        sessionScanShipped: true,
        expectedPackage: pkg,
        unavailableReason: 'missing_package',
      });
    }

    const availablePath = sessionScannerPath('linux', 'x64');
    expect(availablePath).toBeDefined();
    if (availablePath) {
      expect(
        availablePath.startsWith(`${path.join(nativeHealthRoot)}${path.sep}`),
      ).toBe(true);
      try {
        fs.mkdirSync(path.dirname(availablePath), { recursive: true });
        fs.writeFileSync(availablePath, '#!/bin/sh\nexit 0\n', {
          mode: 0o755,
        });
        const available = inspectSessionScannerHealth('linux', 'x64');
        expect(available.available).toBe(true);
        expect(available.disabled).toBe(false);
        expect(available.sessionScanShipped).toBe(true);
        expect(available.resolvedPath).toBeDefined();
        expect(available.unavailableReason).toBeUndefined();
      } finally {
        fs.rmSync(availablePath, { force: true });
        resetSessionScannerCacheForTesting();
      }
    }
  });

  it('observes a broken override on a shipped host target', () => {
    const hostPlatform = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('darwin');
    const hostArch = vi.spyOn(process, 'arch', 'get').mockReturnValue('x64');
    const override = path.join(
      tmpdir(),
      'qwen-missing-darwin-helper',
      'qwen-session-scan',
    );
    try {
      resetSessionScannerCacheForTesting();
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', override);
      expect(fs.existsSync(override)).toBe(false);
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        disabled: false,
        sessionScanShipped: true,
        expectedPath: override,
        unavailableReason: 'env_override',
      });
    } finally {
      hostPlatform.mockRestore();
      hostArch.mockRestore();
    }
  });

  it('reports retirement on a shipped target without an override', () => {
    const binary = sessionScannerPath('darwin', 'x64');
    expect(binary).toBeDefined();
    expect(
      binary!.startsWith(`${path.join(nativeHealthRoot)}${path.sep}`),
    ).toBe(true);
    const directory = path.dirname(binary!);
    const directoryExisted = fs.existsSync(directory);
    const binaryExisted = fs.existsSync(binary!);
    try {
      if (!binaryExisted) {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(binary!, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', '');
      expect(inspectSessionScannerHealth('darwin', 'x64')).toMatchObject({
        available: true,
        disabled: false,
        sessionScanShipped: true,
        resolvedPath: fs.realpathSync(binary!),
      });
      expect(
        recordSessionScannerOutcome(binary!, 'sigkill-empty', 'scan-catalog'),
      ).toBe(false);
      expect(
        recordSessionScannerOutcome(binary!, 'sigkill-empty', 'scan-catalog'),
      ).toBe(true);
      expect(inspectSessionScannerHealth('darwin', 'x64')).toMatchObject({
        available: false,
        disabled: false,
        sessionScanShipped: true,
        unavailableReason: 'retired',
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (scan-catalog)',
      });
    } finally {
      if (!binaryExisted) fs.rmSync(binary!, { force: true });
      if (!directoryExisted)
        fs.rmSync(directory, { recursive: true, force: true });
      resetSessionScannerCacheForTesting();
    }
  });

  it('names every shipping target as shipped with its platform package', () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '');
    // Mirrors scripts/release-packages.mjs requiredTools; the set-equality
    // guard lives in scripts/tests/session-scan-prebuilt-targets.test.js.
    for (const [plat, arch, pkg] of [
      ['linux', 'x64', '@qwen-code/native-linux-x64'],
      ['linux', 'arm64', '@qwen-code/native-linux-arm64'],
      ['linux', 'riscv64', '@qwen-code/native-linux-riscv64'],
      ['darwin', 'arm64', '@qwen-code/native-darwin-arm64'],
      ['darwin', 'x64', '@qwen-code/native-darwin-x64'],
      ['win32', 'x64', '@qwen-code/native-win32-x64'],
    ] as const) {
      const health = inspectSessionScannerHealth(plat, arch);
      expect(health.sessionScanShipped).toBe(true);
      expect(health.expectedPackage).toBe(pkg);
      expect(health.unavailableReason).toBe('missing_package');
    }
  });
});
